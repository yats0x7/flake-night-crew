import { expect, it } from 'vitest';
import { rerunCount } from './rerun-count.ts';

it.each([
  { p: 0.3, count: 30, capped: false },
  { p: 0.05, count: 59, capped: false },
  { p: 0.005, count: 300, capped: true },
  { p: 0.01, count: 299, capped: false },
  { p: 0.00995, count: 300, capped: false },
  { p: Number.MIN_VALUE, count: 300, capped: true },
  { p: 1 - Number.EPSILON, count: 30, capped: false },
])('returns $count reruns (capped: $capped) at p=$p', ({ p, count, capped }) => {
  expect(rerunCount(p)).toEqual({ count, capped });
});

it.each([-1, 0, 1, 1.01, NaN, -Infinity, Infinity])('rejects p=%s', (p) => {
  expect(() => rerunCount(p)).toThrow(RangeError);
});
