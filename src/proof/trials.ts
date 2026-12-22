import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ErrorFingerprint } from '../classify.ts';
import { readJson, readText, writeJson } from '../files.ts';
import { killProcessGroup, processStart } from '../process-state.ts';
import type { ProcessIdentity } from '../process-state.ts';
import { childEnv } from '../git.ts';
import { dependenciesIntact, trialSnapshot } from './worktree.ts';
import type { Worktree } from './worktree.ts';
import { frameworkFor } from '../frameworks/index.ts';
import { readTests, reporter } from '../scout/run-suite.ts';
import type { SuiteCommand } from '../scout/run-suite.ts';

export type TriggerMode = 'on' | 'off' | 'none';
export type Trial = { markers: string[] } & (
  | { outcome: 'pass' }
  | { outcome: 'fail'; fingerprint: ErrorFingerprint }
  | { outcome: 'invalid'; reason: string }
);
export type TrialRunner = (phase: string, count: number, mode: TriggerMode) => Promise<Trial[]>;
export type TestSelection = { id: string; file: string; project?: string };

export function selectTest(id: string): TestSelection {
  const match = /^(?:\[([^\]]+)\] )?([^\n]+?) > (.+)$/.exec(id);
  if (!match || match[2].startsWith('/') || match[2].split('/').includes('..')) {
    throw new Error(`Invalid Scout test id: ${id}`);
  }
  return { id, file: match[2], project: match[1] };
}

type Options = {
  worktree: string; dir: string; test: TestSelection; trigger: string;
  command?: SuiteCommand; timeoutMs?: number; tree?: Worktree; resumeDir?: string;
};

function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

const trialChild = (dir: string) => join(dir, '.trial-child.json');
export function cleanTrial(dir: string) {
  const path = trialChild(dir);
  const child = readJson<ProcessIdentity>(path);
  if (child?.started && processStart(child.pid) === child.started) killProcessGroup(child.pid);
  rmSync(path, { force: true });
}

async function runProcess(command: SuiteCommand, args: string[], cwd: string, dir: string,
  env: NodeJS.ProcessEnv, timeoutMs: number, resumeDir?: string) {
  const stdout = openSync(join(dir, 'stdout.log'), 'w');
  let stderr: number | undefined;
  let child;
  try {
    stderr = openSync(join(dir, 'stderr.log'), 'w');
    child = spawn(command.file, [...command.args, ...args], {
      cwd, env, detached: true, stdio: ['ignore', stdout, stderr],
    });
  } finally {
    closeSync(stdout);
    if (stderr !== undefined) closeSync(stderr);
  }
  let reason: string | undefined;
  child.on('error', (error) => { reason ??= error.message; });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reason = `timed out after ${timeoutMs} ms`;
    killGroup(child.pid);
  }, timeoutMs);
  try {
    const closed = new Promise<number | null>((done) => child.once('close', done));
    if (resumeDir && child.pid) {
      const started = processStart(child.pid);
      if (started) writeJson(trialChild(resumeDir), { pid: child.pid, started });
    }
    const code = await closed;
    return { code, reason };
  } finally {
    clearTimeout(timer);
    if (!timedOut) killGroup(child.pid);
    if (resumeDir) rmSync(trialChild(resumeDir), { force: true });
  }
}

