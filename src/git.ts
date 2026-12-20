import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';

export const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';

function resolveGit(): string {
  for (const path of ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Try the next fixed location.
    }
  }
  throw new Error('Cannot find executable Git in /usr/bin, /opt/homebrew/bin, or /usr/local/bin');
}

const gitPath = resolveGit();

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitPath, args, { cwd, encoding: 'utf8', env: { ...process.env, PATH: systemPath } });
}
