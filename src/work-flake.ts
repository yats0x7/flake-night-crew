import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AgentWorkflowRunner, defineWorkflow, OmegaRuntime, inputStep, tool, ToolRegistry, toolStep } from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { diagnose } from './agents/detective.ts';
import type { Diagnosis } from './agents/diagnosis.ts';
import { verifyDiff, verifyFix, writeFix } from './agents/fixer.ts';
import { checkGate, finishPublication, flakeId, openDraft } from './agents/gatekeeper-pr.ts';
import type { PublishOptions } from './agents/gatekeeper-pr.ts';
import { verifyTrigger, writeTrigger } from './agents/reproducer.ts';
import type { AcceptedTrigger } from './agents/reproducer.ts';
import type { WorkContext } from './agents/work-context.ts';
import { readJson, writeJson } from './files.ts';
import type { NightLog } from './log.ts';
import { selectTest } from './proof/trials.ts';
import { dependenciesIntact, trialSnapshot } from './proof/worktree.ts';
import type { ActiveFlake, Outcome } from './queue.ts';
import { classifyCommit, openResults } from './scout/results.ts';
import { runSuite } from './scout/run-suite.ts';
import type { Run, SuiteCommand } from './scout/run-suite.ts';
import type { WorkerConfig } from './tirion.ts';

export const workTools = { diagnose, writeTrigger, verifyTrigger, writeFix, verifyDiff, verifyFix, runSuite, trialSnapshot,
  dependenciesIntact, openDraft, checkGate, finishPublication };
type Options = { flake: ActiveFlake; dir: string; target: string; workRoot: string; config: WorkerConfig; model: string;
  log: NightLog; command?: SuiteCommand; workerCommand?: SuiteCommand; drain?: AbortSignal; publish?: boolean;
  tools?: typeof workTools; afterCheckpoint?: (checkpoint: AgentWorkflowCheckpoint) => void };

type SavedTrigger = Omit<AcceptedTrigger, 'files'> & { files: [string, string][] };
type State = { last?: string; diagnosis?: Diagnosis; trigger?: SavedTrigger;
  triggerCandidate?: Awaited<ReturnType<typeof writeTrigger>>; fixCandidate?: Awaited<ReturnType<typeof writeFix>>;
  proof?: Extract<Awaited<ReturnType<typeof verifyFix>>, { verdict: 'proved' | 'inconclusive' }>;
  proofSnapshot?: string;
  draft?: ReturnType<typeof openDraft>; gate?: Awaited<ReturnType<typeof checkGate>>;
  reason?: string; outcome?: Outcome; before?: { failures: number; total: number } };
export const workDir = (dir: string, runId: string) => join(dir, 'work-flake', runId);
const checkpointPath = (dir: string, runId: string) => join(workDir(dir, runId), 'checkpoint.json');
export const workCheckpoint = (dir: string, runId: string) => readJson<AgentWorkflowCheckpoint>(checkpointPath(dir, runId));

// A proof kept by --no-publish, ready for `npm run open-pr`.
export function savedPublication(dir: string, runId: string, testId: string, log: NightLog): PublishOptions | undefined {
  const s = readJson<State>(join(workDir(dir, runId), 'state.json'));
  if (s?.outcome?.verdict !== 'proved' || s.proof?.verdict !== 'proved' || !s.trigger || !s.diagnosis || !s.before) return;
  return { tree: s.proof.tree, paths: s.proof.paths, log, records: { before: s.before, unfixedOn: s.trigger.unfixedOn,
    fixedOn: s.proof.fixedOn, fixedNormal: s.proof.fixedNormal, diagnosis: s.diagnosis, test: selectTest(testId) } };
}

