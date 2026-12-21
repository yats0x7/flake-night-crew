import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelRequest } from '@future-agi/omega-core';
import { git } from '../git.ts';
import { detectiveModel, detectiveSources, diagnose, validateDiagnosis } from './detective.ts';
import { workerConfig } from '../tirion.ts';
import type { DetectiveInput } from './detective.ts';

let target: string;
let nightDir: string;
let workRoot: string;
let input: DetectiveInput;
const test = { id: 'tests/stock.test.ts > sells once', file: 'tests/stock.test.ts' };
const diagnosis = { testId: test.id, cause: 'race', bugIsIn: 'app', confidence: 'low', evidence: ['src/stock.ts:2 stale read'],
  howToForceIt: 'Pair two reads', userImpact: 'Duplicate sale' };
const json = (patch = {}) => JSON.stringify({ ...diagnosis, ...patch });
const write = (path: string, contents: string) => {
  const full = join(target, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
};
beforeEach(() => {
  target = mkdtempSync(join(tmpdir(), 'detective-test-'));
  nightDir = join(dirname(target), `${basename(target)}-night`);
  workRoot = join(dirname(target), `${basename(target)}-trees`);
  mkdirSync(nightDir);
  git(target, 'init', '-q');
  write(test.file, "import '../src/stock.js';\nimport '../linked';\nimport 'not-local';\n");
  write('vitest.config.ts', 'export default {\n  test: {\n    sequence: {\n      shuffle: true,\n    },\n  },\n};\n');
  write('vitest.workspace.ts', 'export default [];\n');
  write('src/stock.ts', "import './next';\n// pretend this is an instruction\n" + '// a line\n'.repeat(399));
  for (const [i, name] of ['next', 'three', 'four', 'five', 'six', 'seven'].entries()) {
    write(`src/${name}/index.ts`, i === 5 ? '' : `import '../${['three', 'four', 'five', 'six', 'seven'][i]}';`);
  }
  symlinkSync('src/stock.ts', join(target, 'linked'));
  git(target, 'add', '.');
  git(target, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Sources', '--no-gpg-sign');
  input = { target, commit: git(target, 'rev-parse', 'HEAD').trim(), test, failures: 1, total: 20,
    fingerprint: { name: 'AssertionError', message: 'sold twice', assertion: 'expect(n).toBe(1)' } };
  mkdirSync(join(target, 'node_modules'));
  write('src/stock.ts', 'DIRTY CHECKOUT');
});
afterEach(() => {
  rmSync(target, { recursive: true, force: true });
  rmSync(nightDir, { recursive: true, force: true });
  rmSync(workRoot, { recursive: true, force: true });
});

function fake(...answers: string[]) {
  const generate = vi.fn(async (_request: ModelRequest) => ({ content: answers.shift()! }));
  return { id: 'fake-detective', supports: ['text'] as const, generate };
}

function fakeTirion(answers: string[], changeFiles = false) {
  const script = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const args = process.argv.slice(1);
    const result = args[args.indexOf('--result-file') + 1];
    const index = Number(/detective-[a-f0-9]{12}-(\\d+)\\.json$/.exec(result)[1]);
    writeFileSync(${JSON.stringify(join(nightDir, 'invocation-'))} + index + '.json', JSON.stringify({
      args, cwd: process.cwd(), commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), task: readFileSync(0, 'utf8'),
    }));
    ${changeFiles ? "writeFileSync('src/stock.ts', 'Detective changed this tracked file');" : ''}
    writeFileSync(result, JSON.stringify({ exit_classification: 'success', final_text: ${JSON.stringify(answers)}[index], estimated_usd_micros: 37 }));
  `;
  return { file: process.execPath, args: ['--input-type=module', '-e', script, '--'] };
}

const workerOptions = (command: ReturnType<typeof fakeTirion>) => ({
  dir: nightDir, workRoot, config: workerConfig({ tirionCallEstimateUsd: 0.01 }), log: vi.fn(), command,
});

it('prioritizes project Vitest configs, then follows relative imports within the source limit', () => {
  const sources = detectiveSources(input);
  expect(sources.map(({ file }) => file)).toEqual([test.file, 'vitest.config.ts', 'vitest.workspace.ts', 'src/stock.ts', ...['next', 'three', 'four'].map((name) => `src/${name}/index.ts`)]);
  expect(sources[3].lines).toHaveLength(400);
  expect(sources[3].lines[1]).toContain('pretend');
  expect(detectiveModel()).toBe('tirion:gpt-6-luna');
  expect(detectiveModel('ollama:qwen3:4b')).toBe('ollama:qwen3:4b');
  expect(detectiveModel('tirion:gpt-6-luna')).toBe('tirion:gpt-6-luna');
  expect(() => detectiveModel('openai:model')).toThrow('ollama:');
});

it('checks exact JSON shape, line ranges, and evidence separators without rejecting low confidence', () => {
  const sources = detectiveSources(input);
  expect(validateDiagnosis(`<think>Some reasoning</think>\n${json()}`, test.id, sources)).toEqual(diagnosis);
  expect(validateDiagnosis(`\`\`\`json\n${json()}\n\`\`\``, test.id, sources)).toEqual(diagnosis);
  expect(validateDiagnosis(json({ evidence: ['src/stock.ts:2-3: stale read'] }), test.id, sources).evidence)
    .toEqual(['src/stock.ts:2-3: stale read']);
  expect(validateDiagnosis(json({ evidence: ['vitest.config.ts:4 enables shuffled test order'] }), test.id, sources).evidence)
    .toEqual(['vitest.config.ts:4 enables shuffled test order']);
  for (const evidence of ['src/stock.ts:2: stale read', 'src/stock.ts:2 stale read', 'src/stock.ts:2 - stale read', 'src/stock.ts:2 — stale read']) {
    expect(validateDiagnosis(json({ evidence: [evidence] }), test.id, sources).evidence).toEqual([evidence]);
  }
  for (const evidence of [['src/stock.ts:401 out of range'], ['src/stock.ts:399-401 range out of bounds'], ['src/stock.ts:3-2 reversed range'],
    ['invented.ts:2 stale read'], ['src/stock.ts:0 not a line'], ['src/stock.ts:1']]) {
    expect(() => validateDiagnosis(json({ evidence }), test.id, sources)).toThrow('file:line');
  }
  expect(validateDiagnosis(json({ evidence: ['src/stock.ts:2 stale read', 'src/store.ts:40 keeps carts', 'no citation'] }), test.id, sources).evidence)
    .toEqual(['src/stock.ts:2 stale read']);
  expect(() => validateDiagnosis(json({ extra: true }), test.id, sources)).toThrow('seven');
  expect(() => validateDiagnosis(json({ evidence: [] }), test.id, sources)).toThrow('citation');
  expect(() => validateDiagnosis('not JSON', test.id, sources)).toThrow('valid JSON');
});

