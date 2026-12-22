import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './files.ts';
import { childEnv, git } from './git.ts';
import { killProcessGroup, processStart } from './process-state.ts';
import type { ProcessIdentity } from './process-state.ts';
import { createNightLog } from './log.ts';
import type { NightLog } from './log.ts';
import type { SuiteCommand } from './scout/run-suite.ts';

const MICROS = 1_000_000;
const defaultConfig = fileURLToPath(new URL('../night.config.json', import.meta.url));
export type WorkerConfig = { tirionModel: string; nightSpendCapUsd: number; tirionCallEstimateUsd: number };

export function workerConfig(config: { tirionModel?: unknown; nightSpendCapUsd?: unknown; tirionCallEstimateUsd?: unknown }): WorkerConfig {
  const { tirionModel = 'gpt-6.2-sol', nightSpendCapUsd = 3, tirionCallEstimateUsd = 0.5 } = config;
  if (typeof tirionModel !== 'string' || !tirionModel.trim()) throw new Error('Invalid tirionModel');
  if (typeof nightSpendCapUsd !== 'number' || nightSpendCapUsd < 0 || !Number.isSafeInteger(Math.round(nightSpendCapUsd * MICROS))) {
    throw new Error('Invalid nightSpendCapUsd');
  }
  if (typeof tirionCallEstimateUsd !== 'number' || tirionCallEstimateUsd <= 0 ||
    !Number.isSafeInteger(Math.round(tirionCallEstimateUsd * MICROS)) || Math.round(tirionCallEstimateUsd * MICROS) === 0) {
    throw new Error('Invalid tirionCallEstimateUsd');
  }
  return { tirionModel, nightSpendCapUsd, tirionCallEstimateUsd };
}

let binary: string | undefined;
function tirionBinary(): string {
  if (binary) return binary;
  const home = process.env.HOME;
  const locations = ['/opt/homebrew/bin/tirion', '/usr/local/bin/tirion'];
  if (home && isAbsolute(home)) locations.unshift(join(home, '.local/bin/tirion'));
  for (const path of locations) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return binary = path;
    } catch {
      // Try the next fixed location, never search the ambient PATH.
    }
  }
  throw new Error('Tirion not found in $HOME/.local/bin, /opt/homebrew/bin, or /usr/local/bin');
}

type Cost = { estimated_usd_micros?: unknown };
type ResultJson = Cost & {
  exit_classification?: unknown; final_text?: unknown;
  usage?: { session?: Cost & { cost?: Cost }; turn?: Cost & { cost?: Cost } };
};
type ProcessResult = { code: number | null; signal: NodeJS.Signals | null };
export type TirionResult = ProcessResult & {
  verdict: 'done' | 'failed' | 'stop'; reason: string;
  exit_classification: string | null; final_text: string | null; estimated_usd_micros: number | null;
};
type Spend = { estimated_usd_micros: number; consecutiveFailures: number };
type WorkerOptions = {
  cwd: string; task: string; id: string; dir: string; config?: WorkerConfig;
  command?: SuiteCommand; log?: NightLog; resetForRetry?: () => void;
  model?: string;
};

const workerTimeoutSeconds = 1200;
const childRecord = (dir: string) => join(dir, '.tirion-child.json');

export function cleanTirion(dir: string): void {
  const path = childRecord(dir);
  const child = readJson<ProcessIdentity>(path);
  if (child?.started && processStart(child.pid) === child.started) killProcessGroup(child.pid);
  rmSync(path, { force: true });
}

