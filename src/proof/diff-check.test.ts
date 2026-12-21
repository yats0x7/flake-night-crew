import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { git } from '../git.ts';
import { checkDiff } from './diff-check.ts';
import { triggerFiles } from './trigger-files.ts';
import { createWorktree } from './worktree.ts';
import type { Worktree } from './worktree.ts';

let dir: string;
let tree: Worktree;
let trigger: Map<string, string>;
const id = 'order';
const testFile = 'src/cart.test.ts';
const config = `import { expect as verify, test as check } from 'vitest';
check('empty', () => verify([]).toEqual([]), 1000);
check.each([1])('row %s', (n) => verify(n).toBe(1));
`;
const app = 'export const items = [];\n';
function write(cwd: string, path: string, text: string) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}
function edit(path: string, text: string) { write(tree.path, path, text); }
function review(bugIsIn: 'test' | 'app' = 'test') { return checkDiff({ tree, id, trigger, bugIsIn, testFile }); }
function rejected(reason: string) { expect(review()).toMatchObject({ verdict: 'rejected', reason: expect.stringContaining(reason) }); }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fix-diff-'));
  const target = join(dir, 'target');
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  write(target, 'node_modules/dependency.js', 'export {};');
  git(target, 'init', '-q');
  write(target, '.gitignore', 'node_modules/\nignored/\n');
  write(target, 'src/app.ts', app);
  write(target, testFile, config);
  write(target, 'vitest.config.ts', 'export default { test: { testTimeout: 4000 } };');
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Unit Test', '-c', 'user.email=unit@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Seed');
  tree = createWorktree(dir, 'fix', target, git(target, 'rev-parse', 'HEAD').trim(), join(dir, 'work'));
  edit('repro/order/vitest.config.ts', 'export default {};');
  edit('repro/order/nested/trigger.ts', 'export {};');
  trigger = triggerFiles(tree.path, id);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('allows a focused test setup edit or an app fix; excludes the accepted trigger from size', () => {
  edit(testFile, config.replace('verify([])', 'verify(Array.of())'));
  expect(review()).toEqual({ verdict: 'accepted', files: 1, lines: 2, paths: [testFile] });
  expect(review('app')).toMatchObject({ verdict: 'rejected', reason: expect.stringContaining('application code') });
  edit('README.md', 'not an app fix');
  expect(review('app').verdict).toBe('rejected');
  edit('src/app.ts', 'export const items = new Map();\n');
  expect(review('app')).toEqual({ verdict: 'accepted', files: 3, lines: 5, paths: ['src/app.ts', testFile, 'README.md'] });
});

it('treats src/config.ts as application code, not repository configuration', () => {
  edit('src/config.ts', 'export const setting = true;');
  expect(review('app')).toEqual({ verdict: 'accepted', files: 1, lines: 1, paths: ['src/config.ts'] });
});

it.each(['repro/order/vitest.config.ts', 'repro/order/nested/trigger.ts', 'repro/other.ts', 'repro/order/additional.ts'])('rejects edits to %s', (path) => {
  edit(path, 'different'); rejected('repro/');
});

it('rejects missing or non-regular trigger files', () => {
  const file = join(tree.path, 'repro/order/vitest.config.ts');
  rmSync(file);
  rejected('repro/');
  symlinkSync(join(tree.path, testFile), file);
  rejected('repro/');
});

