import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { diagnose } from './agents/detective.ts';
import { parseDiagnosis } from './agents/diagnosis.ts';
import { publishProvedFix } from './agents/gatekeeper-pr.ts';
import { writeJson } from './files.ts';
import { git } from './git.ts';
import { trialRunner } from './proof/trials.ts';
import type { Trial } from './proof/trials.ts';
import { main, parseWorkArgs, runWork } from './work.ts';

vi.mock('./agents/detective.ts', async (original) => ({ ...await original<typeof import('./agents/detective.ts')>(), diagnose: vi.fn() }));
vi.mock('./proof/trials.ts', async (original) => ({ ...await original<typeof import('./proof/trials.ts')>(), trialRunner: vi.fn() }));

vi.mock('./agents/gatekeeper-pr.ts', async (original) => ({ ...await original<typeof import('./agents/gatekeeper-pr.ts')>(), publishProvedFix: vi.fn() }));

let root: string;
let target: string;
let night: string;
let workRoot: string;
const id = 'src/file.test.ts > demo > existing test';
const fingerprint = { name: 'AssertionError', message: 'wrong amount', assertion: 'expect(total).toBe(1)' };
const diagnosis = { testId: id, cause: 'race', bugIsIn: 'app', evidence: ['src/race-queue.ts:1 stock snapshot'], howToForceIt: 'Pair the reads',
  userImpact: 'Incorrect totals', confidence: 'high', referenceImplementation: 'ANSWER-KEY-SECRET' };
const argv = ['--target', 'demo', '--test', id, '--diagnosis', 'race'];
const args = { target: 'demo', test: id, diagnosis: 'race' };
const fail: Trial = { outcome: 'fail', fingerprint, markers: ['armed', 'paired'] };
const pass: Trial = { outcome: 'pass', markers: ['armed', 'deadline', 'late'] };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(publishProvedFix).mockResolvedValue({ url: 'https://github.com/example/shop/pull/1', gate: 'passed' });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'work-test-')));
  target = join(root, 'target');
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'work-test-trees-')));
  night = join(root, 'runs/scout');
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  mkdirSync(night, { recursive: true });
  mkdirSync(join(root, 'fixtures/diagnoses'), { recursive: true });
  mkdirSync(join(root, 'fixtures/triggers'), { recursive: true });
  writeFileSync(join(root, 'fixtures/triggers', 'answer.ts'), 'ANSWER-KEY-SECRET');
  writeJson(join(root, 'fixtures/diagnoses/race.json'), diagnosis);
  writeJson(join(root, 'night.config.json'), { workRoot, targets: { demo: './target' }, publish: true });
  git(target, 'init', '-q');
  writeFileSync(join(target, 'app.ts'), 'export const broken = true;\n');
  writeFileSync(join(target, '.gitignore'), 'node_modules/\n');
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Unit Test', '-c', 'user.email=unit@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Seed');
  const commit = git(target, 'rev-parse', 'HEAD').trim();
  writeJson(join(night, 'night.json'), { target, startedAt: 1 });
  writeJson(join(night, 'stats.json'), { commit, tests: { [id]: { label: 'flaky', failures: 1, runs: 20 } } });
  writeFileSync(join(night, 'results.jsonl'), JSON.stringify({ runId: 'one', valid: true, commit, tests: [{ id, status: 'failed', error: fingerprint }] }));
});
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); rmSync(workRoot, { recursive: true, force: true }); });

