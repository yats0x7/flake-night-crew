import { rerunCount } from '../rerun-count.ts';
import { FORCED_TRIALS, summarize } from './check-trigger.ts';
import type { PhaseLog } from './check-trigger.ts';
import type { TrialRunner } from './trials.ts';

export async function proveFix({ run, failureRate, log }: {
  run: TrialRunner; failureRate: number; log: PhaseLog;
}): Promise<{ verdict: 'proved'; capped: boolean } | { verdict: 'failed' | 'inconclusive'; reason: string }> {
  const { count, capped } = rerunCount(failureRate);
  const forced = summarize(await run('fixed-on', FORCED_TRIALS, 'on'));
  log('fixed-on', forced);
  const normal = summarize(await run('fixed-normal', count, 'none'));
  log('fixed-normal', normal);
  if (forced.invalid || forced.total !== FORCED_TRIALS) {
    return { verdict: 'failed', reason: 'Invalid or missing trials in forced proof' };
  }
  if (forced.passed !== FORCED_TRIALS) {
    return { verdict: 'failed', reason: `Fixed trigger on passed ${forced.passed} of ${FORCED_TRIALS}` };
  }
  if (normal.invalid || normal.total !== count || normal.passed !== count) {
    return { verdict: 'failed', reason: `Normal rerun passed ${normal.passed} of ${count}` };
  }
  if (forced.fired !== FORCED_TRIALS) {
    return { verdict: 'inconclusive', reason: `Trigger still fired only ${forced.fired} of ${FORCED_TRIALS} times; normal rerun passed ${normal.passed} of ${count}` };
  }
  return { verdict: 'proved', capped };
}
