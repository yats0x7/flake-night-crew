import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { detectiveModel } from './agents/detective.ts';
import { reportNight } from './agents/reporter.ts';
import { readJson } from './files.ts';
import { cleanTrial } from './proof/trials.ts';
import { configuredWorkRoot } from './proof/worktree.ts';
import { activeFlake, claimFlake, finishFlake, readQueue } from './queue.ts';
import { workCheckpoint, workFlake } from './work-flake.ts';
import type { workTools } from './work-flake.ts';
import { createNightLog, startHeartbeat } from './log.ts';
import { acquireNightLock, openNight, saveNight } from './night-state.ts';
import { currentCommit, roundCheckpoint, scoutRound } from './scout/round.ts';
import { cleanSuite } from './scout/run-suite.ts';
import type { SuiteCommand } from './scout/run-suite.ts';
import { cleanTirion, nightWorkStopReason, workerConfig } from './tirion.ts';
import type { WorkerConfig } from './tirion.ts';

export function parseNightArgs(args: string[]) {
  const { values } = parseArgs({ args, options: { target: { type: 'string' }, hours: { type: 'string' }, 'no-publish': { type: 'boolean' } } });
  const hours = Number(values.hours ?? 7);
  if (!values.target || !Number.isFinite(hours * 3_600_000) || hours <= 0) {
    throw new Error('Usage: npm run night -- --target <target name> [--hours <positive number>]');
  }
  if (!/^[a-z0-9-]+$/.test(values.target)) {
    throw new Error('Invalid target name: use only lowercase letters, digits, and hyphens');
  }
  return { target: values.target, hours, ...(values['no-publish'] ? { noPublish: true } : {}) };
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
  settings?: Partial<WorkerConfig> & { workRoot?: unknown; detectiveModel?: unknown; reporterModel?: unknown; publish?: unknown };
  noPublish?: boolean;
  tools?: typeof workTools;
  scout?: typeof scoutRound;
};

export async function runNight({ target, hours, root = resolve('runs'), command, now = Date.now, tools, scout = scoutRound, noPublish = false,
  settings = readJson<NightOptions['settings']>(join(projectRoot, 'night.config.json')) ?? {} }: NightOptions) {
  const repo = realpathSync(target);
  currentCommit(repo);
  const config = workerConfig(settings);
  const publish = !noPublish && settings.publish !== false;
  const model = detectiveModel(settings.detectiveModel);
  const workRoot = configuredWorkRoot(realpathSync(projectRoot), repo, settings.workRoot);
  const release = acquireNightLock(root);
  const drain = new AbortController();
  const requestStop = () => drain.abort();
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  try {
    const { dir, state, resumed } = openNight(root, repo, hours, now());
    cleanSuite(dir);
    cleanTirion(dir);
    cleanTrial(dir);
    const log = createNightLog(dir, () => new Date(now()));
    if (resumed) {
      const active = activeFlake(readQueue(dir));
      const saved = active ? workCheckpoint(dir, active.runId) : roundCheckpoint(dir, state.batch);
      const step = saved?.nextNodeIds[0] ?? (active ? (saved ? 'finish' : 'diagnose') : saved ? 'run_batch' : 'input');
      log('night', `resumed from step ${step}`);
    } else {
      log('night', `started scouting ${repo}`);
    }
    const stopHeartbeat = startHeartbeat(log);
    const stopping = () => drain.signal.aborted || now() >= state.endAt;
    const blocked = () => {
      if (state.workBlocked) return true;
      const reason = nightWorkStopReason(dir, config);
      if (!reason) return false;
      state.workBlocked = true;
      saveNight(dir, state);
      log('night', `${reason}; continuing Scout only`);
      return true;
    };
    try {
      let recovering = resumed;
      while (!drain.signal.aborted && (recovering || !stopping())) {
        recovering = false;
        if (state.pendingWork === undefined) {
          if (!await scout({ dir, target: repo, batch: state.batch, command, log, stopping })) continue;
          state.pendingWork = state.batch++;
          saveNight(dir, state);
        }
        if (drain.signal.aborted) break;
        const queue = readQueue(dir);
        const flake = activeFlake(queue) ?? (!blocked() && !stopping() ? claimFlake(dir, queue, state.pendingWork) : undefined);
        if (flake) {
          const outcome = await workFlake({ flake, dir, target: repo, workRoot, model, config, log, command, tools, drain: drain.signal, publish });
          if (!outcome) break;
          finishFlake(dir, flake, outcome);
          log('work', `${flake.testId}: ${outcome.verdict}${outcome.reason ? `: ${outcome.reason}` : ''}`);
          blocked();
        }
        delete state.pendingWork;
        saveNight(dir, state);
      }
      state.finished = now() >= state.endAt && !activeFlake(readQueue(dir));
      state.endedAt = now();
      saveNight(dir, state);
      log('night', state.finished ? 'finished scouting' : 'stopped cleanly; can resume');
      await reportNight({ dir, model: settings.reporterModel, config, command, log, now, projectRoot });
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
    const { target, hours, noPublish } = parseNightArgs(process.argv.slice(2));
    await runNight({ target: configuredTarget(target), hours, noPublish });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
