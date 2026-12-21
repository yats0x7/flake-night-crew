import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJson } from './files.ts';
import { localTimestamp } from './log.ts';
import { processStart } from './process-state.ts';
import type { ProcessIdentity } from './process-state.ts';

export function acquireNightLock(root: string): () => void {
  mkdirSync(root, { recursive: true });
  const own = `night-${process.pid}.lock`;
  const lock = join(root, own);
  const started = processStart(process.pid);
  if (!started) throw new Error('Cannot identify the night process');
  const live = (path: string, pid: number) => {
    try {
      const claim = readJson<ProcessIdentity>(path);
      return claim?.pid === pid && Boolean(claim.started) && claim.started === processStart(pid);
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  };
  // Publish a complete claim atomically before checking other contenders.
  const pending = join(root, `.night-${randomUUID()}.pending`);
  writeFileSync(pending, JSON.stringify({ pid: process.pid, started }), { flag: 'wx' });
  const checkClaim = (path: string, pid: number) => {
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (!before) return;
    if (live(path, pid)) throw new Error(`Night already running (pid ${pid})`);
    const after = lstatSync(path, { throwIfNoEntry: false });
    if (after?.ino === before.ino && after.dev === before.dev) rmSync(path, { force: true });
  };
  try {
    try { linkSync(pending, lock); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      checkClaim(lock, process.pid);
      linkSync(pending, lock);
    }
  } finally {
    rmSync(pending, { force: true });
  }
  const release = () => rmSync(lock, { force: true });
  try {
    for (const name of readdirSync(root)) {
      const match = /^night-(\d+)\.lock$/.exec(name);
      if (!match || name === own) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid < 1) continue;
      checkClaim(join(root, name), pid);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

type NightState = { target: string; startedAt: number; endAt: number; endedAt?: number; batch: number; finished: boolean; pendingWork?: number; workBlocked?: boolean };
const statePath = (dir: string) => join(dir, 'night.json');

export function saveNight(dir: string, state: NightState) {
  writeJson(statePath(dir), state);
}

export function openNight(root: string, target: string, hours: number, start: number) {
  const nights = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => {
      const dir = join(root, name);
      const state = readJson<NightState>(statePath(dir));
      return state && !state.finished ? [{ dir, state }] : [];
    }).sort((a, b) => b.state.startedAt - a.state.startedAt);
  const latest = nights[0];
  if (latest) {
    if (latest.state.target !== target) throw new Error(`Unfinished night targets ${latest.state.target}, not ${target}`);
    return { ...latest, resumed: true };
  }
  const stamp = localTimestamp(new Date(start)).replaceAll(':', '-');
  const id = `${stamp}-${String(start % 1000).padStart(3, '0')}`;
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  const state: NightState = { target, startedAt: start, endAt: start + hours * 3_600_000, batch: 1, finished: false };
  saveNight(dir, state);
  return { dir, state, resumed: false };
}
