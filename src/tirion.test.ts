import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { git, systemPath } from './git.ts';
import { cleanTirion, launchWorker, runTirion, workerConfig } from './tirion.ts';
import { processStart } from './process-state.ts';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tirion-worker-'));
  cwd = join(dir, 'repo');
  mkdirSync(cwd);
  git(cwd, 'init', '-q');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const fake = (body: string) => ({ file: process.execPath, args: ['--input-type=module', '-e', `
  import { writeFileSync, readFileSync } from 'node:fs';
  const args = process.argv.slice(1);
  const path = args[args.indexOf('--result-file') + 1];
  const write = (data) => writeFileSync(path, JSON.stringify(data));
  ${body}
`, '--'] });
const task = 'Use $(nothing) verbatim; do not execute it.';
const options = (body: string) => ({ cwd, dir, id: 'job', task, command: fake(body), log: vi.fn() });
const success = `write({exit_classification:'success', final_text:'done', usage:{session:{cost:{estimated_usd_micros:42}}}});`;

it('passes build mode and its selected base model', async () => {
  const result = await runTirion({ ...options(`write({exit_classification:'success', final_text:'answer', estimated_usd_micros:1});`),
    model: 'gpt-6-luna' });
  expect(result.verdict).toBe('done');
  const invocation = vi.mocked(spawn).mock.lastCall;
  expect(invocation?.[1]).toContain('--mode');
  expect(invocation?.[1]).toContain('build');
  expect(invocation?.[1]).not.toContain('--ask-base-model');
  expect(invocation?.[1]).toContain('--build-base-model');
  expect(invocation?.[1]).toContain('gpt-6-luna');
});

it('passes the fixed flags, a literal stdin task, the worktree and only the allowlisted environment', async () => {
  vi.stubEnv('GH_TOKEN', 'not-to-be-inherited');
  const config = workerConfig({ tirionModel: 'test-model', nightSpendCapUsd: 1 });
  const result = await runTirion({ ...options(`
    write({exit_classification:'success', final_text: JSON.stringify({ args, cwd:process.cwd(), env:process.env,
      input:readFileSync(0,'utf8') }), estimated_usd_micros:23});
  `), config });
  expect(result).toMatchObject({ verdict: 'done', code: 0, signal: null, exit_classification: 'success', estimated_usd_micros: 23 });
  const answer = JSON.parse(result.final_text!);
  expect(answer).toMatchObject({ cwd: expect.stringMatching(/\/repo$/), input: task, env: { PATH: systemPath }, args: [
    '--prompt', 'Do the task described in the input.', '--format', 'result-json', '--timeout', '1200',
    '--prompt-permission-mode', 'fail-on-ask', '--result-file', join(dir, 'tirion/job.json'), '--build-base-model', 'test-model',
  ] });
  // Node may inject coverage variables into the actual child independently.
  expect(answer.env).not.toHaveProperty('GH_TOKEN');
  expect(vi.mocked(spawn).mock.lastCall?.[2]?.env).toEqual({
    HOME: process.env.HOME, USER: process.env.USER, TMPDIR: process.env.TMPDIR, PATH: systemPath,
  });
  expect(JSON.parse(readFileSync(join(dir, 'tirion/job.json'), 'utf8')).final_text).toBe(result.final_text);
  expect(JSON.parse(readFileSync(join(dir, 'spend.json'), 'utf8')).estimated_usd_micros).toBe(23);
});

it('counts the estimate when a result has no cost', async () => {
  const config = workerConfig({ tirionModel: 'test-model', nightSpendCapUsd: 5, tirionCallEstimateUsd: 0.5 });
  await runTirion({ ...options(`write({exit_classification:'success', final_text:'done'});`), config });
  expect(JSON.parse(readFileSync(join(dir, 'spend.json'), 'utf8')).estimated_usd_micros).toBe(500_000);
});

it.each([1, 130, 143, 2, 3, 99])('classifies exit %s', async (code) => {
  const expected = [1, 130, 143].includes(code) ? 'failed' : 'stop';
  expect(await runTirion(options(`write({exit_classification:'incomplete'}); process.exit(${code});`)))
    .toMatchObject({ code, verdict: expected, exit_classification: 'incomplete' });
});

it.each(['', "writeFileSync(path, 'garbled');", 'write(null);'])('fails when the result JSON is missing or invalid (%#)', async (body) => {
  await expect(runTirion(options(body))).resolves.toMatchObject({ code: 0, verdict: 'failed', reason: expect.stringContaining('missing or invalid JSON') });
});

it('does not let a success record override a signal or an unexpected exit', async () => {
  await expect(runTirion(options(`${success} process.kill(process.pid, 'SIGTERM');`))).resolves.toMatchObject({ verdict: 'failed', code: null, signal: 'SIGTERM' });
  await expect(runTirion(options(`${success} process.exit(22);`))).resolves.toMatchObject({ verdict: 'stop', code: 22 });
});

it('treats exit zero with non-success as failed and can record turn estimates', async () => {
  await expect(runTirion(options("write({exit_classification:'incomplete', usage:{turn:{estimated_usd_micros:123}}});")))
    .resolves.toMatchObject({ verdict: 'failed', code: 0, estimated_usd_micros: 123 });
});

it('checks status and resets a dirty worktree before retrying 75, charging both results', async () => {
  const opts = options(`
    if (!path.endsWith('-retry.json')) {
      writeFileSync('partial', 'edit'); write({exit_classification:'connection_lost', estimated_usd_micros:17}); process.exit(75);
    }
    ${success}
  `);
  const resetForRetry = vi.fn(() => rmSync(join(cwd, 'partial')));
  await expect(runTirion({ ...opts, resetForRetry })).resolves.toMatchObject({ verdict: 'done', estimated_usd_micros: 42 });
  expect(resetForRetry).toHaveBeenCalledOnce();
  expect(opts.log).toHaveBeenCalledWith('tirion', expect.stringContaining('worktree is dirty'));
  expect(JSON.parse(readFileSync(join(dir, 'spend.json'), 'utf8'))).toEqual({ estimated_usd_micros: 59, consecutiveFailures: 0 });
  expect(JSON.parse(readFileSync(join(dir, 'tirion/job-retry.json'), 'utf8')).final_text).toBe('done');
});

