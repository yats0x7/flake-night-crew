import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import {
  AgentWorkflowRunner, defineWorkflow, inputStep, OmegaRuntime, outputStep, tool, ToolRegistry, toolStep,
} from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { readJson, writeJson } from '../files.ts';
import { git } from '../git.ts';
import type { NightLog } from '../log.ts';
import { BATCH_SIZE, classifyCommit, openResults, runIdFor } from './results.ts';
import { runSuite } from './run-suite.ts';
import type { RunSuiteOptions } from './run-suite.ts';

const workflow = defineWorkflow({
  id: 'scout-round',
  name: 'Scout round',
  steps: [inputStep(), toolStep('run_batch', 'run_batch', { arguments: {} }),
    toolStep('update_stats', 'update_stats', { arguments: {} }),
    outputStep('final', { inputFrom: 'nodes.update_stats.content' })],
}).workflow;

const checkpointPath = (dir: string) => join(dir, 'scout-checkpoint.json');
export function roundCheckpoint(dir: string, batch: number): AgentWorkflowCheckpoint | undefined {
  const checkpoint = readJson<AgentWorkflowCheckpoint>(checkpointPath(dir));
  const input = checkpoint?.state.input;
  return input && typeof input === 'object' && !Array.isArray(input) && input.batch === batch ? checkpoint : undefined;
}

export function currentCommit(target: string): string {
  return git(target, 'rev-parse', '--verify', 'HEAD').trim();
}

type QueuedFlake = { commit: string; testId: string; status: 'open'; attempts: number };
type RoundOptions = RunSuiteOptions & { batch: number; log: NightLog; stopping: () => boolean };

export async function scoutRound(options: RoundOptions): Promise<boolean> {
  const { dir, batch, log, stopping, target } = options;
  const checkpoint = roundCheckpoint(dir, batch);
  const results = openResults(dir);
  const ids = Array.from({ length: BATCH_SIZE }, (_, i) => runIdFor(batch, i + 1));
  const complete = () => ids.every(results.has);
  if (checkpoint?.phase === 'finished' && complete()) return true;

  const tools = new ToolRegistry();
  tools.register(tool({
    name: 'run_batch',
    description: 'Run the next shuffled suite batch',
    inputSchema: {},
    async execute() {
      for (const runId of ids) {
        if (results.has(runId)) continue;
        if (stopping()) break;
        const commit = currentCommit(target);
        const run = await runSuite({ runId, commit, seed: randomInt(1, 2 ** 31) }, options);
        if (currentCommit(target) !== commit) run.valid = false;
        results.append(run);
      }
      const recorded = results.all().filter((run) => ids.includes(run.runId));
      log('scout', `batch ${batch}: ${recorded.length}/${BATCH_SIZE} runs recorded (${recorded.filter((run) => run.valid).length} valid)`);
      return recorded.length;
    },
  }));
  tools.register(tool({
    name: 'update_stats',
    description: 'Classify tests on the current commit',
    inputSchema: {},
    async execute() {
      const commit = currentCommit(target);
      const tests = classifyCommit(results.all(), commit);
      writeJson(join(dir, 'stats.json'), { commit, tests });
      const queuePath = join(dir, 'queue.json');
      const queue = readJson<QueuedFlake[]>(queuePath) ?? [];
      const known = new Set(queue.filter((item) => item.commit === commit).map((item) => item.testId));
      const added: Array<[string, number, number]> = [];
      for (const [testId, { label, failures, runs }] of Object.entries(tests)) {
        if (label !== 'flaky' || known.has(testId)) continue;
        queue.push({ commit, testId, status: 'open', attempts: 0 });
        added.push([testId, failures, runs]);
      }
      writeJson(queuePath, queue);
      for (const [testId, failures, runs] of added) log('scout', `flaky: ${JSON.stringify(testId)} failed ${failures} of ${runs}`);
      return Object.keys(tests).length;
    },
  }));
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    onEvent(event) {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        writeJson(checkpointPath(dir), event.checkpoint);
      }
    },
  });
  const result = checkpoint && checkpoint.phase !== 'finished'
    ? await runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })
    : await runner.run(workflow, { input: { batch } });
  if (result.status !== 'succeeded') throw new Error(`Scout batch ${batch} ${result.status}`);
  return complete();
}
