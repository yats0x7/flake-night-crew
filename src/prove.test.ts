import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeJson } from './files.ts';
import { git } from './git.ts';
import { latestScoutEvidence, main, parseProveArgs, runProof } from './prove.ts';
import { trialRunner } from './proof/trials.ts';
import { configuredWorkRoot, createWorktree, outsideTriggerChanges, removeWorktree, resetWorktree } from './proof/worktree.ts';

vi.mock('./proof/trials.ts', async (original) => ({ ...await original<typeof import('./proof/trials.ts')>(), trialRunner: vi.fn() }));

let root: string;
let target: string;
let commit: string;
let workRoot: string;
const id = 'src/file.test.ts > test';
const fingerprint = { name: 'AssertionError', message: 'not equal', assertion: 'expect(a).toBe(b)' };
const names = ['--target', 'demo', '--test', id, '--trigger', 'hand-written'];
const parsed = { target: 'demo', test: id, trigger: 'hand-written', fix: undefined };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'prove-')));
  target = join(root, 'target');
  workRoot = realpathSync(mkdtempSync(join(tmpdir(), 'proof-worktrees-')));
  mkdirSync(join(target, 'node_modules'), { recursive: true });
  git(target, 'init', '-q');
  writeFileSync(join(target, 'app.ts'), 'before\n');
  writeFileSync(join(target, '.gitignore'), 'node_modules/\nignored/\n');
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Proof test', '-c', 'user.email=proof@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Fixture');
  commit = git(target, 'rev-parse', 'HEAD').trim();
});
afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); rmSync(workRoot, { recursive: true, force: true }); });

function night(name: string, startedAt: number, repo = target, failures = 1, withEvidence = true) {
  const path = join(root, 'runs', name);
  mkdirSync(path, { recursive: true });
  writeJson(join(path, 'night.json'), { target: repo, startedAt });
  writeJson(join(path, 'stats.json'), { commit, tests: { [id]: { label: failures ? 'flaky' : 'healthy', failures, runs: 20 } } });
  const run = (runId: string, revision: string, valid: boolean, message: string) => JSON.stringify({
    runId, commit: revision, valid, seed: 1, tests: [{ id, status: 'failed', error: { ...fingerprint, message } }],
  });
  if (withEvidence) writeFileSync(join(path, 'results.jsonl'), [run('good', commit, true, fingerprint.message),
    run('unrelated', 'other', true, 'wrong commit'), run('invalid', commit, false, 'wrong run')].join('\n'));
  return path;
}

it('validates name-only arguments before using them as path components', async () => {
  expect(parseProveArgs(names)).toEqual(parsed);
  expect(parseProveArgs([...names, '--fix', 'fix-1']).fix).toBe('fix-1');
  expect(() => parseProveArgs([])).toThrow('Usage:');
  expect(() => parseProveArgs([...names, '--unknown', 'x'])).toThrow();
  for (const value of ['../escape', 'dir/name', 'UPPER', 'a_b', 'with space', '/absolute', 'race.patch']) {
    expect(() => parseProveArgs([...names.slice(0, -1), value])).toThrow('Invalid trigger name');
    expect(() => parseProveArgs([...names, '--fix', value])).toThrow('Invalid fix name');
    expect(() => parseProveArgs(['--target', value, ...names.slice(2)])).toThrow('Invalid target name');
  }
  await expect(runProof({ ...parsed, fix: '../escape' }, root)).rejects.toThrow('Invalid target, trigger or fix name');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await main([])).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
});

it('uses the newest stats for the target and a valid matching failure on the same commit', () => {
  night('older', 1, target, 2);
  const newest = night('newer', 2);
  night('other-target', 3, '/elsewhere');
  expect(latestScoutEvidence(join(root, 'runs'), target, id)).toEqual({ dir: newest, commit, fingerprint, failureRate: 0.05, failures: 1, total: 20 });
  expect(() => latestScoutEvidence(join(root, 'runs'), target, 'missing')).toThrow('No Scout stats');
  night('no-results', 4, target, 1, false);
  expect(() => latestScoutEvidence(join(root, 'runs'), target, id)).toThrow('No Scout failure fingerprint');
  night('healthy', 5, target, 0);
  expect(() => latestScoutEvidence(join(root, 'runs'), target, id)).toThrow('did not classify');
});

it('creates, resets and removes detached worktrees without touching the source checkout', () => {
  const dir = night('worktree', 1);
  expect(() => createWorktree(dir, '../escape', target, commit, workRoot)).toThrow('Invalid worktree id');
  const tree = createWorktree(dir, 'race', target, commit, workRoot);
  expect(tree.path).toBe(join(workRoot, 'worktree/race'));
  expect(git(tree.path, 'branch', '--show-current').trim()).toBe('');
  writeFileSync(join(tree.path, 'node_modules/local'), 'local only');
  expect(existsSync(join(target, 'node_modules/local'))).toBe(false);
  expect(outsideTriggerChanges(tree, 'race')).toContain('node_modules');
  resetWorktree(tree);
  mkdirSync(join(tree.path, 'repro/race'), { recursive: true });
  writeFileSync(join(tree.path, 'repro/race/vitest.config.ts'), 'export default {};');
  expect(outsideTriggerChanges(tree, 'race')).toEqual([]);
  writeFileSync(join(tree.path, 'app.ts'), 'modified');
  git(tree.path, 'add', 'app.ts');
  writeFileSync(join(tree.path, 'app.ts'), 'before\n');
  writeFileSync(join(tree.path, 'repro/race-copy'), 'not in the allowed directory');
  mkdirSync(join(tree.path, 'ignored'));
  writeFileSync(join(tree.path, 'ignored/suspicious.log'), 'ignored');
  expect(outsideTriggerChanges(tree, 'race')).toEqual(expect.arrayContaining(['app.ts', 'repro/race-copy', 'ignored/suspicious.log']));
  expect(readFileSync(join(target, 'app.ts'), 'utf8')).toBe('before\n');
  expect(createWorktree(dir, 'race', target, commit, workRoot).path).toBe(tree.path);
  resetWorktree(tree);
  expect(outsideTriggerChanges(tree, 'race')).toEqual([]);
  rmSync(join(tree.path, 'node_modules'), { recursive: true });
  expect(outsideTriggerChanges(tree, 'race')).toEqual(['node_modules']);
  resetWorktree(tree);
  expect(outsideTriggerChanges(tree, 'race')).toEqual([]);
  removeWorktree(tree);
  removeWorktree(tree);
  expect(existsSync(tree.path)).toBe(false);
});

