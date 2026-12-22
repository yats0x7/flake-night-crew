import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { childEnv } from '../git.ts';
import { selectTest } from '../proof/trials.ts';
import { jest, namePattern, readReport } from './jest.ts';
import type { Invocation } from './types.ts';

const fixture = fileURLToPath(new URL('./jest/fixtures/race-trigger', import.meta.url));
const demo = '/Users/yatharth/night-shop-jest';
const hasDemo = existsSync(join(demo, 'node_modules/jest/bin/jest.js'));
let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'jest-adapter-')));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/store.js'), 'module.exports = {};\n');
  writeFileSync(join(dir, 'src/store.test.js'), '\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('readReport', () => {
  const assertion = (title: string, status: string, failureMessages: string[] = []) => ({ ancestorTitles: ['shop'], title, status, failureMessages });
  const report = (assertions: ReturnType<typeof assertion>[], overrides: object = {}) => ({
    success: !assertions.some((a) => a.status === 'failed'), wasInterrupted: false,
    numTotalTests: assertions.length,
    numPassedTests: assertions.filter((a) => a.status === 'passed').length,
    numFailedTests: assertions.filter((a) => a.status === 'failed').length,
    numPendingTests: assertions.filter((a) => a.status === 'pending').length,
    numTodoTests: assertions.filter((a) => a.status === 'todo').length,
    numTotalTestSuites: 1, numRuntimeErrorTestSuites: 0,
    testResults: [{
      name: join(dir, 'src/store.test.js'), message: '',
      status: assertions.some((a) => a.status === 'failed') ? 'failed' : 'passed', assertionResults: assertions,
    }],
    ...overrides,
  });

  it('reads passing, skipped and duplicate tests', () => {
    expect(readReport(dir, report([assertion('a', 'passed'), assertion('a', 'passed'), assertion('b', 'pending')]), 0)).toEqual([
      { id: 'src/store.test.js > shop > a', status: 'passed' },
      { id: 'src/store.test.js > shop > a (#2)', status: 'passed' },
      { id: 'src/store.test.js > shop > b', status: 'pending' },
    ]);
  });

  it('keeps the failing assertion line', () => {
    const file = join(dir, 'src/store.test.js');
    writeFileSync(file, "it('a', () => {\n  expect(1).toBe(2);\n});\n");
    const message = `Error: expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1\n    at Object.toBe (${file}:2:13)\n    at run (/x/node_modules/jest-circus/build/a.js:1:1)`;
    expect(readReport(dir, report([assertion('a', 'failed', [message])]), 1)).toEqual([{
      id: 'src/store.test.js > shop > a', status: 'failed',
      error: { name: 'Error', message: 'expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1', assertion: 'expect(1).toBe(2);' },
    }]);
  });

  it('accepts a focused suite from a --testNamePattern run', () => {
    const value = report([assertion('a', 'passed'), assertion('b', 'pending')]);
    value.testResults[0].status = 'focused';
    expect(readReport(dir, value, 0)).toHaveLength(2);
  });

  it.each([
    ['a crashed suite', { numRuntimeErrorTestSuites: 1 }],
    ['an interrupted run', { wasInterrupted: true }],
    ['mismatched totals', { numTotalTests: 3 }],
    ['mismatched passes', { numPassedTests: 0 }],
    ['a missing suite', { numTotalTestSuites: 2 }],
    ['a wrong success flag', { success: false }],
  ])('rejects %s', (_, overrides) => {
    expect(readReport(dir, report([assertion('a', 'passed'), assertion('b', 'passed')], overrides), 0)).toBeUndefined();
  });

  it('rejects a failed suite with no failed test', () => {
    const value = report([assertion('a', 'passed')], { success: false });
    value.testResults[0].status = 'failed';
    value.testResults[0].message = 'Test suite failed to run';
    expect(readReport(dir, value, 1)).toBeUndefined();
  });

  it('rejects an exit code that disagrees with the results', () => {
    expect(readReport(dir, report([assertion('a', 'passed')]), 1)).toBeUndefined();
    expect(readReport(dir, report([assertion('a', 'failed', ['Error: x\n    at y'])]), 0)).toBeUndefined();
  });

  it('rejects a failure without a message and an unknown status', () => {
    expect(readReport(dir, report([assertion('a', 'failed')]), 1)).toBeUndefined();
    expect(readReport(dir, report([assertion('a', 'weird')], { numPassedTests: 0 }), 0)).toBeUndefined();
  });

  it('returns undefined from read() when the report is missing or broken', () => {
    expect(jest.read(dir, dir, 0)).toBeUndefined();
    writeFileSync(join(dir, 'report.json'), '{');
    expect(jest.read(dir, dir, 0)).toBeUndefined();
  });
});

