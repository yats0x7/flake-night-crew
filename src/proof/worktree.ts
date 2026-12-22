import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { childEnv, git } from '../git.ts';
import { frameworkFor } from '../frameworks/index.ts';
import { additions, dependencyManifest, fileHashes, inside, trackedFiles } from './integrity.ts';

export type Worktree = { path: string; target: string; commit: string; dependencies: string };

export function configuredWorkRoot(root: string, target: string, value: unknown = '../flake-night-work'): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid workRoot');
  const destination = resolve(root, value);
  const validate = (path: string) => {
    if (inside(root, path) || inside(target, path)) throw new Error('workRoot must be outside the crew and target repositories');
  };
  validate(destination);
  function canonical(path: string): string {
    try { return realpathSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return join(canonical(dirname(path)), basename(path));
    }
  }
  const path = canonical(destination);
  validate(path);
  return path;
}
export const isName = (name: string) => /^[a-z0-9-]+$/.test(name);

export function removeWorktree({ target, path }: Worktree): void {
  const entries = git(target, 'worktree', 'list', '--porcelain', '-z').split('\0');
  if (entries.includes(`worktree ${path}`)) git(target, 'worktree', 'remove', '--force', '--', path);
}

const dependencyDir = (target: string) => {
  const adapter = frameworkFor(target);
  return adapter ? adapter.dependencies : 'node_modules';
};

export function resetWorktree(tree: Worktree): void {
  const folder = dependencyDir(tree.target);
  const dependencies = folder && realpathSync(join(tree.target, folder));
  removeWorktree(tree);
  git(tree.target, 'worktree', 'add', '--detach', '--', tree.path, tree.commit);
  if (!folder || !dependencies) {
    tree.dependencies = '';
    return;
  }
  try {
    const copy = join(tree.path, folder);
    if (process.platform !== 'darwin' || spawnSync('/bin/cp', ['-cR', dependencies, copy], { env: childEnv() }).status !== 0) {
      rmSync(copy, { recursive: true, force: true });
      cpSync(dependencies, copy, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    }
    tree.dependencies = dependencyManifest(copy);
  } catch (error) {
    removeWorktree(tree);
    throw error;
  }
}

export function createWorktree(nightDir: string, id: string, target: string, commit: string, workRoot: string): Worktree {
  if (!isName(id)) throw new Error('Invalid worktree id');
  mkdirSync(workRoot, { recursive: true });
  const realWorkRoot = realpathSync(workRoot);
  const parent = join(realWorkRoot, basename(nightDir));
  mkdirSync(parent, { recursive: true });
  if (lstatSync(parent).isSymbolicLink()) throw new Error('Worktree parent must not be redirected');
  const path = join(parent, id);
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error('Worktree parent must not be redirected');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  target = realpathSync(target);
  const tree = {
    path, target, dependencies: '',
    commit: git(target, 'rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`).trim(),
  };
  resetWorktree(tree);
  return tree;
}

export function outsideTriggerChanges(tree: Worktree, id: string): string[] {
  if (!isName(id)) throw new Error('Invalid trigger id');
  const root = `repro/${id}/`;
  // Tracked files must be unchanged, even inside the trigger directory.
  const { flagged, paths } = trackedFiles(tree.path, tree.commit);
  const changes = new Set(flagged);
  for (const [path, hash] of fileHashes(tree.path, paths.keys())) if (hash !== paths.get(path)) changes.add(path);
  // Check staged changes separately (e.g. stage an edit, then restore the working copy).
  for (const path of git(tree.path, 'diff', '--cached', '--no-renames', '--name-only', '-z', tree.commit, '--').split('\0').filter(Boolean)) {
    changes.add(path);
  }
  if (git(tree.path, 'rev-parse', 'HEAD').trim() !== tree.commit) changes.add('HEAD');
  for (const entry of git(tree.path, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored').split('\0').filter(Boolean)) {
    const path = entry.slice(3);
    const added = entry.startsWith('?? ') || entry.startsWith('!! ');
    if (added && (path === root.slice(0, -1) || path.startsWith(root))) continue;
    if (added && (path === 'node_modules' || path.startsWith('node_modules/'))) continue;
    changes.add(path);
  }
  if (!dependenciesIntact(tree)) changes.add('node_modules');
  return [...changes];
}

export function dependenciesIntact(tree: Worktree): boolean {
  const folder = dependencyDir(tree.target);
  // Runners without a copied dependency folder (pytest, Go) keep theirs outside the worktree.
  if (!folder) return tree.dependencies === '';
  try {
    const root = join(tree.path, folder);
    const removesCache = ['.vite', '.vite-temp'].some((name) => lstatSync(join(root, name), { throwIfNoEntry: false }) !== undefined);
    const current = dependencyManifest(root);
    if (current === tree.dependencies) return true;
    if (!removesCache) return false;
    const withoutRootCtime = (manifest: string) => {
      const entries = JSON.parse(manifest) as unknown[][];
      if (Array.isArray(entries[0]) && entries[0][0] === '') entries[0][3] = 'stable';
      return JSON.stringify(entries);
    };
    if (withoutRootCtime(current) !== withoutRootCtime(tree.dependencies)) return false;
    // Removing the cache itself changes the dependency root's ctime. Keep
    // the verified post-cleanup baseline for the next diff or proof phase.
    tree.dependencies = current;
    return true;
  } catch { return false; }
}

export function trialSnapshot(tree: Worktree) {
  const { flagged, paths } = trackedFiles(tree.path, tree.commit);
  if (flagged.size || git(tree.path, 'rev-parse', 'HEAD').trim() !== tree.commit) throw new Error('Trial changed Git metadata');
  const local = additions(tree.path).filter((path) => path !== 'node_modules' && !path.startsWith('node_modules/'));
  const staged = git(tree.path, 'diff', '--cached', '--raw', '-z', tree.commit, '--');
  return JSON.stringify([staged, [...fileHashes(tree.path, new Set([...paths.keys(), ...local])).entries()].sort((a, b) => a[0].localeCompare(b[0]))]);
}
