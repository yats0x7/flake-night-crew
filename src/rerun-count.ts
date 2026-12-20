export function rerunCount(p: number): { count: number; capped: boolean } {
  if (!(p > 0 && p < 1)) {
    throw new RangeError('Failure rate must be greater than 0 and less than 1');
  }

  const required = Math.ceil(Math.log(0.05) / Math.log1p(-p));
  return { count: Math.min(300, Math.max(30, required)), capped: required > 300 };
}