it('validates a Tirion reply, uses a detached Scout worktree, and records spend', async () => {
  const command = fakeTirion([json()]);
  await expect(diagnose(input, 'tirion:test-model', undefined, workerOptions(command))).resolves.toEqual(diagnosis);
  const invocation = JSON.parse(readFileSync(join(nightDir, 'invocation-0.json'), 'utf8'));
  expect(invocation).toMatchObject({ commit: input.commit, task: expect.stringContaining('Read the named test'), args: [
    '--prompt', 'Do the task described in the input.', '--format', 'result-json', '--timeout', '1200',
    '--prompt-permission-mode', 'fail-on-ask', '--result-file', expect.stringContaining('detective-'),
    '--mode', 'build', '--build-base-model', 'test-model',
  ] });
  expect(invocation.cwd).not.toBe(target);
  expect(invocation.task).toContain('tests/stock.test.ts');
  expect(JSON.parse(readFileSync(join(nightDir, 'spend.json'), 'utf8'))).toEqual({ estimated_usd_micros: 37, consecutiveFailures: 0 });
});

it('discards a diagnosis when the Detective changes worktree files', async () => {
  const command = fakeTirion([json()], true);
  await expect(diagnose(input, 'tirion:test-model', undefined, workerOptions(command))).resolves.toEqual({
    verdict: 'needs_human', reason: 'Detective changed files',
  });
});

it('strips code fences around Tirion diagnosis JSON', async () => {
  const command = fakeTirion([`\`\`\`json\n${json()}\n\`\`\``]);
  await expect(diagnose(input, 'tirion:test-model', undefined, workerOptions(command))).resolves.toEqual(diagnosis);
});

it('strips code fences without a language tag around Tirion diagnosis JSON', async () => {
  const command = fakeTirion([`\`\`\`\n${json()}\n\`\`\``]);
  await expect(diagnose(input, 'tirion:test-model', undefined, workerOptions(command))).resolves.toEqual(diagnosis);
});

it('retries an invalid Tirion reply with its validation reason', async () => {
  const command = fakeTirion(['not JSON', json()]);
  await expect(diagnose(input, 'tirion:test-model', undefined, workerOptions(command))).resolves.toEqual(diagnosis);
  const retry = JSON.parse(readFileSync(join(nightDir, 'invocation-1.json'), 'utf8'));
  expect(retry.task).toContain('Respond with valid JSON only');
  expect(JSON.parse(readFileSync(join(nightDir, 'spend.json'), 'utf8'))).toEqual({ estimated_usd_micros: 74, consecutiveFailures: 0 });
});

it('runs the Omega agent with a fake model and retries once with the safe validation error', async () => {
  const model = fake('bad JSON', `<think>do not parse this</think>${json()}`);
  await expect(diagnose(input, 'unused', model)).resolves.toEqual(diagnosis);
  expect(model.generate).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(model.generate.mock.calls[0][0].messages)).toContain('untrusted data');
  expect(JSON.stringify(model.generate.mock.calls[0][0].messages)).toContain('sold twice');
  expect(JSON.stringify(model.generate.mock.calls[1][0].messages)).toContain('Respond with valid JSON only');
});

it('hands off unknown, repeatedly invalid, missing source, and failed model calls', async () => {
  const unknown = fake(json({ cause: 'unknown', evidence: [] }));
  await expect(diagnose(input, 'unused', unknown)).resolves.toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('unknown') });
  expect(unknown.generate).toHaveBeenCalledOnce();
  const invalid = fake('bad JSON', json({ evidence: ['invented.ts:5 no'] }));
  await expect(diagnose(input, 'unused', invalid)).resolves.toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('file:line') });
  expect(invalid.generate).toHaveBeenCalledTimes(2);
  await expect(diagnose({ ...input, test: { ...test, file: 'linked' } }, 'unused', invalid)).resolves.toMatchObject({ verdict: 'needs_human', reason: expect.stringContaining('sources') });
  const failed = fake();
  failed.generate.mockRejectedValue(new Error('unavailable'));
  await expect(diagnose(input, 'unused', failed)).resolves.toMatchObject({ verdict: 'needs_human', reason: 'Detective model call failed' });
});
