import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../git.ts';

export type Worktree = { path: string; target: string; commit: string };
export const isName = (name: string) => /^[a-z0-9-]+$/.test(name);

export function removeWorktree({ target, path }: Worktree): void {
  const entries = git(target, 'worktree', 'list', '--porcelain', '-z').split('\0');
  if (entries.includes(`worktree ${path}`)) git(target, 'worktree', 'remove', '--force', '--', path);
}

export function resetWorktree(tree: Worktree): void {
  const dependencies = realpathSync(join(tree.target, 'node_modules'));
  removeWorktree(tree);
  git(tree.target, 'worktree', 'add', '--detach', '--', tree.path, tree.commit);
  try {
    symlinkSync(dependencies, join(tree.path, 'node_modules'), 'dir');
  } catch (error) {
    removeWorktree(tree);
    throw error;
  }
}

export function createWorktree(nightDir: string, id: string, target: string, commit: string): Worktree {
  if (!isName(id)) throw new Error('Invalid worktree id');
  const parent = join(nightDir, 'worktrees');
  mkdirSync(parent, { recursive: true });
  target = realpathSync(target);
  const tree = {
    path: join(realpathSync(parent), id), target,
    commit: git(target, 'rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`).trim(),
  };
  resetWorktree(tree);
  return tree;
}

export function outsideTriggerChanges(tree: Worktree, id: string): string[] {
  if (!isName(id)) throw new Error('Invalid trigger id');
  const root = `repro/${id}/`;
  // Tracked files must be unchanged, even inside the trigger directory.
  const changes = new Set(git(tree.path, 'diff', '--no-renames', '--name-only', '-z', tree.commit, '--')
    .split('\0').filter(Boolean));
  // Check staged changes separately (e.g. stage an edit, then restore the working copy).
  for (const path of git(tree.path, 'diff', '--cached', '--no-renames', '--name-only', '-z', tree.commit, '--').split('\0').filter(Boolean)) {
    changes.add(path);
  }
  if (git(tree.path, 'rev-parse', 'HEAD').trim() !== tree.commit) changes.add('HEAD');
  for (const entry of git(tree.path, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored').split('\0').filter(Boolean)) {
    const path = entry.slice(3);
    const added = entry.startsWith('?? ') || entry.startsWith('!! ');
    if (added && (path === root.slice(0, -1) || path.startsWith(root))) continue;
    if (added && path === 'node_modules') continue;
    changes.add(path);
  }
  const dependencies = join(tree.path, 'node_modules');
  if (!lstatSync(dependencies, { throwIfNoEntry: false })?.isSymbolicLink()
    || readlinkSync(dependencies) !== realpathSync(join(tree.target, 'node_modules'))) changes.add('node_modules');
  return [...changes];
}
