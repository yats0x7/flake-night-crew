import { expect, it } from 'vitest';
import { classify, type RecordedRun, type TestResult } from './classify.ts';

const pass = (testId: string): TestResult => ({ testId, outcome: 'pass' });
const fail = (testId: string, message = 'Expected 1 to equal 2'): TestResult => ({
  testId,
  outcome: 'fail',
  fingerprint: { name: 'AssertionError', message, assertion: 'expect(actual).toBe(expected)' },
});
const completed = (...results: TestResult[]): RecordedRun => ({ status: 'completed', results });

it('classifies each test by its pass and fail history', () => {
  const labels = classify([
    completed(pass('healthy'), fail('broken'), pass('pass-first'), fail('fail-first')),
    completed(pass('healthy'), fail('broken', 'Different error'), fail('pass-first'), pass('fail-first')),
    completed(pass('pass-first'), fail('fail-first', 'Different error again')),
  ]);

  expect(labels).toEqual(new Map([
    ['healthy', 'healthy'],
    ['broken', 'broken'],
    ['pass-first', 'flaky'],
    ['fail-first', 'flaky'],
  ]));
});

it.each(['crashed', 'timed-out', 'no-tests'] as const)('ignores %s runs even with partial results', (status) => {
  const labels = classify([
    completed(pass('healthy'), fail('broken')),
    { status, results: [fail('healthy'), pass('broken'), fail('invalid-only')] },
    { status },
  ]);

  expect(labels).toEqual(new Map([['healthy', 'healthy'], ['broken', 'broken']]));
});

it('returns no labels without any valid observations', () => {
  expect(classify([]).size).toBe(0);
  expect(classify([{ status: 'no-tests' }, completed()]).size).toBe(0);
});
