import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fakeWork, fingerprint } from '../fixtures/work-flake-fake.ts';
import { readJson, readText, writeJson } from './files.ts';
import { readQueue, saveQueue } from './queue.ts';
import { git } from './git.ts';
import { acquireNightLock, openNight, saveNight } from './night-state.ts';
import { parseNightArgs, runNight } from './night.ts';
import { processStart } from './process-state.ts';
import { openResults } from './scout/results.ts';
import { roundCheckpoint, scoutRound } from './scout/round.ts';
import { cleanSuite } from './scout/run-suite.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'scout-night-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const vitestFake = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const log = 'suite-started';
const number = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\\n').length + 1 : 1;
appendFileSync(log, process.pid + '\\n');
if (number === 2 && existsSync('hold-second')) await new Promise(r => setTimeout(r, 30_000));
await new Promise(r => setTimeout(r, number === 12 ? 400 : 25));
const report = process.argv.find(arg => arg.startsWith('--outputFile=')).slice(13);
const name = process.cwd() + '/test.ts';
const status = number === 1 ? 'failed' : 'passed';
const error = status === 'failed' ? { name: 'AssertionError', message: 'bad', assertion: 'expect(a).toBe(b)' } : undefined;
writeFileSync(report, JSON.stringify({ numTotalTests: 1, testResults: [{ name, status, assertionResults: [{ status }] }] }));
writeFileSync(process.env.SCOUT_EVIDENCE, JSON.stringify({ invalid: false, modules: [{ name, project: '', tests: [{ title: 'order', error }] }] }));
appendFileSync('suite-finished', number + '\\n');
process.exitCode = status === 'failed' ? 1 : 0;
`;

function fakeTarget(dir: string) {
  const target = join(dir, 'night-shop');
  const entry = join(target, 'node_modules/vitest/vitest.mjs');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, vitestFake);
  git(target, 'init', '-q');
  git(target, '-c', 'user.name=Scout tests', '-c', 'user.email=scout@example.test',
    'commit', '-qm', 'Empty fixture', '--allow-empty', '--no-gpg-sign');
  return target;
}

const lines = (path: string) => (readText(path) ?? '').split('\n').filter(Boolean);

it('validates CLI hours and target, with a seven-hour default', () => {
  expect(parseNightArgs(['--target', 'night-shop'])).toEqual({ target: 'night-shop', hours: 7 });
  expect(parseNightArgs(['--target', 'night-shop', '--no-publish'])).toEqual({ target: 'night-shop', hours: 7, noPublish: true });
  expect(parseNightArgs(['--target', 'project-2', '--hours', '0.1'])).toEqual({ target: 'project-2', hours: 0.1 });
  for (const target of ['../night-shop', '/tmp/night-shop', 'Night-Shop', 'night_shop', 'night-shop\n']) {
    expect(() => parseNightArgs(['--target', target])).toThrow('Invalid target name');
  }
  for (const hours of ['-1', '0', '1e308', 'Infinity', 'unknown']) {
    expect(() => parseNightArgs(['--target', 'project', `--hours=${hours}`])).toThrow('Usage:');
  }
  expect(() => parseNightArgs([])).toThrow('Usage:');
});

it('refuses concurrent locks, ignores a dead PID and releases its own lock', () => {
  const live = join(dir, `night-${process.ppid}.lock`);
  writeFileSync(live, JSON.stringify({ pid: process.ppid, started: processStart(process.ppid) }));
  expect(() => acquireNightLock(dir)).toThrow('Night already running');
  const own = join(dir, `night-${process.pid}.lock`);
  expect(existsSync(own)).toBe(false);
  writeFileSync(live, JSON.stringify({ pid: process.ppid, started: 'different process' }));
  const stale = join(dir, 'night-2147483647.lock');
  writeFileSync(stale, JSON.stringify({ pid: 2147483647, started: 'dead process' }));
  const release = acquireNightLock(dir);
  expect(readJson(own)).toEqual({ pid: process.pid, started: processStart(process.pid) });
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(live)).toBe(false);
  expect(() => acquireNightLock(dir)).toThrow();
  release();
  expect(existsSync(own)).toBe(false);
});

it('resumes the newest unfinished night without resetting the deadline', () => {
  const older = openNight(dir, 'target', 1, 1000);
  saveNight(older.dir, { ...older.state, finished: true });
  const newer = openNight(dir, 'target', 2, 2000);
  saveNight(older.dir, older.state);
  expect(openNight(dir, 'target', 7, 3000)).toEqual({ ...newer, resumed: true });
  expect(() => openNight(dir, 'other', 7, 3000)).toThrow('Unfinished night targets target');
});

it('expires a night, persists partial stats, and never repeats a completed batch', async () => {
  const target = fakeTarget(dir);
  const root = join(dir, 'runs');
  let tick = 0;
  const night = await runNight({ target, root, hours: 1, now: () => ++tick < 6 ? 1000 : 3_601_000, settings: { reporterModel: 'none' } });
  expect(readJson(join(night, 'night.json'))).toMatchObject({ finished: true, endedAt: 3_601_000 });
  expect(readFileSync(join(night, 'report.md'), 'utf8')).toContain('## What went wrong');
  expect(openResults(night).all().length).toBeLessThan(10);
  const log = () => {};
  const options = { target, dir: night, batch: 1, log, stopping: () => false };
  expect(await scoutRound(options)).toBe(true);
  expect(await scoutRound(options)).toBe(true);
  expect(roundCheckpoint(night, 2)).toBeUndefined();
  expect(openResults(night).all()).toHaveLength(10);
  expect(lines(join(target, 'suite-started'))).toHaveLength(10);
  expect(readJson(join(night, 'stats.json'))).toMatchObject({
    tests: { 'test.ts > order': { label: 'flaky', failures: 1, runs: 10 } },
  });

  const state = readJson<Parameters<typeof saveNight>[1]>(join(night, 'night.json'))!;
  saveNight(night, { ...state, finished: false });
  expect(await runNight({ target, root, hours: 7, now: () => 3_601_000, settings: { reporterModel: 'none' } })).toBe(night);
  expect(readJson(join(night, 'night.json'))).toMatchObject({ batch: 2, finished: true, endAt: state.endAt });
  expect(lines(join(target, 'suite-started'))).toHaveLength(10);
});

it('runs the CLI when invoked through a symlinked path', () => {
  const entry = fixtureCli(dir);
  const symlink = join(dir, 'night-link.ts');
  symlinkSync(entry, symlink);
  const result = spawnSync(process.execPath, [symlink, '--target', 'missing-target'], { cwd: dir, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Unknown target "missing-target"; add it to night.config.json');
});

it('rejects unknown CLI target names, including inherited object properties', () => {
  const entry = fileURLToPath(new URL('./night.ts', import.meta.url));
  for (const name of ['missing-target', 'constructor']) {
    const result = spawnSync(process.execPath, [entry, '--target', name], { cwd: dir, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Unknown target "${name}"; add it to night.config.json`);
  }
}, 20_000);

