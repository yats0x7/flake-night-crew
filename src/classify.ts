export type ErrorFingerprint = {
  readonly name: string;
  readonly message: string;
  readonly assertion: string;
};

export type TestResult = { readonly testId: string } & (
  | { readonly outcome: 'pass' }
  | { readonly outcome: 'fail'; readonly fingerprint: ErrorFingerprint }
);

export type RecordedRun =
  | { readonly status: 'completed'; readonly results: readonly TestResult[] }
  | {
      readonly status: 'crashed' | 'timed-out' | 'no-tests';
      readonly results?: readonly TestResult[];
    };

export type Classification = 'flaky' | 'broken' | 'healthy';

// Supply runs from one commit. Fingerprints are evidence, not a grouping key.
export function classify(runs: readonly RecordedRun[]): Map<string, Classification> {
  const classifications = new Map<string, Classification>();

  for (const run of runs) {
    if (run.status !== 'completed') continue;

    for (const { testId, outcome } of run.results) {
      const observed = outcome === 'pass' ? 'healthy' : 'broken';
      const previous = classifications.get(testId);
      classifications.set(testId, previous === undefined || previous === observed ? observed : 'flaky');
    }
  }

  return classifications;
}
