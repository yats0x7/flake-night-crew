import { describe, expect, it, vi } from 'vitest';
import { checkTrigger, triggerFired } from './check-trigger.ts';
import { proveFix } from './prove-fix.ts';
import type { Trial } from './trials.ts';

const fingerprint = { name: 'AssertionError', message: 'expected 2 to be 1', assertion: 'expect(orders).toHaveLength(1)' };
const pass: Trial = { outcome: 'pass', markers: ['fired'] };
const fail: Trial = { outcome: 'fail', fingerprint, markers: ['armed', 'paired'] };
const invalid: Trial = { outcome: 'invalid', reason: 'crash', markers: [] };
const repeat = (trial: Trial, count = 20) => Array.from({ length: count }, () => trial);
const mixed = (last: Trial) => [...repeat(fail, 19), last];
const noChanges = () => [];

async function check(on = repeat(fail), off = mixed(pass), changes = noChanges as () => string[]) {
  const run = vi.fn().mockResolvedValueOnce(on).mockResolvedValueOnce(off);
  const log = vi.fn();
  return { result: await checkTrigger({ run, fingerprint, changes, log }), run, log };
}

describe('trigger check', () => {
  it('accepts a matching test, error type and assertion; off can be flaky', async () => {
    const { result, run, log } = await check(mixed({ ...fail, fingerprint: { ...fingerprint, message: 'variable data' } }));
    expect(result).toEqual({ verdict: 'accepted' });
    expect(run.mock.calls).toEqual([['unfixed-on', 20, 'on'], ['unfixed-off', 20, 'off']]);
    expect(log.mock.calls[1]).toEqual(['unfixed-off', { total: 20, passed: 1, failed: 19, fired: 20, invalid: 0 }]);
  });

  it.each([
    [mixed(pass), mixed(pass), 'failed 19 of 20'],
    [repeat(fail), repeat(fail), 'off never passed'],
    [mixed({ ...fail, fingerprint: { ...fingerprint, assertion: 'different' } }), repeat(pass), 'fingerprint differs'],
    [mixed({ ...fail, fingerprint: { ...fingerprint, name: 'TypeError' } }), repeat(pass), 'fingerprint differs'],
    [repeat({ ...fail, markers: [] }), repeat(pass), 'fired 0 of 20'],
    [mixed(invalid), mixed(pass), 'Invalid or missing'],
    [repeat(fail), mixed(invalid), 'Invalid or missing'],
    [repeat(fail, 19), mixed(pass), 'Invalid or missing'],
  ])('refuses a bad set of trials (%#)', async (on, off, reason) => {
    expect((await check(on, off)).result).toEqual({ verdict: 'refused', reason: expect.stringContaining(reason) });
  });

  it('refuses edits before starting and after running the trigger', async () => {
    const before = await check(undefined, undefined, () => ['src/shop.ts']);
    expect(before.run).not.toHaveBeenCalled();
    expect(before.result).toMatchObject({ verdict: 'refused', reason: expect.stringContaining('src/shop.ts') });
    const changes = vi.fn().mockReturnValueOnce([]).mockReturnValueOnce(['src/new.ts']);
    expect((await check(undefined, undefined, changes)).result).toMatchObject({ verdict: 'refused', reason: expect.stringContaining('src/new.ts') });
  });
});

it.each([
  [[], false], [['deadline', 'late'], false], [['armed', 'deadline'], false],
  [['armed', 'late', 'deadline'], false], [['fired'], true], [['armed', 'paired'], true],
  [['armed', 'deadline', 'late'], true],
])('checks the marker protocol (%#)', (markers, fired) => {
  expect(triggerFired(markers)).toBe(fired);
});

describe('fix proof', () => {
  const prove = async (forced: Trial[], normal = repeat(pass, 59), failureRate = 0.05) => {
    const run = vi.fn().mockResolvedValueOnce(forced).mockResolvedValueOnce(normal);
    const log = vi.fn();
    return { result: await proveFix({ run, failureRate, log }), run, log };
  };

  it('keeps the race armed after the fix and uses the Scout rate to size normal trials', async () => {
    const forced = repeat({ ...pass, markers: ['armed', 'deadline', 'late'] });
    forced[0] = { ...pass, markers: ['armed', 'paired'] };
    const { result, run } = await prove(forced);
    expect(result).toEqual({ verdict: 'proved', capped: false });
    expect(run.mock.calls).toEqual([['fixed-on', 20, 'on'], ['fixed-normal', 59, 'none']]);
    expect((await prove(forced, repeat(pass, 300), 0.005)).result).toEqual({ verdict: 'proved', capped: true });
  });

  it('is inconclusive when even one otherwise passing run never reaches the trigger', async () => {
    const { result, run } = await prove([...repeat(pass, 19), { ...pass, markers: ['armed', 'deadline'] }]);
    expect(result).toMatchObject({ verdict: 'inconclusive' });
    expect(result).toHaveProperty('reason', expect.stringContaining('normal rerun passed 59 of 59'));
    expect(run).toHaveBeenNthCalledWith(2, 'fixed-normal', 59, 'none');
  });

  it.each([fail, invalid])('does not accept a failed or invalid trial in either proof phase (%#)', async (trial) => {
    expect((await prove([...repeat(pass, 19), trial])).result.verdict).toBe('failed');
    expect((await prove(repeat(pass), [...repeat(pass, 58), trial])).result.verdict).toBe('failed');
  });
});
