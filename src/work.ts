import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseDiagnosis } from './agents/diagnosis.ts';
import { fix } from './agents/fixer.ts';
import { flakeId, publishProvedFix } from './agents/gatekeeper-pr.ts';
import { reproduce } from './agents/reproducer.ts';
import type { WorkContext } from './agents/work-context.ts';
import { readJson } from './files.ts';
import { createNightLog, startHeartbeat } from './log.ts';
import { acquireNightLock } from './night-state.ts';
import { latestScoutEvidence } from './prove.ts';
import { selectTest } from './proof/trials.ts';
import { configuredWorkRoot, isName } from './proof/worktree.ts';
import type { SuiteCommand } from './scout/run-suite.ts';
import { cleanTirion, workerConfig } from './tirion.ts';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export function parseWorkArgs(args: string[]) {
  const { values: { target, test, diagnosis } } = parseArgs({ args, options: {
    target: { type: 'string' }, test: { type: 'string' }, diagnosis: { type: 'string' },
  } });
  if (!target || !test || !diagnosis) throw new Error('Usage: npm run work -- --target <name> --test <Scout test id> --diagnosis <name>');
  if (!isName(target) || !isName(diagnosis)) throw new Error('Invalid target or diagnosis name: use lowercase letters, digits, and hyphens');
  return { target, test, diagnosis };
}

export async function runWork(args: ReturnType<typeof parseWorkArgs>, root = projectRoot, command?: SuiteCommand) {
  if (!isName(args.target) || !isName(args.diagnosis)) throw new Error('Invalid target or diagnosis name');
  const test = selectTest(args.test);
  const settings = readJson<{ targets?: Record<string, unknown>; tirionModel?: unknown; nightSpendCapUsd?: unknown; tirionCallEstimateUsd?: unknown; workRoot?: unknown }>(join(root, 'night.config.json')) ?? {};
  const targets = settings.targets;
  const path = targets && Object.hasOwn(targets, args.target) ? targets[args.target] : undefined;
  if (typeof path !== 'string' || !path || isAbsolute(path)) throw new Error(`No relative repository path configured for ${args.target}`);
  const target = realpathSync(resolve(root, path));
  const config = workerConfig(settings);
  const workRoot = configuredWorkRoot(realpathSync(root), target, settings.workRoot);
  const diagnosis = parseDiagnosis(readJson(join(root, 'fixtures', 'diagnoses', `${args.diagnosis}.json`)), test.id);
  const runs = join(root, 'runs');
  const release = acquireNightLock(runs);
  try {
    const { dir, commit, failures, total, fingerprint, failureRate } = latestScoutEvidence(runs, target, test.id);
    cleanTirion(dir);
    const emit = createNightLog(dir);
    const log = (agent: string, text: string) => emit(agent, text.replace(/\b(?:gh[pousr]_\w+|github_pat_\w+|sk-[\w-]+)\b/g, '[redacted]'));
    const stopHeartbeat = startHeartbeat(log);
    try {
      const id = flakeId(test.id);
      const context: WorkContext = { id, runId: randomUUID(), target, commit, dir, workRoot, test, diagnosis, assertion: fingerprint.assertion, config, log, command };
      log('scout', `${test.id} failed ${failures} of ${total} runs on ${commit}`);
      log('detective', `cause ${diagnosis.cause}, bug is in the ${diagnosis.bugIsIn}`);
      const trigger = await reproduce(context, fingerprint);
      const result = trigger.verdict === 'accepted' ? await fix(context, trigger, failureRate) : trigger;
      log('work', `${result.verdict}${'reason' in result ? `: ${result.reason}` : ''}${'tree' in result ? `; ${result.tree.path}` : ''}`);
      if (trigger.verdict === 'accepted' && result.verdict === 'proved') {
        const { tree, paths, fixedOn, fixedNormal } = result;
        const publication = await publishProvedFix({ tree, paths, log, records: {
          before: { failures, total }, unfixedOn: trigger.unfixedOn, fixedOn, fixedNormal, diagnosis, test,
        } });
        return { ...result, publication };
      }
      return result;
    } catch (error) {
      log('work', `error: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      stopHeartbeat();
    }
  } finally {
    release();
  }
}

export async function main(args: string[]): Promise<number> {
  try {
    const result = await runWork(parseWorkArgs(args));
    return result.verdict === 'proved' && 'publication' in result && result.publication.gate === 'passed' ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