it('retries at most once, and does not retry a dirty worktree without a reset', async () => {
  const disconnected = "write({exit_classification:'connection_lost'}); process.exit(75);";
  let opts = options(disconnected);
  await expect(runTirion(opts)).resolves.toMatchObject({ verdict: 'failed', code: 75 });
  expect(opts.log.mock.calls.filter(([, line]) => line.endsWith('worker'))).toHaveLength(2);
  opts = options(`writeFileSync('partial', 'edit'); ${disconnected}`);
  writeFileSync(join(dir, 'spend.json'), JSON.stringify({ estimated_usd_micros: 0, consecutiveFailures: 0 }));
  await expect(runTirion(opts)).resolves.toMatchObject({ verdict: 'failed', reason: expect.stringContaining('without a reset') });
});

it('retries exit 75 without JSON and charges the configured estimate', async () => {
  const opts = options(`if (!path.endsWith('-retry.json')) process.exit(75); ${success}`);
  const config = workerConfig({ tirionCallEstimateUsd: 0.25 });
  await expect(runTirion({ ...opts, config })).resolves.toMatchObject({ verdict: 'done' });
  expect(JSON.parse(readFileSync(join(dir, 'spend.json'), 'utf8'))).toEqual({ estimated_usd_micros: 250042, consecutiveFailures: 0 });
});

it('charges the default estimate when no result exists', async () => {
  await expect(runTirion(options('process.exit(1)'))).resolves.toMatchObject({ estimated_usd_micros: 500000 });
});

it('the watchdog kills the worker process group', async () => {
  const timer = join(dir, 'child-survived');
  const command = fake(`
    const { spawn } = await import('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(`setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(timer)}, 'alive'), 600)`) }], { stdio: 'ignore' });
    writeFileSync('worker-started', 'yes');
    setInterval(() => {}, 1000);
  `);
  await expect(launchWorker(command, [], cwd, task, dir, 350)).resolves.toEqual({ code: null, signal: 'SIGKILL' });
  expect(existsSync(join(cwd, 'worker-started'))).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 650));
  expect(existsSync(timer)).toBe(false);
  expect(existsSync(join(dir, '.tirion-child.json'))).toBe(false);
});

it('cleans a matching leftover worker but not a reused PID on resume', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const closed = new Promise((resolve) => child.once('close', (_code, signal) => resolve(signal)));
  const record = join(dir, '.tirion-child.json');
  try {
    writeFileSync(record, JSON.stringify({ pid: child.pid, started: 'different process' }));
    cleanTirion(dir);
    const started = processStart(child.pid!);
    expect(started).toBeTruthy();
    writeFileSync(record, JSON.stringify({ pid: child.pid, started }));
    cleanTirion(dir);
    await expect(closed).resolves.toBe('SIGKILL');
    expect(existsSync(record)).toBe(false);
  } finally { child.kill('SIGKILL'); }
});

it('uses persisted spend and refuses another call at the cap, including the connection retry', async () => {
  const opts = options("write({exit_classification:'connection_lost', estimated_usd_micros:3000000}); process.exit(75);");
  await expect(runTirion(opts)).resolves.toMatchObject({ verdict: 'stop', code: 75, reason: expect.stringContaining('spend cap reached') });
  await expect(runTirion({ ...opts, id: 'later' })).resolves.toMatchObject({ verdict: 'stop', code: null });
  expect(opts.log.mock.calls.filter(([, line]) => line.endsWith('worker'))).toHaveLength(1);
});

it('stops after three failed model calls and refuses subsequent ones', async () => {
  const opts = options('process.exit(1)');
  for (const id of ['one', 'two']) await expect(runTirion({ ...opts, id })).resolves.toMatchObject({ verdict: 'failed' });
  for (const id of ['three', 'four']) await expect(runTirion({ ...opts, id })).resolves.toMatchObject({ verdict: 'stop', reason: expect.stringContaining('Three consecutive') });
  expect(opts.log.mock.calls.filter(([, line]) => line.endsWith('worker'))).toHaveLength(3);
});

it('validates settings and refuses unsafe result names, commands and impossible ledgers', async () => {
  expect(workerConfig({})).toEqual({ tirionModel: 'gpt-6.2-sol', nightSpendCapUsd: 3, tirionCallEstimateUsd: 0.5 });
  expect(() => workerConfig({ tirionModel: [] })).toThrow('Invalid tirionModel');
  for (const cap of [-1, Infinity, '3']) expect(() => workerConfig({ nightSpendCapUsd: cap })).toThrow('Invalid nightSpendCapUsd');
  for (const estimate of [-1, 0, Infinity, '3', 0.00000001]) expect(() => workerConfig({ tirionCallEstimateUsd: estimate })).toThrow('Invalid tirionCallEstimateUsd');
  const opts = options('');
  await expect(runTirion({ ...opts, id: '../escape' })).rejects.toThrow('Invalid Tirion result id');
  await expect(runTirion({ ...opts, command: { file: 'tirion', args: [] } })).rejects.toThrow('absolute path');
  writeFileSync(join(dir, 'spend.json'), JSON.stringify({ estimated_usd_micros: -1, consecutiveFailures: 0 }));
  await expect(runTirion(opts)).rejects.toThrow('Invalid Tirion spend ledger');
});
