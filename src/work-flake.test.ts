import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fakeWork, fingerprint } from '../fixtures/work-flake-fake.ts';
import { readText } from './files.ts';
import { claimFlake, finishFlake, readQueue, saveQueue } from './queue.ts';
import { openResults } from './scout/results.ts';
import { workerConfig } from './tirion.ts';
import { workCheckpoint, workFlake } from './work-flake.ts';

let dir: string;
const testId = 'test.ts > flakes';
const commit = 'fixture-commit';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-flake-'));
  const results = openResults(dir);
  results.append({ runId: 'bad', commit, seed: 1, valid: true, tests: [{ id: testId, status: 'failed', error: fingerprint }] });
  results.append({ runId: 'good', commit, seed: 2, valid: true, tests: [{ id: testId, status: 'passed' }] });
  saveQueue(dir, [testId, 'test.ts > newer'].map((testId) => ({ testId, commit, status: 'open', attempts: 0 })));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const claim = () => claimFlake(dir, readQueue(dir), 1)!;
const options = () => ({ flake: claim(), dir, target: dir, workRoot: dir, model: 'fake', log: () => {}, config: workerConfig({}) });

it('claims only the oldest, counts once, and never claims another from the same scout batch', () => {
  const active = claim();
  expect(active).toMatchObject({ testId, status: 'working', attempts: 1 });
  expect(claimFlake(dir, readQueue(dir), 2)).toEqual(active);
  finishFlake(dir, active, { verdict: 'proved' });
  expect(() => finishFlake(dir, active, { verdict: 'proved' })).toThrow('no longer owns');
  expect(claimFlake(dir, readQueue(dir), 1)).toBeUndefined();
  const next = claimFlake(dir, readQueue(dir), 2)!;
  expect(next).toMatchObject({ testId: 'test.ts > newer', status: 'working', attempts: 1 });
  finishFlake(dir, next, { verdict: 'needs_human' });
  expect(claimFlake(dir, readQueue(dir), 3)).toBeUndefined();
});

it('resumes after SIGKILL at each work-flake step boundary without replaying completed workers or creating a second PR', () => {
  const flake = claim();
  const entry = fileURLToPath(new URL('../fixtures/work-flake-fake.ts', import.meta.url));
  for (const boundary of ['diagnose', 'write_trigger', 'check_trigger', 'write_fix', 'check_diff', 'prove_fix',
    'run_full_suite', 'open_draft_pr', 'wait_for_sonarqube', 'finish', 'finish_2']) {
    const child = spawnSync(process.execPath, [entry, dir, boundary], { encoding: 'utf8', timeout: 10_000 });
    expect(child.signal, `${boundary}: ${child.stderr}\n${child.stdout}\n${child.error}`).toBe('SIGKILL');
    expect(workCheckpoint(dir, flake.runId)?.nextNodeIds).toContain(boundary);
    expect(claim()).toEqual(flake);
  }
  const child = spawnSync(process.execPath, [entry, dir], { encoding: 'utf8', timeout: 10_000 });
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toMatchObject({ verdict: 'proved', url: expect.stringContaining('/pull/1') });
  expect(readText(join(dir, 'calls.log'))?.trim().split('\n')).toEqual([
    `diagnose:${testId}:1/2`, 'write_trigger:1', 'check_trigger:1', 'write_fix:1:', 'check_diff', 'prove_fix',
    'run_full_suite', 'open_draft_pr', 'wait_for_sonarqube', 'finish',
  ]);
}, 45_000);

it('marks a proved queue item without invoking fake gh or git push when publishing is disabled', async () => {
  const calls: string[] = [];
  const messages: string[] = [];
  const tools = fakeWork((call) => calls.push(call));
  tools.openDraft = () => { calls.push('fake gh'); calls.push('git push'); throw new Error('publishing should be skipped'); };
  const opts = { ...options(), publish: false, log: (_category: string, message: string) => messages.push(message) };
  const outcome = await workFlake({ ...opts, tools });
  expect(outcome).toEqual({ verdict: 'proved' });
  finishFlake(dir, opts.flake, outcome!);
  expect(readQueue(dir)[0]).toMatchObject({ status: 'proved', outcome: { verdict: 'proved' } });
  expect(calls).not.toContain('fake gh');
  expect(calls).not.toContain('git push');
  expect(messages).toContain(`proved; publishing skipped (--no-publish); ${dir}`);
  messages.length = 0;
  await expect(workFlake({ ...opts, tools })).resolves.toEqual(outcome);
  expect(messages).toContain(`proved; publishing skipped (--no-publish); ${dir}`);
});