it.each(['cap', 'failures'] as const)('works one oldest flake at a time, then scouts without starting more after %s', async (limit) => {
  const target = fakeTarget(dir);
  const root = join(dir, 'runs');
  const ids = ['a.ts > first', 'b.ts > second', 'c.ts > third'];
  const calls: string[] = [];
  let clock = 1_000;
  let nightDir: string;
  const tools = fakeWork((call) => calls.push(call));
  const write = tools.writeFix;
  tools.writeFix = async (...args) => {
    if (args[0].test.id === ids[1]) {
      writeJson(join(nightDir, 'spend.json'), { estimated_usd_micros: limit === 'cap' ? 3_000_000 : 0, consecutiveFailures: limit === 'failures' ? 3 : 0 });
      const candidate = await write(...args);
      return { ...candidate, result: { verdict: 'stop', reason: 'fake worker limit' } };
    }
    return write(...args);
  };
  const night = await runNight({ target, root, hours: 1, now: () => clock, tools, settings: { reporterModel: 'none' }, async scout({ dir, batch }) {
    nightDir = dir;
    calls.push(`scout:${batch}`);
    const queue = readQueue(dir);
    expect(queue.filter((item) => item.status === 'working')).toEqual([]);
    if (batch === 1) {
      const commit = git(target, 'rev-parse', 'HEAD').trim();
      saveQueue(dir, ids.map((testId) => ({ commit, testId, status: 'open', attempts: 0 })));
      for (const status of ['failed', 'passed'] as const) {
        openResults(dir).append({ runId: status, commit, valid: true, seed: 1, tests: ids.map((id) => ({ id, status, error: status === 'failed' ? fingerprint : undefined })) });
      }
    }
    if (batch === 5) clock += 3_600_000;
    return true;
  } });
  expect(calls.filter((call) => /^(scout|diagnose)/.test(call))).toEqual([
    'scout:1', `diagnose:${ids[0]}:1/2`, 'scout:2', `diagnose:${ids[1]}:1/2`, 'scout:3', 'scout:4', 'scout:5',
  ]);
  expect(readQueue(night).map(({ status, attempts }) => [status, attempts])).toEqual([['proved', 1], ['stopped', 1], ['open', 0]]);
  expect(lines(join(night, 'night.log')).filter((line) => line.includes('continuing Scout only'))).toHaveLength(1);
  expect(readJson(join(night, 'night.json'))).toMatchObject({ finished: true, batch: 6, workBlocked: true });
});

