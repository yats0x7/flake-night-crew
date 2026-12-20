import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { classify } from '../classify.ts';
import type { Classification, RecordedRun, TestResult } from '../classify.ts';
import { readText } from '../files.ts';
import type { Run } from './run-suite.ts';

export const BATCH_SIZE = 10;
export const runIdFor = (batch: number, slot: number) => `b${batch}-r${slot}`;
export type TestStats = { label: Classification; failures: number; runs: number };

export function openResults(dir: string) {
  const path = join(dir, 'results.jsonl');
  const text = readText(path) ?? '';
  const recorded = new Map<string, Run>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const run: Run = JSON.parse(line);
      recorded.set(run.runId, run);
    } catch (error) {
      // A killed writer can leave a partial line; its slot still needs to run.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  let separator = text && !text.endsWith('\n') ? '\n' : '';
  return {
    has: (id: string) => recorded.has(id),
    all: () => [...recorded.values()],
    append(run: Run) {
      if (recorded.has(run.runId)) return;
      appendFileSync(path, `${separator}${JSON.stringify(run)}\n`);
      separator = '';
      recorded.set(run.runId, run);
    },
  };
}

export function classifyCommit(runs: readonly Run[], commit: string): Record<string, TestStats> {
  const counts = new Map<string, { failures: number; runs: number }>();
  const history: RecordedRun[] = [];
  for (const run of runs) {
    if (!run.valid || run.commit !== commit) continue;
    const results: TestResult[] = [];
    for (const test of run.tests) {
      if (test.status === 'passed') results.push({ testId: test.id, outcome: 'pass' });
      if (test.status === 'failed' && test.error) {
        results.push({ testId: test.id, outcome: 'fail', fingerprint: test.error });
      }
    }
    for (const { testId, outcome } of results) {
      const count = counts.get(testId) ?? { failures: 0, runs: 0 };
      count.runs++;
      if (outcome === 'fail') count.failures++;
      counts.set(testId, count);
    }
    history.push({ status: 'completed', results });
  }
  return Object.fromEntries([...classify(history)].map(([id, label]) => [id, { label, ...counts.get(id)! }]));
}
