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

export function childEnv(): NodeJS.ProcessEnv {
  const { HOME, TMPDIR, USER } = process.env;
  return { HOME, TMPDIR, USER, PATH: systemPath };
}

export function gitInput(cwd: string, input: string | Buffer | undefined, ...args: string[]): string {
  return execFileSync(gitPath, args, { cwd, input, encoding: 'utf8', env: childEnv(), maxBuffer: 64 * 1024 * 1024 });
}

export function git(cwd: string, ...args: string[]): string {
  return gitInput(cwd, undefined, ...args);
}
