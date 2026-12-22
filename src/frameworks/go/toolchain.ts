import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from '../../git.ts';

const candidates = ['/opt/homebrew/bin/go', '/usr/local/go/bin/go', '/usr/local/bin/go'];

export function goBinary(): string {
  return candidates.find((path) => existsSync(path)) ?? candidates[0];
}

export const goAvailable = () => candidates.some((path) => existsSync(path));

// GOENV=off ignores the user's go env file, so a stray GOFLAGS there can't change runs.
// The build cache stays under HOME, outside every worktree.
export const goEnv: Record<string, string> = { GOENV: 'off', GOFLAGS: '', GOTOOLCHAIN: 'local', CGO_ENABLED: '0' };

const checkerDir = fileURLToPath(new URL('./checker/', import.meta.url));
let checker: string | undefined;

function checkerBinary(): string {
  if (checker && existsSync(checker)) return checker;
  const dir = mkdtempSync(join(tmpdir(), 'flake-go-checker-'));
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'flakecheck');
  execFileSync(goBinary(), ['build', '-o', out, '.'], { cwd: checkerDir, env: { ...childEnv(), ...goEnv }, stdio: ['ignore', 'ignore', 'pipe'] });
  checker = out;
  return out;
}

export type CheckerAnswer = { package?: string; path?: string; reason?: string };

export function runChecker(request: object): CheckerAnswer {
  const output = execFileSync(checkerBinary(), [], {
    input: JSON.stringify(request), encoding: 'utf8', env: childEnv(), maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(output) as CheckerAnswer;
}