function fixtureCli(dir: string): string {
  const project = join(dir, 'project');
  mkdirSync(project);
  for (const name of ['src', 'package.json', 'night.config.json']) {
    cpSync(new URL(`../${name}`, import.meta.url), join(project, name), { recursive: true });
  }
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(project, 'node_modules'), 'dir');
  return join(project, 'src/night.ts');
}

function startCli(dir: string, entry: string) {
  const child = spawn(process.execPath, [entry, '--target', 'night-shop', '--hours', '0.1'], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => done({ code, signal }));
  });
  return { child, exited, stderr: () => stderr };
}

it('uses --no-publish to prove and mark a queued flake without invoking fake gh or git push', async () => {
  const target = fakeTarget(dir);
  const root = join(dir, 'runs');
  const calls: string[] = [];
  const tools = fakeWork((call) => calls.push(call));
  tools.openDraft = () => { calls.push('fake gh'); calls.push('git push'); throw new Error('publishing should be skipped'); };
  let nightDir = '';
  let clock = 1_000;
  tools.runSuite = async (slot) => {
    clock = 3_601_000;
    calls.push('run_full_suite');
    return { ...slot, valid: true, tests: [] };
  };
  nightDir = await runNight({ target, root, hours: 1, now: () => clock, tools, noPublish: true,
    settings: { reporterModel: 'none', publish: true }, async scout({ dir: night, batch }) {
      nightDir = night;
      if (batch === 1) {
        const commit = git(target, 'rev-parse', 'HEAD').trim();
        saveQueue(night, [{ commit, testId: 'test.ts > flakes', status: 'open', attempts: 0 }]);
        openResults(night).append({ runId: 'bad', commit, seed: 1, valid: true, tests: [{ id: 'test.ts > flakes', status: 'failed', error: fingerprint }] });
        openResults(night).append({ runId: 'good', commit, seed: 2, valid: true, tests: [{ id: 'test.ts > flakes', status: 'passed' }] });
      }
      return true;
    } });
  expect(readQueue(nightDir)[0]).toMatchObject({ status: 'proved', outcome: { verdict: 'proved' } });
  expect(calls).not.toContain('fake gh');
  expect(calls).not.toContain('git push');
  expect(readText(join(nightDir, 'night.log'))).toContain(`proved; publishing skipped (--no-publish); ${realpathSync(target)}`);
});

it('resumes the CLI after SIGKILL mid-batch without repeating a completed slot', async () => {
  const target = fakeTarget(dir);
  writeFileSync(join(target, 'hold-second'), '');
  const starts = join(target, 'suite-started');
  const finishes = join(target, 'suite-finished');
  const entry = fixtureCli(dir);
  const children = [startCli(dir, entry)];
  const [first] = children;
  let night: string | undefined;
  try {
    await expect.poll(() => lines(starts).length, { timeout: 6_000 }).toBe(2);
    const root = join(dir, 'runs');
    night = join(root, readdirSync(root, { withFileTypes: true }).find((entry) => entry.isDirectory())!.name);
    expect(openResults(night).all().map((run) => run.runId)).toEqual(['b1-r1']);
    expect(roundCheckpoint(night, 1)?.nextNodeIds).toEqual(['run_batch']);
    expect(first.child.kill('SIGKILL')).toBe(true);
    expect(await first.exited).toEqual({ code: null, signal: 'SIGKILL' });

    const second = startCli(dir, entry);
    children.push(second);
    await expect.poll(() => lines(starts).length, { timeout: 8_000 }).toBeGreaterThanOrEqual(12);
    const orphan = lines(starts)[1];
    const ps = spawnSync('ps', ['-p', orphan, '-o', 'stat='], { encoding: 'utf8' });
    expect(ps.error).toBeUndefined();
    expect(ps.stdout.trim()).toMatch(/^(?:$|Z)/);
    expect(second.child.kill('SIGTERM')).toBe(true);
    expect(await second.exited, second.stderr()).toEqual({ code: 0, signal: null });
    const ids = openResults(night).all().map((run) => run.runId);
    expect(ids.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `b1-r${i + 1}`));
    const rawIds = lines(join(night, 'results.jsonl')).map((line) => JSON.parse(line).runId);
    expect(rawIds).toEqual(ids);
    expect(new Set(rawIds).size).toBe(rawIds.length);
    expect(lines(starts)).toHaveLength(ids.length + 1);
    expect(lines(finishes)).toHaveLength(ids.length);
    expect(lines(finishes)).not.toContain('2');
    const log = readText(join(night, 'night.log'));
    expect(log).toContain('resumed from step run_batch');
    expect(log?.match(/flaky: "test\.ts > order" failed 1 of 10/g)).toHaveLength(1);
    expect(log).toContain('stopped cleanly; can resume');
    expect(readdirSync(root).filter((name) => name.endsWith('.lock'))).toEqual([]);
  } finally {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    if (night) cleanSuite(night);
  }
}, 20_000);