export async function launchWorker(command: SuiteCommand, args: string[], cwd: string, task: string, dir: string,
  watchdogMs = (workerTimeoutSeconds + 60) * 1000): Promise<ProcessResult> {
  const child = spawn(command.file, [...command.args, ...args], { cwd, env: childEnv(), detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = new Promise<ProcessResult>((done) => {
    child.once('error', () => done({ code: null, signal: null }));
    child.once('close', (code, signal) => done({ code, signal }));
  });
  let killed = false;
  const kill = () => {
    if (!killed) { killProcessGroup(child.pid); killed = true; }
  };
  const timer = setTimeout(kill, watchdogMs);
  // The worker can close stdin before reading when it fails to start a session.
  child.stdin.on('error', () => {});
  try {
    const pid = child.pid;
    const started = pid && processStart(pid);
    if (started) writeJson(childRecord(dir), { pid, started });
    child.stdin.end(task);
    return await closed;
  } finally {
    clearTimeout(timer);
    kill();
    rmSync(childRecord(dir), { force: true });
  }
}

function resultAt(path: string): ResultJson | undefined {
  try {
    const value = readJson<ResultJson>(path);
    if (value && typeof value.exit_classification === 'string') return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function resultCost(result?: ResultJson): number | null {
  const { session, turn } = result?.usage ?? {};
  const cost = session?.cost?.estimated_usd_micros ?? session?.estimated_usd_micros ?? result?.estimated_usd_micros
    ?? turn?.cost?.estimated_usd_micros ?? turn?.estimated_usd_micros;
  return typeof cost === 'number' && Number.isSafeInteger(cost) && cost >= 0 ? cost : null;
}

function readSpend(dir: string): Spend {
  const spend = readJson<Spend>(resolve(dir, 'spend.json')) ?? { estimated_usd_micros: 0, consecutiveFailures: 0 };
  if (!Number.isSafeInteger(spend.estimated_usd_micros) || spend.estimated_usd_micros < 0
    || !Number.isSafeInteger(spend.consecutiveFailures) || spend.consecutiveFailures < 0) throw new Error('Invalid Tirion spend ledger');
  return spend;
}

function stopReason(spend: Spend, cap: number): string | undefined {
  if (spend.estimated_usd_micros >= cap) return `Night spend cap reached (${spend.estimated_usd_micros}/${cap} USD micros)`;
  if (spend.consecutiveFailures >= 3) return 'Three consecutive failed Tirion calls; stopping night work';
}

export function nightWorkStopReason(dir: string, config: WorkerConfig) {
  return stopReason(readSpend(dir), Math.round(config.nightSpendCapUsd * MICROS));
}

export async function runTirion({ cwd, task, id, dir, config, command, log = createNightLog(dir), resetForRetry, model }: WorkerOptions): Promise<TirionResult> {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error('Invalid Tirion result id');
  const settings = config ?? workerConfig(readJson(defaultConfig) ?? {});
  const cap = Math.round(settings.nightSpendCapUsd * MICROS);
  const estimate = Math.round(settings.tirionCallEstimateUsd * MICROS);
  const out = resolve(dir, 'tirion');
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const ledger = resolve(dir, 'spend.json');
  let spend = readSpend(dir);
  let last: TirionResult = { verdict: 'stop', reason: '', code: null, signal: null, exit_classification: null,
    final_text: null, estimated_usd_micros: null };
  const stop = (reason: string): TirionResult => {
    log('tirion', `${id}: ${reason}`);
    return { ...last, verdict: 'stop', reason };
  };
  for (const retry of [false, true]) {
    const blocked = stopReason(spend, cap);
    if (blocked) return stop(blocked);
    const executable = command ?? { file: tirionBinary(), args: [] };
    if (!isAbsolute(executable.file)) throw new Error('Tirion command must use an absolute path');
    const path = join(out, `${id}${retry ? '-retry' : ''}.json`);
    rmSync(path, { force: true });
    log('tirion', `${id}: ${retry ? 'retrying' : 'starting'} worker`);
    // Reserve the estimate before launching so an interrupted night still accounts for the call.
    writeJson(ledger, { estimated_usd_micros: spend.estimated_usd_micros + estimate, consecutiveFailures: spend.consecutiveFailures + 1 });
    const modelArgs = model
      ? ['--mode', 'build', '--build-base-model', model]
      : ['--build-base-model', settings.tirionModel];
    const { code, signal } = await launchWorker(executable, ['--prompt', 'Do the task described in the input.',
      // -o writes only the final message in the installed CLI.
      '--format', 'result-json', '--timeout', String(workerTimeoutSeconds), '--prompt-permission-mode', 'fail-on-ask', '--result-file', path,
      ...modelArgs], cwd, task, dir);
    const result = resultAt(path);
    const classification = result?.exit_classification as string | undefined;
    const cost = (result && resultCost(result)) ?? estimate;
    const done = !signal && code === 0 && classification === 'success';
    const unexpected = code !== null && ![0, 1, 75, 130, 143].includes(code);
    // Only log structured diagnostics, never the model answer, stdin, or stderr.
    const label = classification && /^[a-z][a-z_]{0,39}$/.test(classification) ? classification : 'unknown';
    const reason = `exit=${code ?? 'none'}, signal=${signal ?? 'none'}, classification=${label}${result ? '' : ', missing or invalid JSON'}`;
    last = { code, signal, exit_classification: classification ?? null,
      final_text: typeof result?.final_text === 'string' ? result.final_text : null, estimated_usd_micros: cost,
      verdict: done ? 'done' : unexpected ? 'stop' : 'failed', reason };
    spend = { estimated_usd_micros: spend.estimated_usd_micros + (cost ?? 0), consecutiveFailures: done ? 0 : spend.consecutiveFailures + 1 };
    writeJson(ledger, spend);
    log('tirion', `${id}: ${reason}; night spend ${spend.estimated_usd_micros} USD micros`);
    if (unexpected) return stop(`Unexpected Tirion exit: ${reason}`);
    if (spend.consecutiveFailures >= 3) return stop('Three consecutive failed Tirion calls; stopping night work');
    if (code !== 75 || signal || retry) return last;
    const status = git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    log('tirion', `${id}: connection lost; worktree is ${status ? 'dirty' : 'clean'}`);
    if (resetForRetry) resetForRetry();
    else if (status) return { ...last, reason: `${reason}; worktree changed, cannot retry without a reset` };
  }
  return last;
}
