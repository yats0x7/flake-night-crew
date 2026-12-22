import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../git.ts';
import { frameworkFor } from '../frameworks/index.ts';
import { codePath as vitestCode, diffPolicy as vitestPolicy, protectedPath as vitestProtected, testPath as vitestTest } from './diff-policy.ts';
import { sameTrigger, triggerFiles } from './trigger-files.ts';
import { additions as addedPaths, fileHashes, records, trackedFiles } from './integrity.ts';
import { dependenciesIntact } from './worktree.ts';
import type { Worktree } from './worktree.ts';

type Options = { tree: Worktree; id: string; trigger: Map<string, string>; bugIsIn: 'app' | 'test'; testFile: string };
type DiffCheck = { verdict: 'accepted'; files: number; lines: number; paths: string[] } | { verdict: 'rejected'; reason: string };
const reproPath = (path: string) => path === 'repro' || path.startsWith('repro/');

export function checkDiff({ tree, id, trigger, bugIsIn, testFile }: Options): DiffCheck {
  const { path: cwd, commit } = tree;
  const reject = (reason: string): DiffCheck => ({ verdict: 'rejected', reason });
  const adapter = frameworkFor(cwd);
  const codePath = adapter?.sourceFile ?? vitestCode;
  const testPath = adapter?.testFile ?? vitestTest;
  const protectedPath = (path: string) => vitestProtected(path) || Boolean(adapter?.protectedFile(path));
  const diffPolicy = adapter?.diffPolicy ?? vitestPolicy;
  if (!dependenciesIntact(tree)) return reject('Fix changed node_modules');
  const { paths: baseline, flagged } = trackedFiles(cwd, commit);
  if (flagged.size) return reject(`Fix changed Git index flags: ${[...flagged].join(', ')}`);
  if (git(cwd, 'rev-parse', 'HEAD').trim() !== commit) return reject('Fix changed HEAD');
  const staged = records(git(cwd, 'diff', '--cached', '--no-renames', '--name-only', '-z', commit, '--'));
  const tracked = new Map(records(git(cwd, 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--numstat', '-z', commit, '--'))
    .map((entry) => {
      const [added, removed, ...path] = entry.split('\t');
      return [path.join('\t'), Number(added) + Number(removed)] as const;
    }));
  for (const [path, hash] of fileHashes(cwd, baseline.keys())) {
    if (hash !== baseline.get(path) && !tracked.has(path)) return reject(`Fix content differs from the reviewed Git diff: ${path}`);
  }
  const additions = addedPaths(cwd).filter((path) => path !== 'node_modules' && !path.startsWith('node_modules/'));
  try {
    if (!sameTrigger(trigger, triggerFiles(cwd, id))) return reject('Fix changed repro/');
  } catch {
    return reject('Fix changed repro/');
  }
  if ([...tracked.keys(), ...staged, ...additions.filter((path) => !trigger.has(path))].some(reproPath)) return reject('Fix changed repro/');
  if (staged.length) return reject('Fix staged changes; leave them in the working tree for review');
  const paths = [...new Set([...tracked.keys(), ...additions.filter((path) => !trigger.has(path))])];
  if (!paths.length) return reject('Fix did not change any files');
  if (paths.length > 3) return reject(`Fix changes ${paths.length} files; limit is 3`);
  let lines = 0;
  let appChanged = false;
  for (const path of paths) {
    if (protectedPath(path)) return reject(`Fix touches CI, SonarQube or package config: ${path}`);
    const file = join(cwd, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return reject(`Fix changes a non-regular file: ${path}`);
    if (stat && stat.size > 1_000_000) return reject(`Fix changes an oversized file: ${path}`);
    const after = stat ? readFileSync(file, 'utf8') : '';
    if (after.includes('\0')) return reject(`Fix changes a binary file: ${path}`);
    lines += tracked.get(path) ?? (after ? after.replace(/\n$/, '').split('\n').length : 0);
    if (!Number.isFinite(lines) || lines > 80) return reject('Fix changes more than 80 lines or includes a binary diff');
    if (!codePath(path) && path !== testFile) continue;
    const before = tracked.has(path) ? git(cwd, 'show', `${commit}:${path}`) : '';
    if (!stat && path === testFile) return reject(`Fix deletes the selected test: ${path}`);
    const reason = diffPolicy(path, before, after, cwd);
    if (reason) return reject(`Fix ${reason}: ${path}`);
    const configFile = (!path.includes('/') && /^config\.[^.]+$/.test(path)) || path.startsWith('.github/')
      || /(?:^|\/)[^/]+\.config\.[^.]+$/.test(path);
    if (path !== testFile && !testPath(path) && !configFile && before !== after) appChanged = true;
  }
  if (bugIsIn === 'app' && !appChanged) return reject('Diagnosis is in the app; fix must change application code, not only tests or config');
  return { verdict: 'accepted', files: paths.length, lines, paths };
}
