import { lstatSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git, gitInput } from '../git.ts';

export const records = (text: string) => text.split('\0').filter(Boolean);
export const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export function trackedFiles(cwd: string, commit: string) {
  const flagged = new Set<string>();
  const paths = new Map<string, string>();
  for (const entry of records(git(cwd, 'ls-tree', '-rz', commit))) {
    const tab = entry.indexOf('\t');
    const [mode, , hash] = entry.slice(0, tab).split(' ');
    paths.set(entry.slice(tab + 1), `${mode}:${hash}`);
  }
  for (const entry of records(git(cwd, 'ls-files', '-v', '-z'))) {
    if (/^[Sa-z] /.test(entry)) flagged.add(entry.slice(2));
    if (!paths.has(entry.slice(2))) paths.set(entry.slice(2), 'missing');
  }
  return { flagged, paths };
}

export function fileHashes(cwd: string, paths: Iterable<string>) {
  const hashes = new Map<string, string>();
  const batch: string[] = [];
  for (const path of paths) {
    const file = join(cwd, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) hashes.set(path, 'missing');
    else if (realpathSync(resolve(file, '..')) !== resolve(file, '..')) hashes.set(path, 'redirected');
    else if (stat.isSymbolicLink()) hashes.set(path, `120000:${gitInput(cwd, readlinkSync(file, { encoding: 'buffer' }), 'hash-object', '--stdin').trim()}`);
    else if (!stat.isFile() || stat.nlink !== 1) hashes.set(path, 'non-regular');
    else {
      const mode = stat.mode & 0o100 ? '100755' : '100644';
      hashes.set(path, mode);
      if (/[\n\r"]/.test(path)) hashes.set(path, `${mode}:${git(cwd, 'hash-object', '--no-filters', '--', path).trim()}`);
      else batch.push(path);
    }
  }
  if (batch.length) {
    const output = gitInput(cwd, batch.join('\n') + '\n', 'hash-object', '--no-filters', '--stdin-paths').trim().split('\n');
    if (output.length !== batch.length) throw new Error('Could not hash every tracked file');
    batch.forEach((path, i) => hashes.set(path, `${hashes.get(path)}:${output[i]}`));
  }
  return hashes;
}

export function additions(cwd: string) {
  return records(git(cwd, 'status', '--porcelain=v1', '-z', '--ignored', '--no-renames', '--untracked-files=all'))
    .filter((entry) => entry.startsWith('?? ') || entry.startsWith('!! ')).map((entry) => entry.slice(3));
}

const vitestCaches = new Set(['.vite', '.vite-temp']);

export function dependencyManifest(root: string): string {
  if (!lstatSync(root).isDirectory()) throw new Error('Dependencies must be a local directory');
  for (const name of vitestCaches) rmSync(join(root, name), { recursive: true, force: true });
  const entries: unknown[] = [];
  function walk(path: string) {
    const stat = lstatSync(path, { bigint: true });
    const link = stat.isSymbolicLink() ? readlinkSync(path) : null;
    if (link !== null && (isAbsolute(link) || !inside(root, realpathSync(path)))) throw new Error('Dependency link leaves the copy');
    if (link === null && !stat.isDirectory() && !stat.isFile()) throw new Error('Unexpected dependency file type');
    const isRoot = path === root;
    entries.push([relative(root, path), isRoot ? 'directory' : String(stat.size), isRoot ? 'stable' : String(stat.mtimeNs),
      isRoot ? 'stable' : String(stat.ctimeNs), String(stat.mode), link, isRoot ? String(stat.dev) : null, isRoot ? String(stat.ino) : null]);
    if (stat.isDirectory()) for (const name of readdirSync(path).sort((a, b) => a.localeCompare(b))) {
      if (isRoot && vitestCaches.has(name)) continue;
      walk(join(path, name));
    }
  }
  walk(root);
  return JSON.stringify(entries);
}
