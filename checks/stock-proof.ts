import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const artifacts = join(here, '.artifacts');
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(join(artifacts, 'race-'));
console.log(`Race evidence: ${dir}`);
const root = join(dir, 'fixture');
mkdirSync(root);
cpSync(join(here, 'stock'), join(root, 'stock'), { recursive: true });
const vitest = join(here, 'node_modules/vitest/vitest.mjs');
const testName = 'sells the last item once';
const parallelism = 4;

type Trial = { failure?: { name: string; message: string; assertion: string }; markers: string };

type Trigger = 'none' | 'off' | 'on';

async function trial(phaseDir: string, index: number, trigger: Trigger): Promise<Trial> {
  const path = join(phaseDir, String(index + 1));
  mkdirSync(path);
  const markersPath = join(path, 'markers.log');
  const evidencePath = join(path, 'evidence.json');
  const reportPath = join(path, 'vitest.json');
  const stdout = openSync(join(path, 'stdout.log'), 'w');
  const stderr = openSync(join(path, 'stderr.log'), 'w');
  let child;
  try {
    child = spawn(process.execPath, [vitest, 'run', '--config', join(here, 'vitest.config.ts'),
      '--root', root, '--outputFile', reportPath], {
      stdio: ['ignore', stdout, stderr], timeout: 30_000, killSignal: 'SIGKILL',
      env: {
        ...process.env, TRIGGER: trigger === 'on' ? 'on' : 'off',
        RACE_LOAD_TRIGGER: trigger === 'none' ? 'no' : 'yes', RACE_CACHE: join(path, 'cache'),
        RACE_MARKERS: markersPath, RACE_EVIDENCE: evidencePath,
      },
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const [code, signal] = await once(child, 'close');
  writeFileSync(join(path, 'exit.json'), JSON.stringify({ code, signal }));
  assert.equal(signal, null, `Vitest died by ${signal}`);
  assert(existsSync(reportPath), `Missing Vitest JSON (exit ${code}): ${readFileSync(join(path, 'stderr.log'), 'utf8').trim()}`);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  assert.equal(report.numTotalTests, 1);
  const [test] = evidence.tests;
  assert.equal(evidence.tests.length, 1);
  assert.deepEqual(evidence.unhandledErrors, []);
  assert.equal(test.name, testName);
  const markers = existsSync(markersPath) ? readFileSync(markersPath, 'utf8').trimEnd() : '';
  if (test.state === 'passed') {
    assert.equal(code, 0);
    assert.equal(report.numPassedTests, 1);
    return { markers };
  }
  assert.equal(test.state, 'failed');
  assert.equal(code, 1);
  assert.equal(report.numFailedTests, 1);
  const [error] = test.errors;
  assert.equal(test.errors.length, 1);
  assert.equal(error.name, 'AssertionError');
  const frame = /stock\.test\.ts:(\d+):\d+/.exec(error.stack ?? '');
  assert(frame, 'No assertion location in Vitest stack');
  const assertion = readFileSync(join(root, 'stock/stock.test.ts'), 'utf8').split('\n')[Number(frame[1]) - 1]?.trim();
  assert(assertion?.endsWith('.toHaveLength(1);'), `Unexpected assertion: ${assertion}`);
  return { failure: { name: error.name, message: error.message, assertion }, markers };
}

async function phase(name: string, count: number, trigger: Trigger = 'none') {
  const phaseDir = join(dir, name);
  mkdirSync(phaseDir);
  const trials: Trial[] = [];
  const errors: string[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: parallelism }, async () => {
    while (next < count) {
      const index = next++;
      try {
        trials[index] = await trial(phaseDir, index, trigger);
      } catch (error) {
        const message = `${name}/${index + 1}: ${String(error)}`;
        errors.push(message);
        writeFileSync(join(phaseDir, String(index + 1), 'error.log'), message);
      }
    }
  }));
  assert.equal(errors.length, 0, `${errors.length}/${count} invalid trials; first: ${errors[0]}`);
  const failures = trials.filter(({ failure }) => failure).length;
  console.log(`${name}: ${count - failures}/${count} passed, ${failures}/${count} failed`);
  return { trials, failures };
}

function snapshot() {
  return Object.fromEntries(readdirSync(root, { encoding: 'utf8', recursive: true }).sort((a, b) => a.localeCompare(b))
    .filter((path) => statSync(join(root, path)).isFile())
    .map((path) => [path, readFileSync(join(root, path))]));
}

const original = snapshot();
const baseline = await phase('baseline', 100);
assert(baseline.failures > 0 && baseline.failures < 100, 'Baseline must pass and fail');
const fingerprint = baseline.trials.find(({ failure }) => failure)?.failure;
assert(baseline.trials.every(({ failure, markers }) => !markers && (!failure || JSON.stringify(failure) === JSON.stringify(fingerprint))));
console.log(`Baseline failure: ${JSON.stringify(fingerprint)}`);

const triggerFile = 'repro/stock/trigger.ts';
mkdirSync(join(root, 'repro/stock'), { recursive: true });
copyFileSync(join(here, triggerFile), join(root, triggerFile));
const reproduced = { ...original, [triggerFile]: readFileSync(join(here, triggerFile)) };
const forced = await phase('unfixed-on', 20, 'on');
const control = await phase('unfixed-off', 20, 'off');
assert.deepEqual(snapshot(), reproduced, 'Only the trigger may be added for reproduction');
assert.equal(forced.failures, 20);
for (const run of forced.trials) {
  assert.deepEqual(run.failure, fingerprint);
  assert.equal(run.markers, 'armed\npaired');
}
assert(control.failures < 20);
assert(control.trials.every(({ markers }) => !markers));
console.log('Reproduction: matching assertion and paired trigger in every forced trial; only trigger added');

const fixed = join(here, 'fixtures/stock.fixed.ts');
copyFileSync(fixed, join(root, 'stock/stock.ts'));
const verified = await phase('fixed-on', 20, 'on');
const p = baseline.failures / 100;
const count = Math.min(300, Math.max(30, Math.ceil(Math.log(0.05) / Math.log1p(-p))));
const normal = await phase('fixed-off', count);
assert.deepEqual(snapshot(), { ...reproduced, 'stock/stock.ts': readFileSync(fixed) }, 'Only stock.ts may change for the fix');
assert.equal(verified.failures, 0);
assert(verified.trials.every(({ markers }) => markers === 'armed\ndeadline\nlate'));
assert.equal(normal.failures, 0);
assert(normal.trials.every(({ markers }) => !markers));
console.log('Fix: second read arrived after the 200 ms deadline in every forced trial; test and trigger unchanged');
