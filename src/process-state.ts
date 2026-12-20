import { execFileSync } from 'node:child_process';
import { childEnv } from './git.ts';

export type ProcessIdentity = { pid: number; started: string };

export function processStart(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fff_ffff) return;
  try { process.kill(pid, 0); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code !== 'EPERM') throw error;
  }
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { env: childEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() || undefined;
  } catch (error) {
    // ps returns 1, without stderr, when the PID is absent.
    const failure = error as { status?: number; stderr?: string };
    if (failure.status !== 1 || failure.stderr?.trim()) throw error;
  }
}

export function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try { process.kill(-pid, 'SIGKILL'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
