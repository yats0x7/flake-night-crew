import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { writeJson } from '../files.ts';
import { saveQueue } from '../queue.ts';
import { reportNight, gatherReportFacts, parseReportArgs, resolveReportNight } from './reporter.ts';

let dir: string;
const response = (headline: string) => JSON.stringify({ headline, needsYou: 'Review the saved evidence.',
  realBugs: 'The app bug is listed below.', badTests: 'The test issue is listed below.',
  whatWentWrong: 'Nothing.', numbers: 'The recorded totals are below.' });
const modelCommand = (answers: string[]) => ({ file: process.execPath, args: ['--input-type=module', '-e', `
  import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
  const args = process.argv.slice(1);
  const result = args[args.indexOf('--result-file') + 1];
  const prompt = readFileSync(0, 'utf8');
  appendFileSync(${JSON.stringify(join(dir, 'prompts.jsonl'))}, JSON.stringify(prompt) + '\\n');
  const index = Number(/report-(\\d+)\\.json$/.exec(result)[1]);
  writeFileSync(result, JSON.stringify({ exit_classification: 'success', final_text: ${JSON.stringify(answers)}[index], estimated_usd_micros: 17 }));
`, '--'] });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reporter-'));
  writeJson(join(dir, 'night.json'), { startedAt: 1_000, endAt: 7_201_000, endedAt: 3_601_000 });
  writeJson(join(dir, 'stats.json'), { commit: 'abc', tests: {
    'stock.test.ts > sells last': { label: 'flaky', failures: 2, runs: 20 },
    'coupon.test.ts > expiry': { label: 'flaky', failures: 1, runs: 10 },
  } });
  writeFileSync(join(dir, 'results.jsonl'), [
    { runId: 'run-1', valid: true, tests: [] }, { runId: 'run-2', valid: false, tests: [] },
  ].map((run) => JSON.stringify(run)).join('\n') + '\n');
  writeFileSync(join(dir, 'night.log'), [
    '2026-12-22T23:46:10+05:30 tirion      work-b-diagnose-0: starting worker',
    '2026-12-22T23:46:11+05:30 gatekeeper  trigger refused: failed 19 of 20',
    '2026-12-22T23:47:10+05:30 tirion      work-a-fix-0: starting worker',
    '2026-12-22T23:51:44+05:30 gatekeeper  fix rejected: bad diff',
    '2026-12-22T23:52:00+05:30 night       resumed from step prove_fix',
    '2026-12-22T23:53:00+05:30 gatekeeper  unfixed-on: 20/20 passed, 0/20 failed, 0/20 invalid, 20/20 fired',
    '2026-12-22T23:54:00+05:30 tirion      report-0: exit=0, signal=none, classification=success; night spend 1250000 USD micros',
    '2026-12-22T23:55:00+05:30 gatekeeper  trigger accepted',
  ].join('\n') + '\n');
  saveQueue(dir, [
    { commit: 'abc', testId: 'stock.test.ts > sells last', attempts: 1, status: 'proved', runId: 'work-a',
      outcome: { verdict: 'proved', url: 'https://github.com/example/shop/pull/12' } },
    { commit: 'abc', testId: 'coupon.test.ts > expiry', attempts: 3, status: 'needs_human', runId: 'work-b',
      outcome: { verdict: 'needs_human', reason: 'Trigger refused: wrong assertion' } },
  ]);
  mkdirSync(join(dir, 'work-flake', 'work-a'), { recursive: true });
  mkdirSync(join(dir, 'work-flake', 'work-b'), { recursive: true });
  writeJson(join(dir, 'work-flake', 'work-a', 'state.json'), {
    diagnosis: { bugIsIn: 'app', userImpact: 'Two customers could buy the last item.' },
    trigger: { unfixedOn: { total: 20, passed: 0, failed: 20, invalid: 0, fired: 20 } },
    proof: { verdict: 'proved', fixedOn: { total: 20, passed: 20, failed: 0, invalid: 0, fired: 20 },
      fixedNormal: { total: 59, passed: 59, failed: 0, invalid: 0, fired: 0 } },
  });
  writeJson(join(dir, 'work-flake', 'work-b', 'state.json'), {
    diagnosis: { bugIsIn: 'test', userImpact: 'The clock assertion is too strict.' },
    reason: 'Trigger refused: wrong assertion',
  });
  writeJson(join(dir, 'spend.json'), { estimated_usd_micros: 1_250_000, consecutiveFailures: 0 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('writes all sections in order with proof counts, review links, unreproduced reasons and trouble', async () => {
  const report = await reportNight({ dir, model: 'none', now: () => 4_000_000 });
  expect(report).toContain('Your flaky test was right. Two customers could buy the last item.');
  expect(report.indexOf('## Needs you')).toBeLessThan(report.indexOf('## Real bugs'));
  expect(report.indexOf('## Real bugs')).toBeLessThan(report.indexOf('## Bad tests'));
  expect(report.indexOf('## Bad tests')).toBeLessThan(report.indexOf('## What went wrong'));
  expect(report.indexOf('## What went wrong')).toBeLessThan(report.indexOf('## Numbers'));
  expect(report).toContain('https://github.com/example/shop/pull/12');
  expect(report).toContain('Could not reproduce `coupon.test.ts > expiry`: Trigger refused: wrong assertion.');
  expect(report).toContain('before failed 2 of 20; forced failed 20 of 20; after failed 0 of 59');
  expect(report).toContain('23:46 trigger refused (coupon.test.ts > expiry): failed');
  expect(report).toContain('23:51 fix rejected (stock.test.ts > sells last): bad diff');
  expect(report).toContain('23:52 resumed from step (night): prove_fix');
  expect(report).not.toContain('1250000');
  expect(report).not.toContain('unfixed-on:');
  expect(report).not.toContain('trigger accepted');
  expect(report).not.toContain('report-0');
  expect(report).toContain('Hours run: 1.00');
  expect(report).toContain('Suite runs: 1');
  expect(report).toContain('Spend: $1.25');
  expect(readFileSync(join(dir, 'report.md'), 'utf8')).toBe(report);
});

it('always includes What went wrong and says Nothing when no problems were logged', async () => {
  writeFileSync(join(dir, 'night.log'), 'ordinary scouting event\n');
  const report = await reportNight({ dir, model: 'none' });
  expect(report).toContain('## What went wrong\nNothing.');
});

it('merges identical problems for the same test and gives the model the displayed facts', async () => {
  writeFileSync(join(dir, 'night.log'), [
    '2026-12-22T23:46:10+05:30 tirion      work-b-diagnose-0: starting worker',
    '2026-12-22T23:46:11+05:30 gatekeeper  trigger refused: failed 19 of 20; unfixed-on: 0/20 passed',
    '2026-12-22T23:47:11+05:30 gatekeeper  trigger refused: failed 19 of 20; unfixed-on: 0/20 passed',
  ].join('\n') + '\n');
  const command = modelCommand([response('Your flaky test was right. Two customers could buy the last item.')]);
  await reportNight({ dir, model: 'tirion:cheap-model', command });
  const prompt = JSON.parse(readFileSync(join(dir, 'prompts.jsonl'), 'utf8').trim()) as string;
  const facts = JSON.parse(prompt.split('FACTS JSON:\n')[1]) as { whatWentWrong: string[] };
  expect(facts.whatWentWrong).toEqual(['23:46 trigger refused (coupon.test.ts > expiry): failed (2 times)']);
  expect(facts.whatWentWrong.join('\n')).not.toMatch(/19|20|0\/20|work-b/);
});

it('limits problems to eight lines, reserving the last line for the night.log remainder notice', () => {
  writeFileSync(join(dir, 'night.log'), Array.from({ length: 10 }, (_, index) =>
    `2026-12-22T23:${String(10 + index).padStart(2, '0')}:00+05:30 gatekeeper  fix rejected: reason-${String.fromCharCode(97 + index)}`,
  ).join('\n') + '\n');
  const facts = gatherReportFacts(dir);
  expect(facts.whatWentWrong).toHaveLength(8);
  expect(facts.whatWentWrong.at(-1)).toBe('and 3 more in night.log');
  expect(facts.whatWentWrong[0]).toContain('fix rejected (night): reason-');
});

it('excludes successful worker calls and normal proof phases from problems', () => {
  writeFileSync(join(dir, 'night.log'), [
    '2026-12-22T23:40:00+05:30 tirion      work-a-write_fix: exit=0, signal=none, classification=success; night spend 1250000 USD micros',
    '2026-12-22T23:41:00+05:30 gatekeeper  fixed-normal: 20/20 passed, 0/20 failed, 0/20 invalid, 0/20 fired',
    '2026-12-22T23:42:00+05:30 gatekeeper  diff accepted: 2 file(s), 3 changed line(s)',
  ].join('\n') + '\n');
  expect(gatherReportFacts(dir).whatWentWrong).toEqual([]);
});

it('rejects invented model numbers, retries with the offending number, then uses a plain fallback headline', async () => {
  const command = modelCommand([response('A report about 9999 tests.'), response('A report about 8888 tests.')]);
  const report = await reportNight({ dir, model: 'tirion:test-model', command, now: () => 4_000_000 });
  const prompts = readFileSync(join(dir, 'prompts.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('9999');
  expect(report).toContain('Your flaky test was right. Two customers could buy the last item.');
  expect(report).not.toContain('9999');
  expect(JSON.parse(readFileSync(join(dir, 'spend.json'), 'utf8')).estimated_usd_micros).toBe(1_250_034);
});

it('uses the reporter worker build model and passes facts JSON only', async () => {
  const command = modelCommand([response('Your flaky test was right. Two customers could buy the last item.')]);
  const report = await reportNight({ dir, model: 'tirion:cheap-model', command, now: () => 4_000_000 });
  const prompt = JSON.parse(readFileSync(join(dir, 'prompts.jsonl'), 'utf8').trim()) as string;
  expect(prompt).toContain('FACTS JSON:');
  expect(prompt).toContain('"suiteRuns":1');
  expect(prompt).not.toContain('night shop source');
  expect(report).toContain('## Numbers');
});

it('validates on-demand night names and accepts generated timestamp-style IDs', () => {
  expect(parseReportArgs(['--night', '2026-12-22T23-40-03+05-30-123'])).toEqual({ night: '2026-12-22T23-40-03+05-30-123' });
  expect(parseReportArgs(['--night=night-12'])).toEqual({ night: 'night-12' });
  expect(parseReportArgs([])).toEqual({ night: undefined });
  for (const id of ['../escape', '..', 'a/../b', 'night name', '']) {
    expect(() => parseReportArgs(['--night', id])).toThrow('Usage:');
  }
});

it('rejects an unknown night instead of constructing its path from the requested name', () => {
  expect(() => resolveReportNight(dir, 'unknown-night')).toThrow('Unknown night "unknown-night"');
});

it('uses the newest listed night when no night is requested', () => {
  mkdirSync(join(dir, 'older-night'));
  mkdirSync(join(dir, 'newer-night'));
  writeJson(join(dir, 'older-night', 'night.json'), { startedAt: 1_000 });
  writeJson(join(dir, 'newer-night', 'night.json'), { startedAt: 2_000 });
  expect(resolveReportNight(dir)).toBe(join(dir, 'newer-night'));
});

it('uses historical Scout runs when stats have moved to a different commit', () => {
  writeJson(join(dir, 'stats.json'), { commit: 'newer-commit', tests: {} });
  writeFileSync(join(dir, 'results.jsonl'), [
    { runId: 'old-fail', commit: 'abc', valid: true, tests: [{ id: 'stock.test.ts > sells last', status: 'failed', error: { name: 'AssertionError', message: 'sold twice', assertion: 'expect(x).toBe(1)' } }] },
    { runId: 'old-pass', commit: 'abc', valid: true, tests: [{ id: 'stock.test.ts > sells last', status: 'passed' }] },
  ].map((run) => JSON.stringify(run)).join('\n') + '\n');
  expect(gatherReportFacts(dir).realBugs[0].before).toEqual({ failures: 1, total: 2 });
});

it('gathers saved counts, categories and counts a missing spend ledger as nothing spent', () => {
  rmSync(join(dir, 'spend.json'));
  const facts = gatherReportFacts(dir, 4_000_000);
  expect(facts).toMatchObject({ hours: 1, suiteRuns: 1, testsWatched: 2, spendMicros: 0,
    realBugs: [{ testId: 'stock.test.ts > sells last', forced: { failed: 20, total: 20 } }],
    badTests: [{ testId: 'coupon.test.ts > expiry' }], unreproduced: [{ testId: 'coupon.test.ts > expiry' }] });
});

it('leaves spend unknown when the ledger is unreadable', () => {
  writeJson(join(dir, 'spend.json'), { estimated_usd_micros: -1 });
  expect(gatherReportFacts(dir).spendMicros).toBeNull();
});

it('lists flakes that were not worked and proved fixes that were not posted', async () => {
  saveQueue(dir, [
    { commit: 'abc', testId: 'stock.test.ts > sells last', status: 'open' },
    { commit: 'abc', testId: 'coupon.test.ts > expiry', status: 'proved', runId: 'r9', outcome: {} },
  ] as never);
  const report = await reportNight({ dir, model: 'none' });
  expect(report).toContain('- Not worked tonight: `stock.test.ts > sells last`');
  expect(report).toMatch(/- Proved fix for `coupon.test.ts > expiry` is ready to post: `npm run open-pr -- --night [^`]+` shows the PR text\./);
});

it('includes section placeholders when there are no classified flakes', async () => {
  saveQueue(dir, []);
  const report = await reportNight({ dir, model: 'none' });
  expect(report).toContain('## Real bugs\nThe real application bugs are summarized below.\nNone.');
  expect(report).toContain('## Bad tests\nThe test-only flakes are summarized below.\nNone.');
  expect(report).toContain('## Needs you\nReview the pull requests and the flakes that still need evidence.\n- None.');
});
