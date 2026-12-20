import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isName } from './worktree.ts';
import { validateTrigger } from './trigger-policy.ts';

// Capture the exact accepted files, including their modes. Never follow a
// worker-created symlink when validating, copying, or running a trigger.
export function triggerFiles(worktree: string, id: string): Map<string, string> {
  if (!isName(id)) throw new Error('Invalid trigger id');
  const repro = join(worktree, 'repro');
  const root = join(repro, id);
  if (!lstatSync(repro, { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Missing regular trigger directory');
  const files = new Map<string, string>();
  function walk(path: string, prefix: string) {
    for (const name of readdirSync(path).sort((a, b) => a.localeCompare(b))) {
      const absolute = join(path, name);
      const relative = `${prefix}${name}`;
      const stat = lstatSync(absolute);
      if (stat.isDirectory()) walk(absolute, `${relative}/`);
      else if (stat.isFile() && stat.nlink === 1) files.set(`repro/${id}/${relative}`, `${stat.mode}:${readFileSync(absolute, 'base64')}`);
      else throw new Error('Trigger must contain only regular files');
    }
  }
  walk(root, '');
  if (!files.has(`repro/${id}/vitest.config.ts`)) throw new Error('Missing trigger vitest.config.ts');
  validateTrigger(worktree, id, files);
  return files;
}

export function sameTrigger(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([path, content]) => b.get(path) === content);
}
