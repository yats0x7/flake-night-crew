import type { ErrorFingerprint } from '../classify.ts';
import type { Trial, TrialRunner } from './trials.ts';

export const FORCED_TRIALS = 20;
export type PhaseCounts = ReturnType<typeof summarize>;
export type PhaseLog = (name: string, counts: PhaseCounts) => void;

export function summarize(trials: Trial[]) {
  return {
    total: trials.length,
    passed: trials.filter((trial) => trial.outcome === 'pass').length,
    failed: trials.filter((trial) => trial.outcome === 'fail').length,
    invalid: trials.filter((trial) => trial.outcome === 'invalid').length,
    fired: trials.filter((trial) => triggerFired(trial.markers)).length,
  };
}

export function triggerFired(markers: readonly string[]): boolean {
  const sequence = markers.join('\n');
  return sequence === 'fired' || sequence === 'armed\npaired' || sequence === 'armed\ndeadline\nlate';
}

function sameFailure(actual: ErrorFingerprint, expected: ErrorFingerprint) {
  return actual.name === expected.name && actual.assertion === expected.assertion
    && (expected.assertion !== '' || actual.message === expected.message);
}

export async function checkTrigger({ run, fingerprint, changes, log }: {
  run: TrialRunner; fingerprint: ErrorFingerprint; changes: () => string[]; log: PhaseLog;
}): Promise<{ verdict: 'accepted' } | { verdict: 'refused'; reason: string }> {
  const refused = (reason: string) => ({ verdict: 'refused' as const, reason });
  const diffReason = (paths: string[]) => `Trigger may only add files in its own directory; unexpected changes: ${paths.join(', ')}`;
  const before = changes();
  if (before.length) return refused(diffReason(before));
  const on = await run('unfixed-on', FORCED_TRIALS, 'on');
  const forced = summarize(on);
  log('unfixed-on', forced);
  const off = summarize(await run('unfixed-off', FORCED_TRIALS, 'off'));
  log('unfixed-off', off);
  const after = changes();
  if (after.length) return refused(diffReason(after));
  if (forced.invalid || off.invalid || forced.total !== FORCED_TRIALS || off.total !== FORCED_TRIALS) {
    return refused('Invalid or missing trials in trigger check');
  }
  if (forced.failed !== FORCED_TRIALS) return refused(`Trigger on failed ${forced.failed} of ${FORCED_TRIALS}`);
  if (!off.passed) return refused('Trigger off never passed');
  if (on.some((trial) => trial.outcome === 'fail' && !sameFailure(trial.fingerprint, fingerprint))) {
    return refused('Failure fingerprint differs from Scout');
  }
  if (forced.fired !== FORCED_TRIALS) return refused(`Trigger fired ${forced.fired} of ${FORCED_TRIALS} times`);
  return { verdict: 'accepted' };
}