export async function workFlake({ flake, dir, target, workRoot, config, model, log, command, workerCommand, drain, publish = true,
  tools: w = workTools, afterCheckpoint }: Options): Promise<Outcome | undefined> {
  const { runId, commit, testId } = flake;
  const checkpoint = workCheckpoint(dir, runId);
  const folder = workDir(dir, runId);
  mkdirSync(folder, { recursive: true });
  const statePath = join(folder, 'state.json');
  const s = readJson<State>(statePath) ?? {};
  const logSkippedPublication = () => {
    if (!publish && s.outcome?.verdict === 'proved' && s.proof?.verdict === 'proved') {
      log('work', `proved; publishing skipped (--no-publish); ${s.proof.tree.path}`);
    }
  };
  if (checkpoint?.phase === 'finished') {
    logSkippedPublication();
    return s.outcome;
  }
  const runs = openResults(dir).all();
  const known = classifyCommit(runs, commit);
  const stats = known[testId];
  const fingerprint = runs.reverse().filter((run) => run.valid && run.commit === commit).flatMap((run) => run.tests)
    .find((test) => test.id === testId && test.status === 'failed' && test.error)?.error;
  if (!fingerprint || stats?.label !== 'flaky') return { verdict: 'needs_human', reason: 'Missing Scout evidence' };
  s.before ??= { failures: stats.failures, total: stats.runs };
  const { failures, total } = s.before;
  const test = selectTest(testId);
  const context = (): WorkContext => ({ id: flakeId(testId), runId, target, commit, dir, workRoot, test, diagnosis: s.diagnosis!,
    assertion: fingerprint.assertion, config, log, command: workerCommand });
  const trigger = (): AcceptedTrigger => ({ ...s.trigger!, files: new Map(s.trigger!.files) });
  const reject = (reason: string) => { s.reason = reason; log('gatekeeper', `fix rejected: ${reason}`); };
  const publication = () => ({ tree: s.proof!.tree, paths: s.proof!.paths, log, inconclusive: s.proof?.verdict === 'inconclusive', records: { before: { failures, total },
    unfixedOn: s.trigger!.unfixedOn, fixedOn: s.proof!.fixedOn, fixedNormal: s.proof!.fixedNormal, diagnosis: s.diagnosis!, test } });
  const nodes = [inputStep()];
  const tools = new ToolRegistry();
  const step = (name: string, execute: () => void | Promise<void>) => {
    nodes.push(toolStep(name, name, { arguments: {} }));
    tools.register(tool({ name, description: name, inputSchema: {}, async execute() {
      // The atomic stage record can be one step ahead of Omega after a kill between the two renames.
      if (s.last !== name) {
        if (!s.outcome) {
          try { await execute(); }
          catch {
            s.outcome = { verdict: 'stopped', reason: `${name} failed unexpectedly`, url: s.draft?.url };
            log('work', s.outcome.reason!);
          }
        }
        s.last = name;
        writeJson(statePath, s);
      }
      return s.outcome?.verdict ?? 'continue';
    } }));
  };
  step('diagnose', async () => {
    const diagnosis = await w.diagnose({ target, commit, test, failures, total, fingerprint }, model, undefined,
      { dir, workRoot, config, log, command: workerCommand });
    if ('verdict' in diagnosis) {
      const { verdict, reason } = diagnosis;
      s.outcome = { verdict, reason };
      s.diagnosis = diagnosis.diagnosis;
    } else s.diagnosis = diagnosis;
    if (s.diagnosis) {
      writeJson(join(folder, 'diagnosis.json'), s.diagnosis);
      log('detective', `cause ${s.diagnosis.cause}, bug is in the ${s.diagnosis.bugIsIn}`);
    }
  });
  for (const attempt of [1, 2, 3]) {
    const suffix = attempt === 1 ? '' : `_${attempt}`;
    step(`write_trigger${suffix}`, async () => {
      if (!s.trigger) s.triggerCandidate = await w.writeTrigger(context(), fingerprint, attempt, s.reason ?? '');
    });
    step(`check_trigger${suffix}`, async () => {
      if (s.trigger) return;
      const result = await w.verifyTrigger(context(), fingerprint, attempt, s.triggerCandidate!);
      delete s.triggerCandidate;
      if (result.verdict === 'accepted') { s.trigger = { ...result, files: [...result.files] }; delete s.reason; }
      else if (result.verdict === 'stopped' || attempt === 3) s.outcome = result;
      else s.reason = result.reason;
    });
  }
  for (const attempt of [1, 2]) {
    const suffix = attempt === 1 ? '' : '_2';
    step(`write_fix${suffix}`, async () => {
      s.fixCandidate = await w.writeFix(context(), trigger(), attempt, s.reason ?? '');
      delete s.reason;
      delete s.proof;
      delete s.gate;
      const { result } = s.fixCandidate;
      if (result.verdict === 'stop') s.outcome = { verdict: 'stopped', reason: result.reason, url: s.draft?.url };
      else if (result.verdict !== 'done') reject(result.reason);
    });
    step(`check_diff${suffix}`, () => {
      if (s.reason) return;
      const checked = w.verifyDiff(context(), trigger(), s.fixCandidate!.tree);
      if (checked.verdict === 'rejected') reject(checked.reason);
      else {
        s.proofSnapshot = w.trialSnapshot(s.fixCandidate!.tree);
        log('gatekeeper', `diff accepted: ${checked.files} file(s), ${checked.lines} changed line(s)`);
      }
    });
    step(`prove_fix${suffix}`, async () => {
      if (s.reason) return;
      const { tree } = s.fixCandidate!;
      if (w.trialSnapshot(tree) !== s.proofSnapshot) { reject('Worktree changed after the diff check'); return; }
      const proof = await w.verifyFix(context(), trigger(), tree, attempt, failures / total);
      if (!('tree' in proof)) reject(proof.reason);
      else if (w.trialSnapshot(proof.tree) !== s.proofSnapshot) reject('Worktree changed during proof');
      else s.proof = proof;
    });
    step(`run_full_suite${suffix}`, async () => {
      if (!s.proof) return;
      const { tree } = s.proof;
      const intact = () => s.proofSnapshot === w.trialSnapshot(tree) && w.dependenciesIntact(tree);
      const path = join(folder, `full-suite-${attempt}.json`);
      let result = readJson<Run>(path);
      if (!result && intact()) {
        result = await w.runSuite({ runId: `${runId}-full-${attempt}`, commit, seed: flake.batch }, { dir, target: tree.path, command });
        writeJson(path, result);
      }
      const failed = result?.tests.filter((item) => item.status === 'failed').map((item) => item.id) ?? [];
      // Other flakes Scout already found on this commit can still fail here; that's not this fix's fault.
      const ignored = failed.filter((id) => id !== testId && known[id]?.label === 'flaky');
      if (ignored.length) log('gatekeeper', `full suite: ignored known flaky ${ignored.map((id) => JSON.stringify(id)).join(', ')}`);
      if (!result?.valid || failed.length > ignored.length || !intact()) {
        reject('Full suite failed, was invalid, or changed the proved worktree');
        delete s.proof;
      }
    });
    step(`open_draft_pr${suffix}`, () => { if (publish && s.proof) s.draft = w.openDraft(publication()); });
    step(`wait_for_sonarqube${suffix}`, async () => {
      if (!publish || s.proof?.verdict !== 'proved') return;
      s.gate = await w.checkGate(s.proof.tree, s.draft!, log);
      if (s.gate === 'passed' || attempt === 2) return;
      // Persist a rejected draft before spending the second fix attempt; keep the accepted trigger.
      reject(`SonarQube quality gate ${s.gate}`);
    });
    step(attempt === 1 ? 'finish' : 'finish_2', () => {
      if (s.proof?.verdict === 'proved' && !publish) {
        s.outcome = { verdict: 'proved' };
      } else if (s.proof?.verdict === 'inconclusive' && !publish) {
        s.outcome = { verdict: 'needs_human', reason: s.proof.reason };
      } else if (s.proof?.verdict === 'inconclusive') {
        const { url } = w.finishPublication(publication(), s.draft!, 'not checked (proof inconclusive)');
        s.outcome = { verdict: 'needs_human', url, reason: s.proof.reason };
      } else if (s.gate) {
        const { url, gate } = w.finishPublication(publication(), s.draft!, s.gate);
        if (gate === 'passed') s.outcome = { verdict: 'proved', url };
        else if (attempt === 2) s.outcome = { verdict: 'needs_human', url, reason: `SonarQube quality gate ${gate}` };
      }
      if (attempt === 2 && !s.outcome) s.outcome = { verdict: 'needs_human', reason: s.reason, url: s.draft?.url };
    });
  }
  const workflow = defineWorkflow({ id: 'work-flake', name: 'Work flake', steps: nodes }).workflow;
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), onEvent(event) {
    if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
      writeJson(checkpointPath(dir, runId), event.checkpoint);
      afterCheckpoint?.(event.checkpoint);
    }
  } });
  const input = { input: { runId, commit, testId }, drain };
  const result = checkpoint ? await runner.resume(workflow, input, { checkpoint }) : await runner.run(workflow, input);
  if (result.status === 'waiting' && drain?.aborted) return;
  if (result.status !== 'succeeded' || !s.outcome) throw new Error(`work-flake ${result.status} without a terminal outcome`);
  logSkippedPublication();
  return s.outcome;
}