describe('namePattern', () => {
  it('anchors and escapes the title path', () => {
    const test = selectTest('src/a.test.js > shop (v2) > costs $5 > total');
    const pattern = new RegExp(namePattern(test), 'i');
    expect(pattern.test('shop (v2) costs $5 total')).toBe(true);
    expect(pattern.test('shop (v2) costs $5 total twice')).toBe(false);
  });

  it('drops the duplicate suffix', () => {
    expect(namePattern(selectTest('src/a.test.js > a > b (#2)'))).toBe('^a(?: | > )b$');
  });
});

describe('validateTrigger', () => {
  const id = 'race';
  const files = (entries: Record<string, string>) => new Map(Object.entries(entries)
    .map(([path, text]) => [`repro/${id}/${path}`, `33188:${Buffer.from(text).toString('base64')}`]));
  const check = (text: string, extra: Record<string, string> = {}) => jest.validateTrigger(dir, id, files({ 'setup.js': text, ...extra }));

  it('accepts the race fixture', () => {
    expect(() => check(readFileSync(join(fixture, 'setup.js'), 'utf8'))).not.toThrow();
  });

  it('accepts a sequencer and helpers in the same folder', () => {
    expect(() => check("const helper = require('./helper');\nconst { setTimeout: wait } = require('node:timers/promises');\n", {
      'helper.js': "module.exports = { on: process.env.DETERMINISTIC === 'on' };\n",
      'sequencer.js': "const Sequencer = require('@jest/test-sequencer').default;\nmodule.exports = class extends Sequencer {};\n",
    })).not.toThrow();
  });

  it('accepts appending through a const alias and jest.mock of a src file', () => {
    expect(() => check("const { appendFileSync } = require('fs');\nconst log = process.env.SCHEDULE_LOG;\nappendFileSync(log, 'fired\\n');\njest.mock('../../src/store', () => ({}));\n")).not.toThrow();
  });

  it.each([
    ["require('child_process');", 'unsupported runtime import child_process'],
    ["require('../../package.json');", 'unsupported runtime import'],
    ["require('./missing');", 'unsupported runtime import'],
    ["const name = 'x';\nrequire(name);", 'one string literal'],
    ["require.resolve('path');", 'one string literal'],
    ["import('path');", 'dynamic code loading'],
    ["eval('1');", 'dynamic code loading'],
    ["new Function('return 1');", 'dynamic code loading'],
    ['globalThis.x = 1;', 'global access'],
    ["Reflect.get({}, 'x');", 'global access'],
    ["module.require('child_process');", 'module access'],
    ['({}).constructor;', 'constructor access'],
    ["const key = 'x';\n({})[key];", 'computed property access'],
    ['process.exit(1);', 'process access'],
    ['process.env.HOME;', 'process access'],
    ["process.env.DETERMINISTIC = 'on';", 'read-only'],
    ["const { writeFileSync } = require('node:fs');", 'only append'],
    ["const fs = require('node:fs');", 'name an append operation'],
    ["const { appendFileSync } = require('node:fs');\nappendFileSync('/tmp/x', 'fired');", 'only append to SCHEDULE_LOG'],
    ["const { appendFileSync } = require('node:fs');\nappendFileSync(process.env.SCHEDULE_LOG, 'x', { flag: 'w' });", 'without write options'],
    ["const { appendFileSync } = require('node:fs');\nconst write = appendFileSync;", 'called directly'],
    ['jest.retryTimes(3);', 'jest.retryTimes is not allowed'],
    ["jest.mock('child_process');", 'module mocks must target project src files'],
    ["jest.requireActual('../../package.json');", 'module mocks must target project src files'],
    ["export * from '../../src/store';", 're-exports'],
  ])('rejects %s', (text, reason) => {
    expect(() => check(text)).toThrow(reason);
  });

  it('keeps the error shape and rejects non JavaScript files', () => {
    expect(() => check('', { 'notes.ts': '' })).toThrow(`Deterministic setup repro/${id}/notes.ts: only JavaScript source`);
  });
});

