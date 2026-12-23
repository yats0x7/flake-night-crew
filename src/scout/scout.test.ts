import { appendFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Reporter } from 'vitest/node';
import ScoutReporter from './reporter.ts';
import { classifyCommit, openResults } from './results.ts';
import { runSuite } from './run-suite.ts';
import type { Run } from './run-suite.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'scout-suite-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
const slot = { runId: 'b1-r1', commit: 'abc', seed: 42 };
const fingerprint = { name: 'AssertionError', message: 'not equal', assertion: 'expect(a).toBe(b)' };

const fake = `
import { writeFileSync } from 'node:fs';
const [mode, run, shuffle, seed, json, output, reporter] = process.argv.slice(1);
if (run !== 'run' || shuffle !== '--sequence.shuffle' || seed !== '--sequence.seed=42'
  || json !== '--reporter=json' || !reporter.endsWith('/src/scout/reporter.ts')) process.exit(9);
if (mode === 'timeout') setInterval(() => {}, 1_000);
else if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
else if (mode === 'crash') process.exitCode = 2;
else if (mode !== 'missing') {
  const name = process.cwd() + '/sample.test.ts';
  const status = mode === 'failure' ? 'failed' : mode === 'skipped' ? 'skipped' : 'passed';
  const test = { title: 'sample', error: status === 'failed' ? ${JSON.stringify(fingerprint)} : undefined };
  const testResults = [{ name, status, assertionResults: mode === 'empty' ? [] : [{ status }] }];
  writeFileSync(output.split('=')[1], mode === 'malformed' ? '{' : JSON.stringify({
    numTotalTests: mode === 'empty' ? 0 : 1, testResults,
  }));
  if (mode !== 'no-evidence') writeFileSync(process.env.SCOUT_EVIDENCE, JSON.stringify({
    invalid: mode === 'unhandled', modules: [{ name, project: '', tests: [test] }],
  }));
  if (mode === 'failure' || mode === 'bad-exit') process.exitCode = 1;
}
`;
const runFake = (dir: string, mode: string) => runSuite(slot, {
  dir, target: dir, command: { file: process.execPath, args: ['--input-type=module', '-e', fake, '--', mode] },
  timeoutMs: mode === 'timeout' ? 100 : 120_000,
});

it('uses array arguments, the target cwd and both reports', async () => {
  expect(await runFake(dir, 'pass')).toEqual({ ...slot, valid: true, tests: [{ id: 'sample.test.ts > sample', status: 'passed' }] });
  expect(await runFake(dir, 'failure')).toEqual({ ...slot, valid: true, tests: [
    { id: 'sample.test.ts > sample', status: 'failed', error: fingerprint },
  ] });
});

it.each(['timeout', 'signal', 'crash', 'missing', 'empty', 'skipped', 'malformed', 'no-evidence', 'unhandled', 'bad-exit'])(
  'rejects a %s run', async (mode) => {
    expect(await runFake(dir, mode)).toEqual({ ...slot, valid: false, tests: [] });
  },
);

it.each(['tick', 'exit'])('rejects a run with a sleep gap detected on %s', async (when) => {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    const run = runFake(dir, 'pass');
    vi.setSystemTime(5_001);
    if (when === 'tick') {
      vi.advanceTimersByTime(1_000);
      // Leave no gap for the exit check so only the interval can invalidate the run.
      vi.setSystemTime(0);
    }
    expect(await run).toEqual({ ...slot, valid: false, tests: [] });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('rejects a command that cannot be launched', async () => {
  expect(await runSuite(slot, { dir, target: dir, command: { file: join(dir, 'no-such-file'), args: [] } }))
    .toEqual({ ...slot, valid: false, tests: [] });
});

it('loads the TypeScript reporter with real Vitest and extracts the failing assertion', async () => {
  symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'sample.test.ts'), `import { describe, expect, it } from 'vitest';
describe('shop', () => {
  it('good', () => expect(1).toBe(1));
  it('bad', () => expect(1).toBe(2));
  it.skip('skipped', () => {});
});\n`);
  const run = await runSuite(slot, { target: dir, dir, timeoutMs: 8_000 });
  expect(run.valid).toBe(true);
  expect(run.tests).toEqual(expect.arrayContaining([
    { id: 'sample.test.ts > shop > good', status: 'passed' },
    { id: 'sample.test.ts > shop > skipped', status: 'skipped' },
    { id: 'sample.test.ts > shop > bad', status: 'failed', error: {
      name: 'AssertionError', message: expect.stringContaining('expected 1 to be 2'),
      assertion: "it('bad', () => expect(1).toBe(2));",
    } },
  ]));
}, 10_000);

it('preserves non-assertion error details without inventing a source line', () => {
  const evidence = join(dir, 'evidence.json');
  vi.stubEnv('SCOUT_EVIDENCE', evidence);
  const file = join(dir, 'sample.test.ts');
  writeFileSync(file, '  expect(a).toBe(b)\n');
  type Modules = Parameters<NonNullable<Reporter['onTestRunEnd']>>[0];
  const modules = [{ moduleId: file, project: { name: 'shop' }, errors: () => [], children: {
    allSuites: () => [], allTests: () => [
      { fullName: 'assertion', result: () => ({ errors: [{ ...fingerprint, stack: `error\n    at f (${file}:1:3)` }] }) },
      { fullName: 'other', result: () => ({ errors: [{ message: 'missing stack' }] }) },
    ],
  } }] as unknown as Modules;
  new ScoutReporter().onTestRunEnd(modules, [], 'failed');
  expect(JSON.parse(readFileSync(evidence, 'utf8'))).toEqual({ invalid: false, modules: [{ name: file, project: 'shop', tests: [
    { title: 'assertion', error: fingerprint }, { title: 'other', error: { name: 'Error', message: 'missing stack', assertion: '' } },
  ] }] });
  new ScoutReporter().onTestRunEnd(modules, [], 'interrupted');
  expect(JSON.parse(readFileSync(evidence, 'utf8')).invalid).toBe(true);
});

it('skips recorded slots including invalid ones, repairs torn lines, and classifies only valid runs on HEAD', () => {
  const store = openResults(dir);
  const passed = { id: 'flake', status: 'passed' } as const;
  const failed = { id: 'flake', status: 'failed', error: fingerprint } as const;
  const first: Run = { ...slot, valid: true, tests: [passed, { id: 'skipped', status: 'skipped' }] };
  store.append(first);
  store.append({ ...first, tests: [failed] });
  appendFileSync(join(dir, 'results.jsonl'), '{"runId":"b1-r2');
  const resumed = openResults(dir);
  resumed.append({ ...first, runId: 'b1-r2', tests: [failed, { ...failed, id: 'broken' }] });
  resumed.append({ ...first, runId: 'b1-r3', commit: 'old', tests: [{ ...passed, id: 'broken' }] });
  resumed.append({ ...first, runId: 'b1-r4', valid: false, tests: [{ ...passed, id: 'broken' }] });
  expect(openResults(dir).all()).toHaveLength(4);
  expect(resumed.has('b1-r4')).toBe(true);
  expect(classifyCommit(resumed.all(), 'abc')).toEqual({
    flake: { label: 'flaky', failures: 1, runs: 2 }, broken: { label: 'broken', failures: 1, runs: 1 },
  });
});