it('allows symlinks above the work root but rejects symlinked worktree parents', () => {
  const dir = night('symlink-workroot', 1);
  const workRootAlias = join(root, 'work-root-alias');
  symlinkSync(root, workRootAlias, 'dir');
  const linkedRoot = join(workRootAlias, 'linked-work');
  const tree = createWorktree(dir, 'allowed', target, commit, linkedRoot);
  expect(tree.path).toBe(join(root, 'linked-work', basename(dir), 'allowed'));
  removeWorktree(tree);

  const protectedRoot = join(root, 'protected-work');
  mkdirSync(protectedRoot);
  symlinkSync(root, join(protectedRoot, basename(dir)), 'dir');
  expect(() => createWorktree(dir, 'rejected', target, commit, protectedRoot)).toThrow('Worktree parent must not be redirected');
});

it('resolves the default and rejects a work root inside either repository', () => {
  expect(configuredWorkRoot(root, target)).toBe(join(root, '..', 'flake-night-work'));
  expect(configuredWorkRoot(root, target, workRoot)).toBe(workRoot);
  expect(() => configuredWorkRoot(root, target, './work')).toThrow('outside');
  expect(() => configuredWorkRoot(root, target, target)).toThrow('outside');
  expect(() => configuredWorkRoot(root, target, 4)).toThrow('Invalid workRoot');
});

it.each(['--skip-worktree', '--assume-unchanged'])('reports hidden tracked edits as changes (%s)', (flag) => {
  const tree = createWorktree(night('hidden', 1), 'race', target, commit, workRoot);
  git(tree.path, 'update-index', flag, 'app.ts');
  writeFileSync(join(tree.path, 'app.ts'), 'hidden');
  expect(git(tree.path, 'diff')).toBe('');
  expect(outsideTriggerChanges(tree, 'race')).toContain('app.ts');
});

it('ignores ambient Git controls', () => {
  vi.stubEnv('GIT_DIR', join(root, 'missing'));
  vi.stubEnv('GIT_INDEX_FILE', join(root, 'empty-index'));
  try { expect(git(target, 'rev-parse', 'HEAD').trim()).toBe(commit); } finally { vi.unstubAllEnvs(); }
});

it('logs each CLI phase and only applies a named patch to the detached worktree after acceptance', async () => {
  const dir = night('cli', 1);
  await expect(runProof(parsed, root)).rejects.toThrow('No relative repository path');
  writeJson(join(root, 'night.config.json'), { targets: { demo: './target' }, workRoot });
  await expect(runProof(parsed, root)).rejects.toThrow('must contain vitest.config.ts');
  const source = join(root, 'fixtures/triggers/hand-written');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'vitest.config.ts'), 'export default {};');
  mkdirSync(join(root, 'fixtures/fixes'));
  writeFileSync(join(root, 'fixtures/fixes/stock.patch'), 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-before\n+fixed\n');
  writeFileSync(join(root, 'fixtures/fixes/trigger-edit.patch'), 'diff --git a/repro/hand-written/vitest.config.ts b/repro/hand-written/vitest.config.ts\n--- a/repro/hand-written/vitest.config.ts\n+++ b/repro/hand-written/vitest.config.ts\n@@ -1 +1 @@\n-export default {};\n+export default { hide: true };\n');
  const print = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(trialRunner).mockImplementation(({ worktree }) => async (phase, count) => {
    const forced = phase === 'unfixed-on';
    if (phase.startsWith('fixed')) expect(readFileSync(join(worktree, 'app.ts'), 'utf8')).toBe('fixed\n');
    return Array.from({ length: count }, () => forced ? { outcome: 'fail', fingerprint, markers: ['fired'] }
      : { outcome: 'pass', markers: phase === 'fixed-on' ? ['armed', 'deadline', 'late'] : [] });
  });
  expect(await runProof(parsed, root)).toEqual({ verdict: 'accepted' });
  expect(await runProof({ ...parsed, fix: 'stock' }, root)).toEqual({ verdict: 'proved', capped: false });
  await expect(runProof({ ...parsed, fix: 'trigger-edit' }, root)).rejects.toThrow('leave repro/ untouched');
  expect(readFileSync(join(target, 'app.ts'), 'utf8')).toBe('before\n');
  expect(readFileSync(join(dir, 'night.log'), 'utf8')).toContain('fixed-normal: 59/59 passed');
  expect(readFileSync(join(dir, 'events.jsonl'), 'utf8')).toContain('fix proved');
  expect(print).toHaveBeenCalledWith(expect.stringContaining('trigger accepted'));
});