describe('diffPolicy', () => {
  const before = "it('sells once', async () => {\n  expect(await sell()).toBe(1);\n});\n";
  it.each([
    ["it('sells once', async () => {\n  await sell();\n});\n", 'removes an assertion'],
    ["it.skip('sells once', async () => {\n  expect(await sell()).toBe(1);\n});\n", 'skips or filters a test'],
    ["test.concurrent.skip('sells once', async () => {\n  expect(await sell()).toBe(1);\n});\n", 'deletes or renames a test'],
    ["it.failing('sells once', async () => {\n  expect(await sell()).toBe(1);\n});\n", 'skips or filters a test'],
    [`jest.retryTimes(3);\n${before}`, 'adds a test retry setting or helper'],
    [`jest.setTimeout(60000);\n${before}`, 'raises a timeout'],
    ["it('sells once', async () => {\n  await sleep(50);\n  expect(await sell()).toBe(1);\n});\n", 'adds a sleep or timer'],
    ['', 'deletes or renames a test'],
  ])('flags %j', (after, reason) => {
    expect(jest.diffPolicy('src/shop.test.js', before, after)).toBe(reason);
  });

  it('allows an app fix', () => {
    expect(jest.diffPolicy('src/shop.js', 'const a = 1;\n', 'const a = 2;\n')).toBeUndefined();
  });
});

describe('paths', () => {
  it('classifies files', () => {
    expect(jest.protectedFile('jest.config.js')).toBe(true);
    expect(jest.protectedFile('babel.config.cjs')).toBe(true);
    expect(jest.protectedFile('src/shop.js')).toBe(false);
    expect(jest.configFile('jest.config.ts')).toBe(true);
    expect(jest.testFile('src/shop.test.js')).toBe(true);
    expect(jest.sourceFile('src/shop.cjs')).toBe(true);
  });

  it('lists relative imports and requires', () => {
    const found = jest.imports('src/orders.test.js', "const { Shop } = require('./shop');\nimport x from '../lib/x.js';\nrequire('jest');\n");
    expect(found).toEqual(expect.arrayContaining(['src/shop', 'src/shop.js', 'src/shop/index.js', 'lib/x.js', 'lib/x.ts']));
    expect(found.some((path) => path.includes('jest'))).toBe(false);
  });

  it('builds a single line rerun command', () => {
    const command = jest.rerun(selectTest("src/orders.test.js > checkout > sells the last item only once"), 'race');
    expect(command).toContain("--runTestsByPath './src/orders.test.js'");
    expect(command).toContain("--setupFilesAfterEnv './repro/race/setup.js'");
    expect(command).not.toContain('\n');
  });
});

describe.skipIf(!hasDemo)('against the demo repo', () => {
  const run = (cwd: string, invocation: Invocation) => spawnSync(invocation.file, invocation.args, {
    cwd, env: { ...childEnv(), ...invocation.env }, stdio: 'ignore',
  }).status ?? -1;

  it('runs the shuffled suite without leaving files behind', () => {
    const scratch = join(dir, 'scratch');
    mkdirSync(scratch);
    const code = run(demo, jest.suite(demo, 1234, scratch));
    const tests = jest.read(demo, scratch, code);
    expect(tests?.length).toBe(18);
    expect(tests?.map((test) => test.id)).toContain('src/orders.test.js > checkout > sells the last item only once');
    const status = spawnSync('/usr/bin/git', ['status', '--porcelain', '--ignored'], { cwd: demo, encoding: 'utf8' }).stdout;
    expect(status.trim()).toBe('!! node_modules/');
  }, 60_000);

  it('runs one test with the race trigger on', () => {
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    for (const name of ['src', 'jest.config.js', 'package.json']) cpSync(join(demo, name), join(tree, name), { recursive: true });
    symlinkSync(join(demo, 'node_modules'), join(tree, 'node_modules'));
    cpSync(fixture, join(tree, 'repro/race'), { recursive: true });
    const scratch = join(dir, 'scratch');
    mkdirSync(scratch);
    const markers = join(scratch, 'markers.log');
    const test = selectTest('src/orders.test.js > checkout > sells the last item only once');
    const invocation = jest.trial(tree, test, scratch, { id: 'race', mode: 'on', markers });
    const code = run(tree, { ...invocation, env: { ...invocation.env, DETERMINISTIC: 'on', SCHEDULE_LOG: markers } });
    const result = jest.read(tree, scratch, code)?.find(({ id }) => id === test.id);
    expect(result?.status).toBe('failed');
    expect(result?.error?.assertion).toBe("expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);");
    expect(readFileSync(markers, 'utf8')).toBe('armed\npaired\n');
  }, 60_000);
});