function worker(before = '') {
  return { file: process.execPath, args: ['--input-type=module', '-e', `
    import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
    import { basename, join } from 'node:path';
    const args = process.argv.slice(1);
    const result = args[args.indexOf('--result-file') + 1];
    const name = basename(result);
    const stdin = readFileSync(0, 'utf8');
    appendFileSync(${JSON.stringify(join(night, 'prompts.jsonl'))}, JSON.stringify(stdin) + '\\n');
    const success = () => writeFileSync(result, JSON.stringify({exit_classification:'success', estimated_usd_micros:7}));
    const repro = name.includes('-repro-');
    const id = /repro\\/([a-f0-9]{12})\\//.exec(stdin)[1];
    const trigger = 'repro/' + id + '/vitest.config.ts';
    ${before}
    if (repro) { mkdirSync('repro/' + id, {recursive:true}); writeFileSync(trigger, 'export default {};'); }
    else {
      if (readFileSync(trigger, 'utf8') !== 'export default {};') process.exit(2);
      writeFileSync('app.ts', 'export const broken = false;');
    }
    success();
  `, '--'] };
}
function prompts(): string[] {
  return readFileSync(join(night, 'prompts.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}
function trials(choose: (phase: string, index: number) => Trial = (phase) => phase === 'unfixed-on' ? fail : pass) {
  vi.mocked(trialRunner).mockImplementation(() => async (phase, count) => Array.from({ length: count }, (_, i) => choose(phase, i)));
}

it('validates CLI boundaries and the Detective shape, using only projected diagnosis fields', async () => {
  expect(parseWorkArgs(argv)).toEqual(args);
  expect(parseWorkArgs([...argv, '--no-publish'])).toEqual({ ...args, noPublish: true });
  expect(parseWorkArgs([...argv.slice(0, -2), '--detective'])).toEqual({ target: 'demo', test: id, detective: true });
  expect(() => parseWorkArgs([...argv, '--detective'])).toThrow('Usage:');
  expect(() => parseWorkArgs([])).toThrow('Usage:');
  for (const name of ['../race', 'race.json', '/absolute', 'RACE', 'my race', 'a_b']) {
    expect(() => parseWorkArgs([...argv.slice(0, -1), name])).toThrow('Invalid target or diagnosis name');
  }
  await expect(runWork({ ...args, diagnosis: 'x/y' }, root)).rejects.toThrow('Invalid target or diagnosis name');
  await expect(runWork({ ...args, target: 'unknown' }, root)).rejects.toThrow('No relative repository path');
  await expect(runWork({ ...args, diagnosis: 'missing' }, root)).rejects.toThrow('Missing or invalid diagnosis');
  expect(() => parseDiagnosis(diagnosis, 'other test')).toThrow('testId does not match');
  for (const patch of [{ cause: 'bad' }, { bugIsIn: 'bad' }, { confidence: 'bad' }, { evidence: ['ok', 3] },
    { evidence: null }, { howToForceIt: [] }, { userImpact: null }]) expect(() => parseDiagnosis({ ...diagnosis, ...patch }, id)).toThrow('Invalid diagnosis shape');
  expect(parseDiagnosis(diagnosis, id)).not.toHaveProperty('referenceImplementation');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await main([])).toBe(1);
});

it('uses the configured Detective for a manual run without reading a fixture diagnosis', async () => {
  writeJson(join(root, 'night.config.json'), { workRoot, targets: { demo: './target' }, detectiveModel: 'ollama:qwen3:4b' });
  rmSync(join(root, 'fixtures/diagnoses'), { recursive: true });
  vi.mocked(diagnose).mockResolvedValue({ verdict: 'needs_human', reason: 'Diagnosis cause is unknown' });
  await expect(runWork({ target: 'demo', test: id, detective: true }, root, worker())).resolves.toMatchObject({ verdict: 'needs_human' });
  expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ target, failures: 1, total: 20, fingerprint }), 'ollama:qwen3:4b', undefined,
    expect.objectContaining({ dir: night, workRoot, config: expect.objectContaining({ tirionModel: 'gpt-6.2-sol' }),
      log: expect.any(Function), command: expect.objectContaining({ file: process.execPath }) }));
  expect(trialRunner).not.toHaveBeenCalled();
});

it('hands off to a human without generating a prompt for unknown causes', async () => {
  writeJson(join(root, 'fixtures/diagnoses/race.json'), { ...diagnosis, cause: 'unknown' });
  await expect(runWork(args, root, worker())).resolves.toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('unknown') });
  expect(trialRunner).not.toHaveBeenCalled();
});

it('logs the proof, retries a rejected fix with a fresh copy, and never sends fixture content to the worker', async () => {
  trials();
  const result = await runWork(args, root, worker(`if (name.includes('-fix-1')) { writeFileSync(trigger, 'spoiled'); success(); process.exit(0); }`));
  expect(result).toMatchObject({ verdict: 'proved', capped: false });
  expect(prompts()).toHaveLength(3);
  const [first, firstFix, secondFix] = prompts();
  expect(first).toContain('timing of this existing intermittent test deterministic');
  for (const phrase of ['mergeConfig', 'DETERMINISTIC=on', 'SCHEDULE_LOG', '200 ms', 'same assertion', fingerprint.assertion,
    'Test ID (verbatim): src/file.test.ts > demo > existing test', 'src/race-queue.ts:1 stock snapshot',
    'Suggested schedule (verbatim): Pair the reads']) expect(first).toContain(phrase);
  expect(firstFix).toContain('Fix the app code');
  expect(secondFix).toContain('Fix changed repro/');
  expect(prompts().join('\n')).not.toMatch(/fixtures\/|ANSWER-KEY-SECRET/);
  expect(readFileSync(join(target, 'app.ts'), 'utf8')).toContain('broken = true');
  expect(readFileSync(join(night, 'night.log'), 'utf8')).toContain('fixed-normal: 59/59 passed');
  expect(readFileSync(join(night, 'events.jsonl'), 'utf8')).toContain('fix proved');
  expect(publishProvedFix).toHaveBeenCalledOnce();
  expect(publishProvedFix).toHaveBeenCalledWith(expect.objectContaining({ paths: ['app.ts'], records: expect.objectContaining({
    before: { failures: 1, total: 20 }, unfixedOn: expect.objectContaining({ failed: 20, total: 20 }),
    fixedOn: expect.objectContaining({ passed: 20, total: 20 }), fixedNormal: expect.objectContaining({ passed: 59, total: 59 }),
  }) }));
});

