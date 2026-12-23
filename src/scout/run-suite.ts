import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorFingerprint } from '../classify.ts';
import { readJson, writeJson } from '../files.ts';
import { childEnv } from '../git.ts';
import { frameworkFor } from '../frameworks/index.ts';
import type { SuiteEvidence } from './reporter.ts';

export type SuiteTest = {
  id: string;
  status: 'passed' | 'failed' | 'skipped' | 'todo' | 'pending';
  error?: ErrorFingerprint;
};
export type Run = { runId: string; seed: number; commit: string; valid: boolean; tests: SuiteTest[] };
type Slot = Pick<Run, 'runId' | 'seed' | 'commit'>;
export type SuiteCommand = { file: string; args: readonly string[] };
export type RunSuiteOptions = {
  target: string;
  dir: string;
  command?: SuiteCommand;
  timeoutMs?: number;
};

type JsonReport = {
  numTotalTests: number;
  testResults: { name: string; status: string; assertionResults: { status: SuiteTest['status'] }[] }[];
};

export const reporter = fileURLToPath(new URL('./reporter.ts', import.meta.url));
const scratchDir = (dir: string) => resolve(dir, '.scout-suite');

function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export function cleanSuite(dir: string): void {
  const scratch = scratchDir(dir);
  const child = readJson<{ pid: number }>(join(scratch, 'child.json'));
  if (child && Number.isSafeInteger(child.pid) && child.pid > 1) killGroup(child.pid);
  rmSync(scratch, { recursive: true, force: true });
}

export function readTests(target: string, output: string, evidenceFile: string, code: number): SuiteTest[] | undefined {
  try {
    const report = readJson<JsonReport>(output);
    const evidence = readJson<SuiteEvidence>(evidenceFile);
    if (!report?.numTotalTests || !evidence || evidence.invalid !== false
      || report.testResults.length !== evidence.modules.length) return;
    const tests: SuiteTest[] = [];
    const occurrences = new Map<string, number>();
    for (const [i, module] of report.testResults.entries()) {
      const recorded = evidence.modules[i];
      if (recorded.name !== module.name || recorded.tests.length !== module.assertionResults.length) return;
      const start = tests.length;
      for (const [j, { status }] of module.assertionResults.entries()) {
        const { title, error } = recorded.tests[j];
        if (typeof title !== 'string' || !['passed', 'failed', 'skipped', 'todo', 'pending'].includes(status)) return;
        if (status === 'failed' && (!error || typeof error.name !== 'string'
          || typeof error.message !== 'string' || typeof error.assertion !== 'string')) return;
        const base = `${recorded.project ? `[${recorded.project}] ` : ''}${relative(target, module.name)} > ${title}`;
        const occurrence = (occurrences.get(base) ?? 0) + 1;
        occurrences.set(base, occurrence);
        tests.push({ id: occurrence === 1 ? base : `${base} (#${occurrence})`, status, error });
      }
      if (module.status === 'failed' && !tests.slice(start).some((test) => test.status === 'failed')) return;
    }
    const failed = tests.some((test) => test.status === 'failed');
    if (tests.length !== report.numTotalTests || code !== (failed ? 1 : 0)
      || (!failed && !tests.some((test) => test.status === 'passed'))) return;
    return tests;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
}

export async function runSuite(slot: Slot, options: RunSuiteOptions): Promise<Run> {
  const target = realpathSync(options.target);
  const scratch = scratchDir(options.dir);
  const output = join(scratch, 'vitest.json');
  const evidence = join(scratch, 'evidence.json');
  const command = options.command ?? { file: process.execPath, args: [join(target, 'node_modules/vitest/vitest.mjs')] };
  const adapter = options.command ? undefined : frameworkFor(target);
  const invalid = { ...slot, valid: false, tests: [] };
  mkdirSync(scratch, { recursive: true });
  try {
    const invocation = adapter?.suite(target, slot.seed, scratch);
    const child = spawn(invocation?.file ?? command.file, invocation?.args ?? [...command.args, 'run', '--sequence.shuffle', `--sequence.seed=${slot.seed}`,
      '--reporter=json', `--outputFile=${output}`, `--reporter=${reporter}`], {
      cwd: target,
      env: { ...childEnv(), ...invocation?.env, SCOUT_EVIDENCE: evidence },
      detached: true,
      stdio: 'ignore',
    });
    let launchError = false;
    child.on('error', () => { launchError = true; });
    const closed = new Promise<number | null>((done) => child.once('close', done));
    let timedOut = false;
    try {
      if (child.pid) writeJson(join(scratch, 'child.json'), { pid: child.pid });
      let lastTick = Date.now();
      let sleepDetected = false;
      const checkSleep = () => {
        const now = Date.now();
        if (now - lastTick > 5_000) sleepDetected = true;
        lastTick = now;
      };
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killGroup(child.pid);
      }, options.timeoutMs ?? 120_000);
      const sleepTimer = setInterval(checkSleep, 1_000);
      try {
        const code = await closed;
        checkSleep();
        if (launchError || timedOut || sleepDetected || (code !== 0 && code !== 1)) return invalid;
        const tests = adapter ? adapter.read(target, scratch, code) : readTests(target, output, evidence, code);
        return tests ? { ...slot, valid: true, tests } : invalid;
      } finally {
        clearTimeout(timer);
        clearInterval(sleepTimer);
      }
    } finally {
      if (child.pid && !timedOut) killGroup(child.pid);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
