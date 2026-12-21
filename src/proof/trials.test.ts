import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { selectTest, trialRunner } from './trials.ts';
import { git, systemPath } from '../git.ts';
import { createWorktree, dependenciesIntact } from './worktree.ts';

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
const { SCOUT_EVIDENCE, DETERMINISTIC, SCHEDULE_LOG } = process.env;
if (process.env.SECRET_TEST_VALUE || process.env.PATH !== ${JSON.stringify(systemPath)}) process.exit(11);
const [scenario, mode, run, file, loader, cache, json, output, reporter, ...rest] = process.argv.slice(1);
const name = process.cwd() + '/sample.test.ts';
if (run !== 'run' || file !== name || process.argv.includes('-t')
  || loader !== '--configLoader=runner' || cache !== '--no-cache' || json !== '--reporter=json'
  || !reporter.endsWith('/src/scout/reporter.ts')) process.exit(9);
if (mode === 'none' ? DETERMINISTIC !== undefined || SCHEDULE_LOG !== undefined || rest.length !== 0
  : DETERMINISTIC !== mode || !SCHEDULE_LOG || rest.join(' ') !== '--config repro/demo/vitest.config.ts') process.exit(10);
if (mode === 'on') writeFileSync(SCHEDULE_LOG, 'armed\\npaired\\n');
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
  vi.stubEnv('DETERMINISTIC', 'inherited');
  vi.stubEnv('SCHEDULE_LOG', 'inherited');
  vi.stubEnv('SECRET_TEST_VALUE', 'not inherited');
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

it('skips previously recorded proof slots and runs only missing slots on resume', async () => {
  const make = (scenario: string) => trialRunner({ worktree: dir, dir: artifacts, test, trigger: 'demo', resumeDir: dir,
    command: { file: process.execPath, args: ['--input-type=module', '-e', fake, '--', scenario, 'none'] } });
  expect(await make('pass')('normal', 1, 'none')).toEqual([{ outcome: 'pass', markers: [] }]);
  expect(await make('failure')('normal', 2, 'none')).toEqual([{ outcome: 'pass', markers: [] }, { outcome: 'fail', markers: [], fingerprint }]);
});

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
if (process.env.DETERMINISTIC === 'on') appendFileSync(process.env.SCHEDULE_LOG, 'fired\\n');\n`);
  writeFileSync(join(dir, 'sample.test.ts'), `import { describe, expect, it } from 'vitest';
describe('shop', () => {
  it('fails independently of the target', () => { throw new Error('unrelated'); });
  it('handles (1 + 2)', () => expect(process.env.DETERMINISTIC).not.toBe('on'));
});\n`);
  const run = trialRunner({ worktree: dir, dir: artifacts, test, trigger: 'demo' });
  expect(await run('forced', 1, 'on')).toEqual([{ outcome: 'fail', markers: ['fired'], fingerprint: {
    name: 'AssertionError', message: expect.any(String), assertion: "it('handles (1 + 2)', () => expect(process.env.DETERMINISTIC).not.toBe('on'));",
  } }]);
  expect(await run('normal', 1, 'none')).toEqual([{ outcome: 'pass', markers: [] }]);
}, 10_000);

it('removes Vitest caches before dependency checks while checking every other dependency path', () => {
  const target = join(dir, 'target');
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  writeFileSync(join(target, 'node_modules/local'), 'before');
  writeFileSync(join(target, '.gitignore'), 'node_modules/\\n');
  git(target, 'init', '-q');
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.test', 'commit', '-qm', 'Seed', '--no-gpg-sign');
  const tree = createWorktree(join(dir, 'night'), 'demo', target, 'HEAD', join(dir, 'trees'));
  for (const cache of ['.vite', '.vite-temp']) {
    mkdirSync(join(tree.path, 'node_modules', cache), { recursive: true });
    writeFileSync(join(tree.path, 'node_modules', cache, 'cache'), 'generated');
  }
  expect(dependenciesIntact(tree)).toBe(true);
  expect(readdirSync(join(tree.path, 'node_modules')).filter((name) => ['.vite', '.vite-temp'].includes(name))).toEqual([]);
  expect(dependenciesIntact(tree)).toBe(true); // still intact on the next check, with no caches left
  writeFileSync(join(tree.path, 'node_modules/local'), 'changed');
  expect(dependenciesIntact(tree)).toBe(false);
});

it('cleans up caches at the start and end of each proof phase', async () => {
  const target = join(dir, 'target');
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  writeFileSync(join(target, test.file), 'before');
  git(target, 'init', '-q');
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.test', 'commit', '-qm', 'Seed', '--no-gpg-sign');
  const tree = createWorktree(join(dir, 'night'), 'demo', target, 'HEAD', join(dir, 'trees'));
  const cache = 'node_modules/.vite';
  const script = `import { existsSync, mkdirSync } from 'node:fs';
    if (existsSync('${cache}')) process.exit(12);
    mkdirSync('${cache}');\n${fake}`;
  const run = trialRunner({ tree, worktree: tree.path, dir: artifacts, test, trigger: 'demo',
    command: { file: process.execPath, args: ['--input-type=module', '-e', script, '--', 'pass', 'none'] } });
  for (const phase of ['fixed-on', 'fixed-normal']) {
    mkdirSync(join(tree.path, cache));
    expect(await run(phase, 1, 'none')).toEqual([{ outcome: 'pass', markers: [] }]);
    expect(readdirSync(join(tree.path, 'node_modules'))).toEqual([]);
  }
});

it.each(['sample.test.ts', 'node_modules/local', 'new-app.ts'])('invalidates a trial that changes %s', async (path) => {
  const target = join(dir, 'target');
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  writeFileSync(join(target, 'node_modules/local'), 'before');
  writeFileSync(join(target, test.file), 'before');
  writeFileSync(join(target, '.gitignore'), 'node_modules/\n');
  git(target, 'init', '-q');
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.test', 'commit', '-qm', 'Seed', '--no-gpg-sign');
  const tree = createWorktree(join(dir, 'night'), 'demo', target, 'HEAD', join(dir, 'trees'));
  const run = trialRunner({ tree, worktree: tree.path, dir: artifacts, test, trigger: 'demo',
    command: { file: process.execPath, args: ['--input-type=module', '-e', fake + `\nwriteFileSync(${JSON.stringify(path)}, 'after');`, '--', 'pass', 'none'] } });
  expect(await run('checked', 2, 'none')).toEqual(Array.from({ length: 2 }, () => ({ outcome: 'invalid', markers: [],
    reason: path.startsWith('node_modules/') ? 'Trial phase changed node_modules' : 'Trial changed worktree files or Git metadata' })));
  expect(await run('later', 1, 'none')).toMatchObject([{ outcome: 'invalid' }]);
});

it('parses project-qualified IDs and rejects paths outside the checkout', () => {
  expect(selectTest('[unit] src/shop.test.ts > shop > check')).toMatchObject({ project: 'unit', file: 'src/shop.test.ts' });
  for (const id of ['no file separator', '/tmp/test.ts > check', '../test.ts > check']) expect(() => selectTest(id)).toThrow('Invalid Scout test id');
});