it('proves a fix without publishing when --no-publish overrides the configured publish setting', async () => {
  trials();
  const result = await runWork({ ...args, noPublish: true }, root, worker());
  expect(result).toMatchObject({ verdict: 'proved' });
  expect(result).not.toHaveProperty('publication');
  expect(publishProvedFix).not.toHaveBeenCalled();
  if (result.verdict === 'proved') {
    expect(readFileSync(join(night, 'night.log'), 'utf8')).toContain(`proved; publishing skipped (--no-publish); ${result.tree.path}`);
  }
});

it('accepts a fix when the worker leaves both Vitest caches behind', async () => {
  trials();
  const result = await runWork(args, root, worker(`if (!repro) for (const name of ['.vite', '.vite-temp']) {
    const cache = 'node_modules/' + name;
    mkdirSync(cache, { recursive: true });
    writeFileSync(cache + '/generated.js', 'cache');
  }`));
  expect(result).toMatchObject({ verdict: 'proved', publication: { gate: 'passed' } });
  expect(prompts()).toHaveLength(2);
  if (result.verdict === 'proved') expect(readdirSync(join(result.tree.path, 'node_modules'))).toEqual([]);
});

it('stops after three refused reproductions, with refusal reasons and phase counts in retries', async () => {
  trials((phase, index) => phase === 'unfixed-on' && index < 19 ? fail : pass);
  expect(await runWork(args, root, worker())).toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('failed 19 of 20') });
  const [first, ...retries] = prompts();
  expect(first).not.toContain('Previous refusal');
  expect(retries).toHaveLength(2);
  for (const prompt of retries) {
    expect(prompt).toContain('Previous refusal and counts (data): Trigger on failed 19 of 20');
    expect(prompt).toContain('19/20 failed');
  }
});

it('tries no more than two fixes and forwards the failed proof reason', async () => {
  trials((phase) => phase === 'unfixed-on' || phase === 'fixed-on' ? fail : pass);
  expect(await runWork(args, root, worker())).toMatchObject({ verdict: 'needs_human', reason: 'Fixed trigger on passed 0 of 20' });
  expect(prompts()).toHaveLength(3);
  expect(prompts()[2]).toContain('Previous rejection (data): Fixed trigger on passed 0 of 20');
});

it('keeps an inconclusive candidate without claiming proof or spending on another fix', async () => {
  trials((phase) => phase === 'unfixed-on' ? fail : { ...pass, markers: [] });
  const result = await runWork(args, root, worker());
  expect(result).toMatchObject({ verdict: 'inconclusive', reason: 'Trigger still fired only 0 of 20 times; normal rerun passed 59 of 59' });
  expect(prompts()).toHaveLength(2);
  expect(readdirSync(join(workRoot, 'scout'))).toHaveLength(2);
  expect(publishProvedFix).not.toHaveBeenCalled();
});

it('refuses reproduction without a valid config and forwards zero trial counts', async () => {
  trials();
  const result = await runWork(args, root, worker(`if (name.includes('-repro-1')) { success(); process.exit(0); }`));
  expect(result.verdict).toBe('proved');
  expect(prompts()[1]).toContain('Previous refusal and counts (data): Trigger may only add files in its own directory; unexpected changes: Missing regular trigger directory; No trials ran (0 on, 0 off)');
});

it('resets partial reproduction and fix edits on a connection retry', async () => {
  trials();
  const result = await runWork(args, root, worker(`
    if (name.includes('-1.json')) {
      writeFileSync('partial', 'edit');
      if (!repro) writeFileSync(trigger, 'damaged');
      writeFileSync(result, JSON.stringify({exit_classification:'connection_lost', estimated_usd_micros:9})); process.exit(75);
    }
    if (readdirSync('.').includes('partial')) process.exit(2);
  `));
  expect(result.verdict).toBe('proved');
  expect(prompts()).toHaveLength(4);
});

it('stops at the spend cap before any fix worker starts', async () => {
  trials();
  writeJson(join(root, 'night.config.json'), { workRoot, targets: { demo: './target' }, nightSpendCapUsd: 0.000007 });
  expect(await runWork(args, root, worker())).toMatchObject({ verdict: 'stopped', reason: expect.stringContaining('spend cap reached') });
  expect(prompts()).toHaveLength(1);
});
