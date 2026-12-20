import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentWorkflowRunner, defineWorkflow, inputStep, OmegaRuntime, outputStep, tool, ToolRegistry, toolStep,
} from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';

const here = fileURLToPath(import.meta.url);
const steps = ['step1', 'step2', 'step3'];
const workflow = defineWorkflow({
  id: 'step-zero-resume',
  name: 'Step zero resume',
  steps: [inputStep(), ...steps.map((id) => toolStep(id, id, { arguments: {} })),
    outputStep('final', { inputFrom: 'nodes.step3.content' })],
}).workflow;

function runner(dir: string, crash: boolean) {
  const tools = new ToolRegistry();
  for (const id of steps) {
    tools.register(tool({
      name: id,
      description: `Record entry into ${id}`,
      inputSchema: {},
      async execute() {
        appendFileSync(join(dir, 'entries.log'), `${id}\n`);
        if (crash && id === 'step2') {
          process.on('disconnect', () => process.exit(1));
          process.send!('step2-entered');
          await new Promise<never>(() => {});
        }
        return id;
      },
    }));
  }
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    onEvent(event) {
      if (event.kind !== 'workflow.checkpointed') return;
      assert(event.checkpoint);
      const path = join(dir, 'checkpoint.json');
      writeFileSync(`${path}.tmp`, JSON.stringify(event.checkpoint));
      renameSync(`${path}.tmp`, path);
      const { phase, superstep, completedNodeIds, nextNodeIds } = event.checkpoint;
      appendFileSync(join(dir, 'checkpoints.jsonl'), JSON.stringify({ phase, superstep, completedNodeIds, nextNodeIds }) + '\n');
    },
  });
}

function load(dir: string): AgentWorkflowCheckpoint {
  return JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
}
const entries = (dir: string) => readFileSync(join(dir, 'entries.log'), 'utf8').trimEnd().split('\n');

const artifacts = fileURLToPath(new URL('.artifacts/', import.meta.url));
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function artifactDir(arg: string | undefined): string {
  assert(arg, 'An artifact directory is required');
  const path = resolve(arg);
  const message = 'Artifact directory must be inside checks/.artifacts';
  assert(inside(artifacts, path), message);
  const canonical = realpathSync(path);
  const checks = realpathSync(fileURLToPath(new URL('.', import.meta.url)));
  assert(inside(join(checks, '.artifacts'), canonical), message);
  return canonical;
}

const [, , mode, arg] = process.argv;
if (mode === '--crash') {
  await runner(artifactDir(arg), true).run(workflow, { input: {} });
  throw new Error('Crash child unexpectedly completed');
} else if (mode === '--resume') {
  const dir = artifactDir(arg);
  const checkpoint = load(dir);
  const result = await runner(dir, false).resume(workflow, { input: checkpoint.state.input }, { checkpoint });
  console.log(`Resumed: ${result.status}; output=${JSON.stringify(result.output)}`);
  assert.equal(result.status, 'succeeded');
} else {
  mkdirSync(artifacts, { recursive: true });
  const output = mkdtempSync(join(artifacts, 'omega-'));
  console.log(`Omega evidence: ${output}`);
  const child = fork(here, ['--crash', output]);
  const exited = once(child, 'exit');
  try {
    const [marker] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(30_000) }),
      exited.then(([code, signal]) => { throw new Error(`Exited before step 2: ${code}/${signal}`); }),
    ]);
    assert.equal(marker, 'step2-entered');
    assert(child.kill('SIGKILL'));
    const [code, signal] = await exited;
    console.log(`Crash during step 2: exit=${code}, signal=${signal}`);
    assert.equal(code, null);
    assert.equal(signal, 'SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  const saved = load(output);
  console.log(`Saved: ${saved.phase} #${saved.superstep}; completed=${saved.completedNodeIds}; next=${saved.nextNodeIds}`);
  assert.equal(saved.phase, 'after_superstep');
  assert(saved.completedNodeIds.includes('step1'));
  assert.deepEqual(saved.nextNodeIds, ['step2']);
  assert.deepEqual(entries(output), ['step1', 'step2']);
  writeFileSync(join(output, 'before-resume.json'), JSON.stringify(saved));
  const resumed = spawnSync(process.execPath, [here, '--resume', output], { stdio: 'inherit', timeout: 30_000 });
  if (resumed.error) throw resumed.error;
  assert.equal(resumed.status, 0, `Resume child exited: ${resumed.status}/${resumed.signal}`);
  const calls = entries(output);
  console.log(`Tool entries: ${calls.join(', ')}`);
  assert.deepEqual(calls, ['step1', 'step2', 'step2', 'step3']);
}
