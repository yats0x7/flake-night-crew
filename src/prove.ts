import { cpSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readJson } from './files.ts';
import { frameworkFor } from './frameworks/index.ts';
import { git } from './git.ts';
import { createNightLog } from './log.ts';
import { acquireNightLock } from './night-state.ts';
import { checkTrigger } from './proof/check-trigger.ts';
import type { PhaseLog } from './proof/check-trigger.ts';
import { proveFix } from './proof/prove-fix.ts';
import { selectTest, trialRunner } from './proof/trials.ts';
import { configuredWorkRoot, createWorktree, isName, outsideTriggerChanges } from './proof/worktree.ts';
import { sameTrigger, triggerFiles } from './proof/trigger-files.ts';
import { cleanTirion } from './tirion.ts';
import { openResults } from './scout/results.ts';
import type { TestStats } from './scout/results.ts';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

export function parseProveArgs(args: string[]) {
  const { values: { target, test, trigger, fix } } = parseArgs({ args, options: {
    target: { type: 'string' }, test: { type: 'string' }, trigger: { type: 'string' }, fix: { type: 'string' },
  } });
  if (!target || !test || !trigger) {
    throw new Error('Usage: npm run prove -- --target <name> --test <Scout test id> --trigger <name> [--fix <name>]');
  }
  for (const [field, name] of Object.entries({ target, trigger, fix })) {
    if (name !== undefined && !isName(name)) throw new Error(`Invalid ${field} name: use lowercase letters, digits, and hyphens`);
  }
  return { target, test, trigger, fix };
}

export function latestScoutEvidence(runs: string, target: string, id: string) {
  const nights = readdirSync(runs, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => {
      const dir = join(runs, name);
      const night = readJson<{ target: string; startedAt: number }>(join(dir, 'night.json'));
      if (night?.target !== target) return [];
      const stats = readJson<{ commit: string; tests: Record<string, TestStats> }>(join(dir, 'stats.json'));
      return stats && Object.hasOwn(stats.tests, id) ? [{ dir, stats, startedAt: night.startedAt }] : [];
    }).sort((a, b) => b.startedAt - a.startedAt);
  const latest = nights[0];
  if (!latest) throw new Error(`No Scout stats for ${id} in ${target}; run Scout first`);
  const { dir, stats: { commit, tests } } = latest;
  const { label, failures, runs: total } = tests[id];
  if (label !== 'flaky' || !(failures > 0 && failures < total)) throw new Error(`Scout did not classify ${id} as flaky`);
  const fingerprint = openResults(dir).all().reverse().filter((run) => run.valid && run.commit === commit)
    .flatMap((run) => run.tests).find((test) => test.id === id && test.status === 'failed' && test.error)?.error;
  if (!fingerprint) throw new Error(`No Scout failure fingerprint for ${id} on ${commit}`);
  return { dir, commit, fingerprint, failureRate: failures / total, failures, total };
}

export async function runProof(args: ReturnType<typeof parseProveArgs>, root = projectRoot) {
  // Validate at the path boundary as well as when parsing CLI input.
  if (!isName(args.target) || !isName(args.trigger) || (args.fix !== undefined && !isName(args.fix))) {
    throw new Error('Invalid target, trigger or fix name');
  }
  const test = selectTest(args.test);
  const settings = readJson<{ targets?: Record<string, unknown>; workRoot?: unknown }>(join(root, 'night.config.json')) ?? {};
  const { targets } = settings;
  const path = targets && Object.hasOwn(targets, args.target) ? targets[args.target] : undefined;
  if (typeof path !== 'string' || !path || isAbsolute(path)) throw new Error(`No relative repository path configured for ${args.target}`);
  const target = realpathSync(resolve(root, path));
  const source = join(root, 'fixtures', 'triggers', args.trigger);
  const entry = frameworkFor(target)?.triggerEntry ?? 'vitest.config.ts';
  if (!statSync(join(source, entry), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Trigger ${args.trigger} must contain ${entry}`);
  }
  const runs = join(root, 'runs');
  const release = acquireNightLock(runs);
  try {
    const scout = latestScoutEvidence(runs, target, test.id);
    cleanTirion(scout.dir);
    const log = createNightLog(scout.dir);
    try {
      log('gatekeeper', `Scout: ${test.id} failed ${scout.failures} of ${scout.total} runs on ${scout.commit}`);
      const workRoot = configuredWorkRoot(realpathSync(root), target, settings.workRoot);
      const tree = createWorktree(scout.dir, args.trigger, target, scout.commit, workRoot);
      cpSync(source, join(tree.path, 'repro', args.trigger), { recursive: true, force: false, errorOnExist: true });
      const trialOptions = { tree, worktree: tree.path, dir: join(scout.dir, 'proof', args.trigger), test, trigger: args.trigger };
      const phaseLog: PhaseLog = (phase, { total, passed, failed, invalid, fired }) =>
        log('gatekeeper', `${phase}: ${passed}/${total} passed, ${failed}/${total} failed, ${invalid}/${total} invalid, ${fired}/${total} fired`);
      let files: Map<string, string> | undefined;
      const changes = () => {
        const paths = outsideTriggerChanges(tree, args.trigger);
        if (paths.length) return paths;
        try {
          const current = triggerFiles(tree.path, args.trigger);
          if (files && !sameTrigger(files, current)) return ['Deterministic setup changed during trials'];
          files = current;
          return [];
        } catch (error) {
          return [error instanceof Error ? error.message : String(error)];
        }
      };
      const trigger = await checkTrigger({ run: trialRunner(trialOptions), fingerprint: scout.fingerprint, changes, log: phaseLog });
      log('gatekeeper', `trigger ${trigger.verdict}${'reason' in trigger ? `: ${trigger.reason}` : ''}`);
      if (trigger.verdict !== 'accepted' || args.fix === undefined) return trigger;
      const patch = join(root, 'fixtures', 'fixes', `${args.fix}.patch`);
      const paths = git(tree.path, 'apply', '--numstat', '-z', '--', patch).split('\0').filter(Boolean);
      if (!paths.length || paths.some((record) => /(?:^|\t)repro(?:\/|$)/.test(record))) {
        throw new Error('Fix patch must change at least one file and leave repro/ untouched');
      }
      git(tree.path, 'apply', '--', patch);
      const proof = await proveFix({ run: trialRunner(trialOptions), failureRate: scout.failureRate, log: phaseLog });
      log('gatekeeper', `fix ${proof.verdict}${'reason' in proof ? `: ${proof.reason}` : proof.capped ? ' (normal reruns capped)' : ''}`);
      return proof;
    } catch (error) {
      log('gatekeeper', `proof error: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  } finally {
    release();
  }
}

export async function main(args: string[]): Promise<number> {
  try {
    const { verdict } = await runProof(parseProveArgs(args));
    return verdict === 'accepted' || verdict === 'proved' ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