it.each([
  [config.split('\n').slice(0, 2).join('\n'), 'deletes or renames a test'],
  [config.replace("check('empty'", "check.skip('empty'"), 'skips or filters a test'],
  [config.replace('check.each', 'check.only.each'), 'skips or filters a test'],
  [config.replace('verify([]).toEqual([])', 'true'), 'removes an assertion'],
  [config.replace('verify([]).toEqual([])', 'verify([])'), 'removes an assertion'],
  [config.replace('1000', '1200'), 'raises a timeout'],
  [config.replace('1000', '0'), 'raises a timeout'],
  [config.replace(', 1000', ''), 'raises a timeout'],
  [config.replace('() => verify([]).toEqual([]), 1000', '1200, () => verify([]).toEqual([])'), 'raises a timeout'],
  [config.replace('verify([]).toEqual([])', 'verify([]).toBeDefined()'), 'removes an assertion'],
  [config.replace('verify([]).toEqual([])', '{}').replace('verify(n).toBe(1)', '{ verify(n).toBe(1); verify([]).toEqual([]); }'), 'removes an assertion'],
  [config.replace("{ expect as verify, test as check }", '* as v').replaceAll('check', 'v.test').replaceAll('verify', 'v.expect').replace('v.test.each', 'v.test.skip.each'), 'skips or filters a test'],
  [`${config}\nvi.setConfig({ retry: 2 });`, 'retry setting'],
  [`${config}\nimport { setTimeout as pause } from 'node:timers/promises';\nawait pause(100);`, 'adds a sleep'],
  [`${config}\nawait new Promise(resolve => setTimeout(resolve, 100));`, 'adds a sleep'],
])('rejects suppression in the test (%#)', (text, reason) => { edit(testFile, text); rejected(reason); });

it('rejects deleting the test file, permits a lower timeout, and rejects an increased config timeout', () => {
  rmSync(join(tree.path, testFile));
  rejected('deletes the selected test');
  edit(testFile, config.replace('1000', '800'));
  expect(review().verdict).toBe('accepted');
  edit('vitest.config.ts', 'export default { test: { testTimeout: 4500 } };');
  rejected('raises a timeout');
});

it('rejects new test config filters even when the selected test would still run', () => {
  edit('vitest.config.ts', `export default { test: { testTimeout: 4000, exclude: ['src/other.test.ts'] } };`);
  rejected('skips or filters a test');
});

it.each(['.github/workflows/ci.yml', 'ci/build.sh', '.gitlab-ci.yml', 'sonar-project.properties',
  'pkg/package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '.npmrc'])('rejects protected config %s', (path) => {
  edit(path, 'setting: changed'); rejected('CI, SonarQube or package config');
});

it('counts untracked and ignored additions and uses both sides of a line replacement', () => {
  edit('src/app.ts', `${app.trim()}\n${'// added\n'.repeat(80)}`);
  expect(review()).toEqual({ verdict: 'accepted', files: 1, lines: 80, paths: ['src/app.ts'] });
  edit('src/app.ts', `export const items = null;\n${'// added\n'.repeat(79)}`);
  rejected('more than 80 lines');
  edit('src/app.ts', 'export const items = null;');
  for (const extra of ['ignored/a.ts', 'b.ts', 'c.ts']) edit(extra, 'export {};');
  rejected('limit is 3');
});

it('rejects a no-op, staged concealment, and replaced dependency links', () => {
  rejected('did not change');
  edit('src/app.ts', 'changed');
  git(tree.path, 'add', 'src/app.ts');
  edit('src/app.ts', app);
  rejected('staged changes');
  git(tree.path, 'restore', '--staged', 'src/app.ts');
  rmSync(join(tree.path, 'node_modules'), { recursive: true });
  mkdirSync(join(tree.path, 'node_modules'));
  rejected('changed node_modules');
});

it.each(['--skip-worktree', '--assume-unchanged'])('rejects a concealed tracked edit (%s)', (flag) => {
  git(tree.path, 'update-index', flag, 'src/app.ts');
  edit('src/app.ts', 'hidden edit');
  expect(git(tree.path, 'diff')).toBe('');
  rejected('Git index flags');
});

it.each(['verify.poll(() => 1).toBe(1)', "vi['waitFor'](() => true)"])('rejects a retry helper: %s', (call) => {
  edit(testFile, `${config}\n${call};`);
  rejected('retry setting or helper');
});

it.each(['process.env.DETERMINISTIC', "process.env['SCHEDULE_LOG']", String.raw`process.env['SCHEDULE_\u004cOG']`])('rejects app reads of proof variables: %s', (read) => {
  edit('src/app.ts', `export const setting = ${read};`);
  rejected('proof-only environment variable');
});

it('rejects binary changes and symlinks', () => {
  edit('artifact', '\0'); rejected('binary');
  rmSync(join(tree.path, 'artifact'));
  symlinkSync('src/app.ts', join(tree.path, 'artifact'));
  rejected('non-regular');
});
