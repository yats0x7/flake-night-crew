import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { selectTest, trialRunner } from './trials.ts';

let dir: string;
let artifacts: string;
const test = selectTest('sample.test.ts > shop > handles (1 + 2)');
const fingerprint = { name: 'AssertionError', message: 'not equal', assertion: 'expect(a).toBe(b)' };

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'proof-trials-')));
  artifacts = join(dir, 'artifacts');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const fake = `
import { writeFileSync } from 'node:fs';
const { SCOUT_EVIDENCE, TRIGGER, TRIGGER_MARKERS } = process.env;
const [scenario, mode, run, file, loader, cache, json, output, reporter, ...rest] = process.argv.slice(1);
const name = process.cwd() + '/sample.test.ts';
if (run !== 'run' || file !== name || process.argv.includes('-t')
  || loader !== '--configLoader=runner' || cache !== '--no-cache' || json !== '--reporter=json'
  || !reporter.endsWith('/src/scout/reporter.ts')) process.exit(9);
if (mode === 'none' ? TRIGGER !== undefined || TRIGGER_MARKERS !== undefined || rest.length !== 0
  : TRIGGER !== mode || !TRIGGER_MARKERS || rest.join(' ') !== '--config repro/demo/vitest.config.ts') process.exit(10);
if (mode === 'on') writeFileSync(TRIGGER_MARKERS, 'armed\\npaired\\n');
console.log('child output');
if (scenario === 'timeout') setInterval(() => {}, 1000);
else if (scenario === 'signal') process.kill(process.pid, 'SIGTERM');
else if (scenario === 'crash') process.exitCode = 2;
else if (scenario !== 'missing') {
  const status = scenario === 'failure' ? 'failed' : scenario === 'skipped' ? 'skipped' : 'passed';
  const entries = scenario === 'empty' ? [] : [{ status }];
  writeFileSync(output.split('=')[1], JSON.stringify({ numTotalTests: entries.length,
    testResults: [{ name, status, assertionResults: entries }] }));
  writeFileSync(SCOUT_EVIDENCE, JSON.stringify({ invalid: scenario === 'unhandled', modules: [{ name, project: '', tests: [{
    title: scenario === 'wrong-test' ? 'other' : 'shop > handles (1 + 2)',
    error: scenario === 'failure' ? ${JSON.stringify(fingerprint)} : undefined,
  }] }] }));
  if (scenario === 'failure') process.exitCode = 1;
}
`;

const runner = (scenario: string, mode: string) => trialRunner({ worktree: dir, dir: artifacts, test, trigger: 'demo',
  command: { file: process.execPath, args: ['--input-type=module', '-e', fake, '--', scenario, mode] },
  timeoutMs: scenario === 'timeout' ? 100 : undefined });

it('writes isolated evidence for fresh processes on, off and with no trigger', async () => {
  vi.stubEnv('TRIGGER', 'inherited');
  vi.stubEnv('TRIGGER_MARKERS', 'inherited');
  const failure = { outcome: 'fail', fingerprint, markers: ['armed', 'paired'] };
  expect(await runner('failure', 'on')('forced', 5, 'on')).toEqual(Array.from({ length: 5 }, () => failure));
  expect(await runner('pass', 'off')('control', 1, 'off')).toEqual([{ outcome: 'pass', markers: [] }]);
  expect(await runner('pass', 'none')('normal', 1, 'none')).toEqual([{ outcome: 'pass', markers: [] }]);
  const forced = join(artifacts, readdirSync(artifacts).find((path) => path.startsWith('forced-'))!);
  expect(readdirSync(forced)).toHaveLength(5);
  expect(readFileSync(join(forced, '1', 'stdout.log'), 'utf8')).toContain('child output');
  expect(JSON.parse(readFileSync(join(forced, '5', 'result.json'), 'utf8'))).toEqual(failure);
});

it.each(['timeout', 'signal', 'crash', 'missing', 'empty', 'skipped', 'unhandled', 'wrong-test'])(
  'marks %s invalid, not a test failure', async (scenario) => {
    expect(await runner(scenario, 'none')('normal', 1, 'none')).toEqual([{ outcome: 'invalid', markers: [], reason: expect.any(String) }]);
  },
);

it('marks a launch error invalid', async () => {
  const run = trialRunner({ worktree: dir, dir: artifacts, test, trigger: 'demo', command: { file: join(dir, 'missing'), args: [] } });
  expect(await run('normal', 1, 'none')).toMatchObject([{ outcome: 'invalid', reason: expect.stringContaining('ENOENT') }]);
});

it('runs the whole Vitest file and uses only the target test result', async () => {
  symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir');
  mkdirSync(join(dir, 'repro/demo'), { recursive: true });
  writeFileSync(join(dir, 'vitest.config.ts'), `export default { test: { sequence: { shuffle: true } } };\n`);
  writeFileSync(join(dir, 'repro/demo/vitest.config.ts'), `import { mergeConfig } from 'vitest/config';
import base from '../../vitest.config.ts';
export default mergeConfig(base, { test: { setupFiles: ['./repro/demo/trigger.ts'] } });\n`);
  writeFileSync(join(dir, 'repro/demo/trigger.ts'), `import { appendFileSync } from 'node:fs';
if (process.env.TRIGGER === 'on') appendFileSync(process.env.TRIGGER_MARKERS, 'fired\\n');\n`);
  writeFileSync(join(dir, 'sample.test.ts'), `import { describe, expect, it } from 'vitest';
describe('shop', () => {
  it('fails independently of the target', () => { throw new Error('unrelated'); });
  it('handles (1 + 2)', () => expect(process.env.TRIGGER).not.toBe('on'));
});\n`);
  const run = trialRunner({ worktree: dir, dir: artifacts, test, trigger: 'demo' });
  expect(await run('forced', 1, 'on')).toEqual([{ outcome: 'fail', markers: ['fired'], fingerprint: {
    name: 'AssertionError', message: expect.any(String), assertion: "it('handles (1 + 2)', () => expect(process.env.TRIGGER).not.toBe('on'));",
  } }]);
  expect(await run('normal', 1, 'none')).toEqual([{ outcome: 'pass', markers: [] }]);
}, 10_000);

it('parses project-qualified IDs and rejects paths outside the checkout', () => {
  expect(selectTest('[unit] src/shop.test.ts > shop > check')).toMatchObject({ project: 'unit', file: 'src/shop.test.ts' });
  for (const id of ['no file separator', '/tmp/test.ts > check', '../test.ts > check']) expect(() => selectTest(id)).toThrow('Invalid Scout test id');
});
