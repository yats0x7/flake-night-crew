import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { readQueue } from '../src/queue.ts';
import { workerConfig } from '../src/tirion.ts';
import { workFlake, workTools } from '../src/work-flake.ts';

export const fingerprint = { name: 'AssertionError', message: 'wrong stock', assertion: 'expect(stock).toBe(1)' };
export const counts = { passed: 20, failed: 0, invalid: 0, total: 20, fired: 20 };
const url = 'https://github.com/example/fixture/pull/1';
export function fakeWork(call: (name: string) => void): typeof workTools {
  const accepted = (context: Parameters<typeof workTools.writeFix>[0]) => ({ path: context.target, target: context.target, commit: context.commit, dependencies: '' });
  const worker = (context: Parameters<typeof workTools.writeFix>[0]) => ({ tree: accepted(context), result: {
    verdict: 'done' as const, reason: 'success', code: 0, signal: null, exit_classification: 'success', final_text: null, estimated_usd_micros: 0,
  } });
  return {
    async diagnose({ test, failures, total }) {
      call(`diagnose:${test.id}:${failures}/${total}`);
      return { testId: test.id, cause: 'race', evidence: [`${test.file}:1 concurrent writes`], bugIsIn: 'app',
        userImpact: 'Wrong stock', howToForceIt: 'Pair two reads', confidence: 'low' };
    },
    async writeTrigger(context, _fingerprint, attempt) { call(`write_trigger:${attempt}`); return worker(context); },
    async verifyTrigger(context, _fingerprint, attempt) {
      call(`check_trigger:${attempt}`);
      return { verdict: 'accepted', tree: accepted(context), files: new Map([['vitest.config.ts', 'trigger']]), unfixedOn: counts };
    },
    async writeFix(context, trigger, attempt, reason) { call(`write_fix:${attempt}:${reason}`); if (!trigger.files.size) throw new Error('Missing trigger'); return worker(context); },
    verifyDiff() { call('check_diff'); return { verdict: 'accepted', files: 1, lines: 2, paths: ['app.ts'] }; },
    async verifyFix(_context, _trigger, tree) { call('prove_fix'); return { verdict: 'proved', tree, paths: ['app.ts'], capped: false, fixedOn: counts, fixedNormal: counts }; },
    async runSuite(slot) { call('run_full_suite'); return { ...slot, valid: true, tests: [] }; },
    trialSnapshot: () => 'snapshot', dependenciesIntact: () => true,
    openDraft() { call('open_draft_pr'); return { url, head: 'fixture', draft: true, repo: 'example/fixture' }; },
    async checkGate() { call('wait_for_sonarqube'); return 'passed'; },
    finishPublication(_options, _draft, gate) { call('finish'); return { url, gate }; },
  };
}

if (process.argv[1]?.endsWith('/work-flake-fake.ts')) {
  const [dir, boundary] = process.argv.slice(2);
  const flake = readQueue(dir).find((item) => item.status === 'working') as Parameters<typeof workFlake>[0]['flake'];
  const result = await workFlake({ flake, dir, target: dir, workRoot: dir, model: 'fake', config: workerConfig({}), log: () => {},
    tools: fakeWork((step) => appendFileSync(join(dir, 'calls.log'), `${step}\n`)),
    afterCheckpoint(checkpoint) {
      if (checkpoint.nextNodeIds.includes(boundary)) process.kill(process.pid, 'SIGKILL');
    },
  });
  console.log(JSON.stringify(result));
}
