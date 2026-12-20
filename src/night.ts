import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readJson } from './files.ts';
import { createNightLog, startHeartbeat } from './log.ts';
import { acquireNightLock, openNight, saveNight } from './night-state.ts';
import { currentCommit, roundCheckpoint, scoutRound } from './scout/round.ts';
import { cleanSuite } from './scout/run-suite.ts';
import type { SuiteCommand } from './scout/run-suite.ts';
import { cleanTirion } from './tirion.ts';

export function parseNightArgs(args: string[]) {
  const { values } = parseArgs({ args, options: { target: { type: 'string' }, hours: { type: 'string' } } });
  const hours = Number(values.hours ?? 7);
  if (!values.target || !Number.isFinite(hours * 3_600_000) || hours <= 0) {
    throw new Error('Usage: npm run night -- --target <target name> [--hours <positive number>]');
  }
  if (!/^[a-z0-9-]+$/.test(values.target)) {
    throw new Error('Invalid target name: use only lowercase letters, digits, and hyphens');
  }
  return { target: values.target, hours };
}

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
function configuredTarget(name: string): string {
  const targets = readJson<{ targets?: Record<string, unknown> }>(join(projectRoot, 'night.config.json'))?.targets;
  if (!targets || !Object.hasOwn(targets, name)) {
    throw new Error(`Unknown target "${name}"; add it to night.config.json`);
  }
  const path = targets[name];
  if (typeof path !== 'string' || !path || isAbsolute(path)) {
    throw new Error(`Target "${name}" in night.config.json must have a relative repository path`);
  }
  return resolve(projectRoot, path);
}

type NightOptions = {
  target: string;
  hours: number;
  root?: string;
  command?: SuiteCommand;
  now?: () => number;
};

export async function runNight({ target, hours, root = resolve('runs'), command, now = Date.now }: NightOptions) {
  const repo = realpathSync(target);
  currentCommit(repo);
  const release = acquireNightLock(root);
  let stop = false;
  const requestStop = () => { stop = true; };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  try {
    const { dir, state, resumed } = openNight(root, repo, hours, now());
    cleanSuite(dir);
    cleanTirion(dir);
    const log = createNightLog(dir, () => new Date(now()));
    if (resumed) {
      const saved = roundCheckpoint(dir, state.batch);
      const step = saved?.nextNodeIds[0] ?? (saved ? 'run_batch' : 'input');
      log('night', `resumed from step ${step}`);
    } else {
      log('night', `started scouting ${repo}`);
    }
    const stopHeartbeat = startHeartbeat(log);
    const stopping = () => stop || now() >= state.endAt;
    try {
      let recovering = resumed;
      while (!stop && (recovering || !stopping())) {
        recovering = false;
        if (await scoutRound({ dir, target: repo, batch: state.batch, command, log, stopping })) {
          state.batch++;
          saveNight(dir, state);
        }
      }
      state.finished = now() >= state.endAt;
      saveNight(dir, state);
      log('night', state.finished ? 'finished scouting' : 'stopped cleanly; can resume');
      return dir;
    } finally {
      stopHeartbeat();
    }
  } finally {
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    release();
  }
}

let isEntryPoint = false;
if (process.argv[1]) {
  try {
    isEntryPoint = fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    // The module can be imported or invoked with a path that no longer exists.
  }
}

if (isEntryPoint) {
  try {
    const { target, hours } = parseNightArgs(process.argv.slice(2));
    await runNight({ target: configuredTarget(target), hours });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