it('reuses the accepted trigger for a second fix after a failed gate and stops after the second gate', async () => {
  const calls: string[] = [];
  const tools = fakeWork((call) => calls.push(call));
  tools.checkGate = async () => 'failed';
  const opts = options();
  const outcome = await workFlake({ ...opts, tools });
  expect(outcome).toMatchObject({ verdict: 'needs_human', reason: 'SonarQube quality gate failed', url: expect.any(String) });
  expect(calls.filter((call) => call.startsWith('write_'))).toEqual(['write_trigger:1', 'write_fix:1:', 'write_fix:2:SonarQube quality gate failed']);
  expect(await workFlake({ ...opts, tools })).toEqual(outcome);
  expect(calls.filter((call) => call === 'finish')).toHaveLength(2);
});

it('records worker refusals, never publishes a failing full suite, and drains at a checkpoint', async () => {
  const calls: string[] = [];
  const tools = fakeWork((call) => calls.push(call));
  const check = tools.verifyTrigger;
  tools.verifyTrigger = async (...args) => args[2] === 1 ? { verdict: 'needs_human', reason: 'wrong assertion' } : check(...args);
  tools.runSuite = async (slot) => ({ ...slot, valid: false, tests: [] });
  const opts = options();
  const controller = new AbortController();
  expect(await workFlake({ ...opts, tools, drain: controller.signal, afterCheckpoint(checkpoint) {
    if (checkpoint.nextNodeIds.includes('check_trigger')) controller.abort();
  } })).toBeUndefined();
  expect(await workFlake({ ...opts, tools })).toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('Full suite failed') });
  expect(calls).toContain('check_trigger:2');
  expect(calls).not.toContain('open_draft_pr');
});

it('ignores another known flake in the full suite, but not a healthy test or the fixed one', async () => {
  const other = 'test.ts > also flaky';
  const healthy = 'test.ts > healthy';
  const results = openResults(dir);
  results.append({ runId: 'more-1', commit, seed: 3, valid: true, tests: [{ id: other, status: 'failed', error: fingerprint }, { id: healthy, status: 'passed' }] });
  results.append({ runId: 'more-2', commit, seed: 4, valid: true, tests: [{ id: other, status: 'passed' }, { id: healthy, status: 'passed' }] });
  const flake = claim();
  const finish = (failing: string[], runId: string) => {
    const tools = fakeWork(() => {});
    tools.runSuite = async (slot) => ({ ...slot, valid: true, tests: failing.map((id) => ({ id, status: 'failed', error: fingerprint })) });
    return workFlake({ ...options(), flake: { ...flake, runId }, tools, publish: false });
  };
  expect(await finish([other], 'run-other')).toEqual({ verdict: 'proved' });
  for (const [i, failing] of [[healthy], [testId], [other, healthy]].entries()) {
    expect(await finish(failing, `run-bad-${i}`)).toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('Full suite failed') });
  }
});

it('publishes an inconclusive proof only as a draft and never asks the gate to pass it', async () => {
  const calls: string[] = [];
  const tools = fakeWork((call) => calls.push(call));
  const prove = tools.verifyFix;
  tools.verifyFix = async (...args) => {
    const proof = await prove(...args);
    if (proof.verdict !== 'proved') throw new Error('fixture setup');
    return { ...proof, verdict: 'inconclusive', reason: 'trigger did not fire' };
  };
  const outcome = await workFlake({ ...options(), tools });
  expect(outcome).toMatchObject({ verdict: 'needs_human', reason: 'trigger did not fire', url: expect.any(String) });
  expect(calls).toContain('open_draft_pr');
  expect(calls).not.toContain('wait_for_sonarqube');
});

it('handles a stopped worker, and hands off when Scout evidence is missing', async () => {
  const tools = fakeWork(() => {});
  const write = tools.writeFix;
  tools.writeFix = async (...args) => {
    const candidate = await write(...args);
    return { ...candidate, result: { ...candidate.result, verdict: 'stop', reason: 'cap reached' } };
  };
  const opts = options();
  const outcome = await workFlake({ ...opts, tools });
  expect(outcome).toEqual({ verdict: 'stopped', reason: 'cap reached', url: undefined });
  finishFlake(dir, opts.flake, outcome!);
  const next = claimFlake(dir, readQueue(dir), 2)!;
  expect(await workFlake({ ...opts, flake: next, tools })).toMatchObject({ verdict: 'needs_human', reason: 'Missing Scout evidence' });
});