async function runTrial(options: Options, dir: string, mode: TriggerMode): Promise<Trial> {
  const { worktree, test, trigger } = options;
  const markersPath = join(dir, 'markers.log');
  const reportPath = join(dir, 'vitest.json');
  const evidence = join(dir, 'evidence.json');
  const env: NodeJS.ProcessEnv = { ...childEnv(), SCOUT_EVIDENCE: evidence };
  const args = ['run', resolve(worktree, test.file), '--configLoader=runner', '--no-cache',
    '--reporter=json', `--outputFile=${reportPath}`, `--reporter=${reporter}`];
  if (test.project) args.push('--project', test.project);
  if (mode !== 'none') {
    Object.assign(env, { DETERMINISTIC: mode, SCHEDULE_LOG: markersPath });
    args.push('--config', `repro/${trigger}/vitest.config.ts`);
  }
  const adapter = options.command ? undefined : frameworkFor(worktree);
  const invocation = adapter?.trial(worktree, test, dir, mode === 'none' ? undefined : { id: trigger, mode, markers: markersPath });
  if (invocation) Object.assign(env, invocation.env);
  const command = invocation ? { file: invocation.file, args: [] }
    : options.command ?? { file: process.execPath, args: [join(worktree, 'node_modules/vitest/vitest.mjs')] };
  // exec output is streamed to per-trial files, not buffered in memory.
  const { code, reason } = await runProcess(command, invocation?.args ?? args, worktree, dir, env, options.timeoutMs ?? 60_000, options.resumeDir);
  const markers = (readText(markersPath) ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const invalid = (why: string): Trial => ({ outcome: 'invalid', reason: why, markers });
  if (reason || (code !== 0 && code !== 1)) return invalid(reason ?? `unexpected exit (${code})`);
  const tests = adapter ? adapter.read(worktree, dir, code!) : readTests(worktree, reportPath, evidence, code!);
  const result = tests?.find(({ id }) => id === test.id);
  if (!result || (result.status !== 'passed' && result.status !== 'failed')) {
    return invalid('target test missing or not completed in the Scout results');
  }
  if (result.status === 'passed') return { outcome: 'pass', markers };
  return { outcome: 'fail', fingerprint: result.error!, markers };
}

export function trialRunner(options: Options): TrialRunner {
  const { tree } = options;
  const snapshot = () => {
    try { return tree ? trialSnapshot(tree) : ''; } catch { return undefined; }
  };
  let baseline: string | undefined;
  let initialized = false;
  return async (phase, count, mode) => {
    mkdirSync(options.dir, { recursive: true });
    const phaseDir = options.resumeDir
      ? join(resolve(options.dir), `${phase}-${createHash('sha256').update(snapshot() ?? 'invalid').digest('hex')}`)
      : mkdtempSync(join(resolve(options.dir), `${phase}-`));
    mkdirSync(phaseDir, { recursive: true });
    const intact = !tree || dependenciesIntact(tree);
    const current = snapshot();
    if (!initialized) { baseline = current; initialized = true; }
    let reason = baseline === undefined || current !== baseline ? 'Could not verify worktree before trials' : undefined;
    if (!intact) reason = 'Trial phase changed node_modules';
    const trials: Trial[] = [];
    let next = 0;
    // With integrity checks enabled, only one trial may touch this checkout at a time.
    await Promise.all(Array.from({ length: Math.min(count, tree || options.resumeDir ? 1 : 4) }, async () => {
      while (next < count) {
        const index = next++;
        const dir = join(phaseDir, String(index + 1));
        const result = join(dir, 'result.json');
        if (!reason) {
          const saved = options.resumeDir && readJson<Trial>(result);
          if (saved) trials[index] = saved;
          else {
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir);
            trials[index] = await runTrial(options, dir, mode);
            if (tree && snapshot() !== baseline) reason = 'Trial changed worktree files or Git metadata';
            if (tree && !reason && !dependenciesIntact(tree)) reason = 'Trial phase changed node_modules';
            if (options.resumeDir && !reason) writeJson(result, trials[index]);
          }
        }
        if (reason) {
          mkdirSync(dir, { recursive: true });
          trials[index] = { outcome: 'invalid', reason, markers: [] };
        }
      }
    }));
    if (tree && !dependenciesIntact(tree)) {
      trials.fill({ outcome: 'invalid', reason: 'Trial phase changed node_modules', markers: [] });
    }
    if (!options.resumeDir) trials.forEach((trial, index) => writeJson(join(phaseDir, String(index + 1), 'result.json'), trial));
    return trials;
  };
}
