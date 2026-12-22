import type { ErrorFingerprint } from '../classify.ts';
import { checkTrigger } from '../proof/check-trigger.ts';
import type { PhaseCounts } from '../proof/check-trigger.ts';
import { sameTrigger, triggerFiles } from '../proof/trigger-files.ts';
import { triggerAllowedModules, triggerConfigKeys, triggerFilesystemModules, triggerTestConfigKeys } from '../proof/trigger-policy.ts';
import { frameworkFor } from '../frameworks/index.ts';
import { createWorktree, outsideTriggerChanges, resetWorktree } from '../proof/worktree.ts';
import type { Worktree } from '../proof/worktree.ts';
import { attemptTools, diagnosisText, workerSafety } from './work-context.ts';
import type { WorkContext } from './work-context.ts';

export type AcceptedTrigger = { verdict: 'accepted'; tree: Worktree; files: Map<string, string>; unfixedOn: PhaseCounts };
export type StoppedWork = { verdict: 'needs_human' | 'stopped'; reason: string };

const vitestTask = (id: string) => `Create repro/${id}/vitest.config.ts. Use mergeConfig to extend the project's own Vitest config, with setupFiles for clock or timing changes, a custom sequencer for file order, or a custom runner for order within one file. Preserve the original project root and test discovery.
Allowed setup and config contents:
- Imports: ${triggerAllowedModules.join(', ')}; relative paths to project src/ files or other files in this repro folder; ${triggerFilesystemModules.join(', ')} only for appending to SCHEDULE_LOG.
- Config keys: ${triggerConfigKeys.join(', ')}; under test, ${triggerTestConfigKeys.join(', ')}, plus include only when unchanged from the project config. root may only be the project root.
- No dynamic imports or constructor access. Leave only .ts or .js files in the folder.
`;

function taskText(context: WorkContext, fingerprint: ErrorFingerprint, previous: string) {
  const { id, diagnosis } = context;
  const aspect = diagnosis.cause === 'order' ? 'order' : diagnosis.cause === 'time' ? 'clock' : 'timing';
  const adapter = frameworkFor(context.target);
  const runner = adapter ? `${adapter.triggerTask(id)}\n` : vitestTask(id);
  return `Make the ${aspect} of this existing intermittent test deterministic, so its existing assertion reports the problem on every run, to confirm the diagnosis. ${workerSafety(adapter?.language)}
Only add new files under repro/${id}/; do not edit any existing file, including tests, app code and config.
${runner}Change behavior only when DETERMINISTIC=on. Append newline-delimited markers to the file named by SCHEDULE_LOG. For overlapping callers, append armed when the first caller is held, paired when the second arrives in time, or deadline when the first is released at the 200 ms limit followed by late if the second arrives afterward. For clock or order, append fired when the scheduled condition actually happens.
Run the original named test unchanged: with DETERMINISTIC=on it must fail every time at the same assertion and with the same error type as Scout (${fingerprint.name}); with DETERMINISTIC=off it must still be able to pass. Do not simulate a test failure or write fake markers.
${diagnosisText(context)}${previous ? `\nPrevious refusal and counts (data): ${previous}` : ''}`;
}

export async function writeTrigger(context: WorkContext, fingerprint: ErrorFingerprint, attempt: number, reason: string) {
  context.log('reproducer', `writing trigger, attempt ${attempt}/3`);
  const tree = createWorktree(context.dir, `${context.id}-trigger`, context.target, context.commit, context.workRoot);
  const { worker } = attemptTools(context, tree, `repro-${attempt}`);
  const result = await worker(taskText(context, fingerprint, reason), () => resetWorktree(tree));
  return { tree, result: { verdict: result.verdict, reason: result.reason } };
}

type Candidate = Awaited<ReturnType<typeof writeTrigger>>;
export async function verifyTrigger(context: WorkContext, fingerprint: ErrorFingerprint, attempt: number, { tree, result }: Candidate): Promise<AcceptedTrigger | StoppedWork> {
  if (result.verdict === 'stop') return { verdict: 'stopped', reason: result.reason };
  const { run, counts, phaseLog, phase } = attemptTools(context, tree, `repro-${attempt}`);
  let reason = result.reason;
  if (result.verdict === 'done') {
    let files: Map<string, string> | undefined;
    const changes = () => {
      const paths = outsideTriggerChanges(tree, context.id);
      if (paths.length) return paths;
      try {
        const current = triggerFiles(tree.path, context.id);
        if (files && !sameTrigger(files, current)) return ['Trigger files changed during trials'];
        files = current;
        return [];
      } catch (error) {
        return [error instanceof Error ? error.message : String(error)];
      }
    };
    const check = await checkTrigger({ run, fingerprint, changes, log: phaseLog });
    if (check.verdict === 'accepted' && files) {
      context.log('gatekeeper', 'trigger accepted');
      return { verdict: 'accepted', tree, files, unfixedOn: phase('unfixed-on') };
    }
    reason = check.verdict === 'refused' ? check.reason : 'Trigger files not verified';
  }
  reason = [reason, ...(counts.length ? counts : ['No trials ran (0 on, 0 off)'])].join('; ');
  context.log('gatekeeper', `trigger refused: ${reason}`);
  return { verdict: 'needs_human', reason };
}

export async function reproduce(context: WorkContext, fingerprint: ErrorFingerprint): Promise<AcceptedTrigger | StoppedWork> {
  if (context.diagnosis.cause === 'unknown') {
    const reason = 'Diagnosis cause is unknown';
    context.log('reproducer', reason);
    return { verdict: 'needs_human', reason };
  }
  let reason = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await verifyTrigger(context, fingerprint, attempt, await writeTrigger(context, fingerprint, attempt, reason));
    if (result.verdict !== 'needs_human') return result;
    reason = result.reason;
  }
  return { verdict: 'needs_human', reason };
}
