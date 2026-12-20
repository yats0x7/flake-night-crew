import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJson } from './files.ts';
import { localTimestamp } from './log.ts';

export function acquireNightLock(root: string): () => void {
  mkdirSync(root, { recursive: true });
  const own = `night-${process.pid}.lock`;
  const lock = join(root, own);
  // Publish our claim before checking the others, so two starters cannot both proceed.
  writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  const release = () => rmSync(lock, { force: true });
  try {
    for (const name of readdirSync(root)) {
      const match = /^night-(\d+)\.lock$/.exec(name);
      if (!match || name === own) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid < 1) continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          rmSync(join(root, name), { force: true });
          continue;
        }
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      }
      throw new Error(`Night already running (pid ${pid})`);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

type NightState = { target: string; startedAt: number; endAt: number; batch: number; finished: boolean };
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
