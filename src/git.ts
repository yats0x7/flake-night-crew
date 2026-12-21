import { execFileSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';

export const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';

export function resolveSystemTool(name: 'git' | 'gh'): string {
  for (const dir of ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']) {
    const path = `${dir}/${name}`;
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Try the next fixed location.
    }
  }
  throw new Error(`Cannot find executable ${name} in /usr/bin, /opt/homebrew/bin, or /usr/local/bin`);
}

const gitPath = resolveSystemTool('git');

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

// Publication may invoke credentials helpers or receive sensitive remote output.
export function publicationGit(cwd: string, args: string[]): string {
  try {
    return execFileSync(gitPath, args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
      env: { HOME: process.env.HOME, PATH: systemPath, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch {
    throw new Error(`Git ${args[0] === '--literal-pathspecs' ? args[1] : args[0]} failed during PR publication`);
  }
}
