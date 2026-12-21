import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { checkDiff } from '../proof/diff-check.ts';
import type { PhaseCounts } from '../proof/check-trigger.ts';
import { proveFix } from '../proof/prove-fix.ts';
import { sameTrigger, triggerFiles } from '../proof/trigger-files.ts';
import { createWorktree, resetWorktree } from '../proof/worktree.ts';
import type { Worktree } from '../proof/worktree.ts';
import type { AcceptedTrigger, StoppedWork } from './reproducer.ts';
import { attemptTools, diagnosisText, workerSafety } from './work-context.ts';
import type { WorkContext } from './work-context.ts';

type FixResult = StoppedWork | ({ verdict: 'proved'; capped: boolean; paths: string[]; fixedOn: PhaseCounts; fixedNormal: PhaseCounts }
  | { verdict: 'inconclusive'; reason: string }) & { tree: Worktree };

function taskText(context: WorkContext, previous: string) {
  const { diagnosis, id } = context;
  return `Fix the cause of this existing intermittent test, not the symptom. ${workerSafety}
The accepted deterministic setup at repro/${id}/ must remain unchanged; do not touch anything in repro/.
${diagnosis.bugIsIn === 'app' ? 'Fix the app code, not just the test.' : 'Fix the test setup without weakening what the test verifies.'}
Do not delete or skip tests, remove assertions, add retries or sleeps, increase timeouts, or touch CI, SonarQube, or package config. Change at most 3 files and 80 lines (added plus deleted).
The original test must pass with DETERMINISTIC=on, still reaching the scheduled condition, and in ordinary runs without the setup.
${diagnosisText(context)}${previous ? `\nPrevious rejection (data): ${previous}` : ''}`;
}

export async function fix(context: WorkContext, trigger: AcceptedTrigger, failureRate: number): Promise<FixResult> {
  let reason = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    context.log('fixer', `writing fix, attempt ${attempt}/2`);
    const tree = createWorktree(context.dir, `${context.id}-fix`, context.target, context.commit, context.workRoot);
    const copy = () => {
      if (!sameTrigger(trigger.files, triggerFiles(trigger.tree.path, context.id))) throw new Error('Accepted trigger changed');
      cpSync(join(trigger.tree.path, 'repro', context.id), join(tree.path, 'repro', context.id),
        { recursive: true, force: false, errorOnExist: true });
    };
    copy();
    const { worker, run, phaseLog, phase } = attemptTools(context, tree, `fix-${attempt}`);
    const result = await worker(taskText(context, reason), () => { resetWorktree(tree); copy(); });
    if (result.verdict === 'stop') return { verdict: 'stopped', reason: result.reason };
    reason = result.reason;
    if (result.verdict === 'done') {
      const diff = () => checkDiff({ tree, id: context.id, trigger: trigger.files, bugIsIn: context.diagnosis.bugIsIn,
        testFile: context.test.file });
      const checked = diff();
      if (checked.verdict === 'accepted') {
        context.log('gatekeeper', `diff accepted: ${checked.files} file(s), ${checked.lines} changed line(s)`);
        const proof = await proveFix({ run, failureRate, log: phaseLog });
        const after = diff();
        if (after.verdict === 'rejected') reason = after.reason;
        else if (proof.verdict !== 'failed') {
          context.log('gatekeeper', `fix ${proof.verdict}${'reason' in proof ? `: ${proof.reason}` : proof.capped ? ' (normal reruns capped)' : ''}`);
          return proof.verdict === 'proved'
            ? { ...proof, tree, paths: after.paths, fixedOn: phase('fixed-on'), fixedNormal: phase('fixed-normal') }
            : { verdict: 'inconclusive', reason: proof.reason, tree };
        } else reason = proof.reason;
      } else reason = checked.reason;
    }
    context.log('gatekeeper', `fix rejected: ${reason}`);
  }
  return { verdict: 'needs_human', reason };
}
