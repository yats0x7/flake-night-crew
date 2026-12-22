import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { childEnv, git } from '../git.ts';
import { triggerFiles } from '../proof/trigger-files.ts';
import { selectTest } from '../proof/trials.ts';
import { detectFramework } from './index.ts';
import { pytest } from './pytest.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pytest-adapter-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('read', () => {
  const failure = { name: 'AssertionError', message: 'assert 2 == 1', assertion: 'assert total == 1' };
  const report = (overrides: object = {}) => ({
    exitstatus: 1, rootdir: dir, interrupted: false, collectionErrors: [], collected: 3,
    tests: [
      { nodeid: 'tests/test_cart.py::TestCart::test_empty', outcome: 'passed', error: null },
      { nodeid: 'tests/test_cart.py::test_qty[0]', outcome: 'skipped', error: null },
      { nodeid: 'tests/test_shop.py::test_race', outcome: 'failed', error: failure },
    ],
    ...overrides,
  });
  const read = (value: object | undefined, code: number) => {
    if (value) writeFileSync(join(dir, 'pytest.json'), JSON.stringify(value));
    return pytest.read(dir, dir, code);
  };

  it('maps node ids and keeps the fingerprint', () => {
    expect(read(report(), 1)).toEqual([
      { id: 'tests/test_cart.py > TestCart > test_empty', status: 'passed' },
      { id: 'tests/test_cart.py > test_qty[0]', status: 'skipped' },
      { id: 'tests/test_shop.py > test_race', status: 'failed', error: failure },
    ]);
  });

  it('reads a passing run', () => {
    const tests = report({ exitstatus: 0, collected: 1 }).tests.slice(0, 1);
    expect(read({ ...report({ exitstatus: 0, collected: 1 }), tests }, 0)).toHaveLength(1);
  });

  it('rejects a missing report from a crashed run', () => {
    expect(read(undefined, 1)).toBeUndefined();
    writeFileSync(join(dir, 'pytest.json'), '{"exitstatus": 1, "tests": [');
    expect(pytest.read(dir, dir, 1)).toBeUndefined();
  });

  it.each([
    ['exit code differs', report({ exitstatus: 2 }), 1],
    ['no tests collected', report({ exitstatus: 5, tests: [], collected: 0 }), 5],
    ['collection error', report({ collectionErrors: ['tests/test_bad.py'] }), 1],
    ['interrupted', report({ interrupted: true }), 1],
    ['count mismatch', report({ collected: 4 }), 1],
    ['other rootdir', report({ rootdir: tmpdir() }), 1],
    ['failed exit without a failure', report({ tests: report().tests.slice(0, 2), collected: 2 }), 1],
    ['clean exit with a failure', report({ exitstatus: 0 }), 0],
    ['failure without a fingerprint', report({ tests: [{ nodeid: 'tests/a.py::t', outcome: 'failed', error: null }], collected: 1 }), 1],
    ['test that never finished', report({ tests: [{ nodeid: 'tests/a.py::t', outcome: null, error: null }], collected: 1 }), 1],
    ['duplicate ids', report({ tests: [...report().tests, report().tests[2]], collected: 4 }), 1],
    ['only skipped tests', report({ exitstatus: 0, tests: [report().tests[1]], collected: 1 }), 0],
    ['path outside the repo', report({ tests: [{ nodeid: '../x.py::t', outcome: 'failed', error: failure }], collected: 1 }), 1],
  ])('rejects %s', (_, value, code) => {
    expect(read(value, code)).toBeUndefined();
  });
});

describe('validateTrigger', () => {
  const id = 'test';
  const fixture = fileURLToPath(new URL('./pytest/fixtures/race-trigger', import.meta.url));
  const write = (text: string, name = 'trigger.py') => writeFileSync(join(dir, 'repro', id, name), text);
  const gated = (body: string, head = 'import os\n') => `${head}\nif os.environ.get("DETERMINISTIC") == "on":\n${body.split('\n').map((line) => `    ${line}`).join('\n')}\n`;
  beforeEach(() => {
    writeFileSync(join(dir, 'pyproject.toml'), '[tool.pytest.ini_options]\n');
    mkdirSync(join(dir, 'shop'));
    writeFileSync(join(dir, 'shop', '__init__.py'), '');
    mkdirSync(join(dir, 'repro', id), { recursive: true });
  });

  it('is the detected adapter for a Python project', () => {
    expect(detectFramework(dir)).toBe('pytest');
  });

  it('accepts the race fixture', () => {
    cpSync(fixture, join(dir, 'repro', 'race'), { recursive: true });
    expect([...triggerFiles(dir, 'race').keys()]).toEqual(['repro/race/trigger.py']);
  });

  it('accepts clock patching and helpers in the same folder', () => {
    write('import time\n\ndef frozen():\n    return 1_000.0\n', 'clock.py');
    write(gated(`from unittest import mock\nimport clock\nLOG = os.getenv("SCHEDULE_LOG")\nmock.patch("time.time", clock.frozen).start()\n@pytest.fixture(autouse=True)\ndef order(monkeypatch):\n    monkeypatch.setattr("shop.cart.now", lambda: 0)\n    with open(LOG, "a") as log:\n        log.write("fired\\n")`, 'import os\nimport pytest\n'));
    expect(triggerFiles(dir, id).size).toBe(2);
  });

  it('requires the entry file', () => {
    write('', 'helper.py');
    expect(() => triggerFiles(dir, id)).toThrow('Missing trigger trigger.py');
  });

  it.each([
    ['non Python files', 'notes.txt', 'x', /only Python source/],
    ['syntax errors', 'trigger.py', 'def (', /not valid Python/],
    ['subprocess', 'trigger.py', gated('import subprocess'), /unsupported import subprocess/],
    ['sys', 'trigger.py', gated('import sys\nsys.modules["shop"] = None'), /unsupported import sys/],
    ['importlib', 'trigger.py', gated('import importlib'), /unsupported import importlib/],
    ['socket', 'trigger.py', gated('from socket import socket'), /unsupported import socket/],
    ['relative imports', 'trigger.py', gated('from . import helper'), /relative imports/],
    ['other os calls', 'trigger.py', gated('os.listdir(".")'), /os access is limited/],
    ['other env vars', 'trigger.py', gated('home = os.environ.get("HOME")'), /os access is limited/],
    ['env writes', 'trigger.py', gated('os.environ["DETERMINISTIC"] = "off"'), /os access is limited/],
    ['os aliases', 'trigger.py', 'import os as o\n', /os may not be renamed/],
    ['exec', 'trigger.py', gated('exec("1")'), /exec is not allowed/],
    ['eval', 'trigger.py', gated('eval("1")'), /eval is not allowed/],
    ['compile', 'trigger.py', gated('compile("1", "x", "eval")'), /compile is not allowed/],
    ['__import__', 'trigger.py', gated('__import__("os")'), /__import__ is not allowed/],
    ['globals', 'trigger.py', gated('globals()["x"] = 1'), /globals is not allowed/],
    ['dunder attributes', 'trigger.py', gated('x = ().__class__'), /attribute __class__/],
    ['frame access', 'trigger.py', gated('import functools\nx = functools.partial.f_globals'), /attribute f_globals/],
    ['computed getattr', 'trigger.py', gated('name = "x"\ngetattr(os, name)'), /literal attribute name/],
    ['dunder getattr', 'trigger.py', gated('import time\ngetattr(time, "__loader__")'), /literal attribute name/],
    ['writes to other files', 'trigger.py', gated('open("/tmp/x", "a")'), /append to SCHEDULE_LOG/],
    ['write mode', 'trigger.py', gated('open(os.environ.get("SCHEDULE_LOG"), "w")'), /append to SCHEDULE_LOG/],
    ['reassigned log path', 'trigger.py', gated('LOG = os.environ.get("SCHEDULE_LOG")\nLOG = "/tmp/x"\nopen(LOG, "a")'), /append to SCHEDULE_LOG/],
    ['open passed around', 'trigger.py', gated('writer = open'), /open must be called directly/],
    ['setenv', 'trigger.py', gated('import pytest\n@pytest.fixture(autouse=True)\ndef env(monkeypatch):\n    monkeypatch.setenv("TZ", "UTC")'), /setenv is not allowed/],
    ['patch targets outside the allow-list', 'trigger.py', gated('from unittest import mock\nmock.patch("os.system").start()'), /patch target os.system/],
    ['patch.dict on the environment', 'trigger.py', gated('from unittest import mock\nmock.patch.dict("os.environ", {}).start()'), /patch target os.environ/],
    ['pytest_plugins', 'trigger.py', gated('pytest_plugins = ["evil"]'), /pytest_plugins may not be assigned/],
    ['pytest.main', 'trigger.py', gated('import pytest\npytest.main([])'), /main is not allowed/],
    ['importorskip', 'trigger.py', gated('import pytest\npytest.importorskip("os")'), /importorskip is not allowed/],
    ['ungated hooks', 'trigger.py', 'def pytest_collection_modifyitems(items):\n    items.reverse()\n', /inside the DETERMINISTIC gate/],
    ['ungated fixtures', 'trigger.py', 'import pytest\n@pytest.fixture(autouse=True)\ndef x():\n    pass\n', /inside the DETERMINISTIC gate/],
    ['ungated patching', 'trigger.py', 'import time\ntime.time = lambda: 0\n', /module level code must run only inside/],
    ['a gate that runs when off', 'trigger.py', 'import os\nif os.environ.get("DETERMINISTIC") != "on":\n    pass\n', /module level code must run only inside/],
    ['an else branch', 'trigger.py', 'import os\nimport time\nif os.environ.get("DETERMINISTIC") == "on":\n    pass\nelse:\n    time.time = lambda: 0\n', /module level code must run only inside/],
    ['a bare DETERMINISTIC read', 'trigger.py', gated('mode = os.environ.get("DETERMINISTIC")'), /compared with a string literal/],
    ['unknown packages', 'trigger.py', gated('import requests'), /unsupported import requests/],
  ])('rejects %s', (_, name, text, message) => {
    write('import os\n');
    write(text, name);
    expect(() => triggerFiles(dir, id)).toThrow(new RegExp(`^Deterministic setup repro/test/.*${message.source}`));
  });
});

describe('diffPolicy', () => {
  const test = `import pytest
import time

def test_total():
    assert total() == 3
    with pytest.raises(ValueError):
        total(-1)

class TestCart:
    def test_empty(self):
        assert cart() == []
`;
  it.each([
    ['renamed test', test.replace('test_total', 'test_sum'), 'deletes or renames a test'],
    ['deleted class', test.replace(/class TestCart[^]*/, ''), 'deletes or renames a test'],
    ['skip marker', test.replace('def test_total', '@pytest.mark.skip\ndef test_total'), 'skips or filters a test'],
    ['skipif marker', test.replace('def test_total', '@pytest.mark.skipif(True, reason="x")\ndef test_total'), 'skips or filters a test'],
    ['xfail marker', test.replace('def test_total', '@pytest.mark.xfail\ndef test_total'), 'skips or filters a test'],
    ['skip call', test.replace('    assert total() == 3', '    pytest.skip("later")\n    assert total() == 3'), 'skips or filters a test'],
    ['removed assert', test.replace('    assert total() == 3\n', '    total()\n'), 'removes an assertion'],
    ['removed raises', test.replace('    with pytest.raises(ValueError):\n        total(-1)\n', ''), 'removes an assertion'],
    ['flaky marker', test.replace('def test_total', '@pytest.mark.flaky(reruns=3)\ndef test_total'), 'adds a test retry setting or helper'],
    ['retry decorator', test.replace('def test_total', '@retry\ndef test_total'), 'adds a test retry setting or helper'],
    ['timeout marker', test.replace('def test_total', '@pytest.mark.timeout(30)\ndef test_total'), 'raises a timeout'],
    ['sleep', test.replace('    assert total() == 3', '    time.sleep(0.1)\n    assert total() == 3'), 'adds a sleep or timer'],
  ])('flags a %s', (_, after, reason) => {
    expect(pytest.diffPolicy('tests/test_cart.py', test, after)).toBe(reason);
  });

  it('flags a deleted test file', () => {
    expect(pytest.diffPolicy('tests/test_cart.py', test, '')).toBe('deletes or renames a test');
  });

  it('flags a raised timeout and proof env in app code', () => {
    const app = 'def wait(event):\n    return event.wait(timeout=1)\n';
    expect(pytest.diffPolicy('shop/store.py', app, app.replace('timeout=1', 'timeout=5'))).toBe('raises a timeout');
    expect(pytest.diffPolicy('shop/store.py', app, app.replace('timeout=1', 'timeout=None'))).toBe('raises a timeout');
    expect(pytest.diffPolicy('shop/store.py', app, `import os\n${app}DEBUG = os.environ.get("DETERMINISTIC")\n`)).toBe('reads a proof-only environment variable');
  });

  it('allows a lock around the race', () => {
    const before = 'class Shop:\n    def checkout(self):\n        return self._checkout()\n';
    const after = 'import threading\n\nclass Shop:\n    lock = threading.Lock()\n\n    def checkout(self):\n        with self.lock:\n            return self._checkout()\n';
    expect(pytest.diffPolicy('shop/checkout.py', before, after)).toBeUndefined();
    expect(pytest.diffPolicy('tests/test_cart.py', test, test.replace('== 3', '== 3, "total"'))).toBeUndefined();
    expect(pytest.diffPolicy('README.md', 'a', '')).toBeUndefined();
  });
});

describe('paths and commands', () => {
  it('classifies files', () => {
    expect(['tests/helpers.py', 'shop/test_cart.py', 'shop/cart_test.py', 'conftest.py', 'test/x.py'].every(pytest.testFile)).toBe(true);
    expect(pytest.testFile('shop/cart.py')).toBe(false);
    expect(pytest.sourceFile('shop/cart.py') && !pytest.sourceFile('shop/cart.ts')).toBe(true);
    expect(['pyproject.toml', 'requirements-dev.txt', 'sub/setup.py', 'Pipfile.lock', 'uv.lock', 'noxfile.py', 'tox.ini'].every(pytest.protectedFile)).toBe(true);
    expect(pytest.protectedFile('shop/setup_cart.py')).toBe(false);
    expect(['pyproject.toml', 'pytest.ini', 'tests/conftest.py', 'setup.cfg'].every(pytest.configFile)).toBe(true);
    expect(pytest.configFile('sub/pyproject.toml')).toBe(false);
  });

  it('resolves imports to repo paths', () => {
    const text = 'import shop.cart\nimport os, json as j\nfrom shop.checkout import Shop, ShopError\nfrom . import util\nfrom ..lib import thing as t\n';
    const found = pytest.imports('tests/unit/test_cart.py', text);
    expect(found).toEqual(expect.arrayContaining(['shop/cart.py', 'shop/cart/__init__.py', 'src/shop/cart.py', 'shop/checkout.py',
      'shop/checkout/Shop.py', 'os.py', 'tests/unit/util.py', 'tests/lib.py', 'tests/lib/thing.py']));
  });

  it('builds trial and rerun commands from the Scout id', () => {
    const test = selectTest('tests/test_cart.py > TestGuestCart > test_rejects[0]');
    expect(test.file).toBe('tests/test_cart.py');
    expect(pytest.rerun(test, 'abc123')).toBe(`DETERMINISTIC=on SCHEDULE_LOG="$(mktemp)" PYTHONPATH=repro/abc123 PYTHONDONTWRITEBYTECODE=1 .venv/bin/python -m pytest -p no:cacheprovider -p trigger 'tests/test_cart.py::TestGuestCart::test_rejects[0]'`);
  });

  it('refuses a checkout without a virtualenv', () => {
    git(dir, 'init', '-q');
    expect(() => pytest.suite(dir, 1, dir)).toThrow(/No Python virtualenv/);
  });
});

const demo = '/Users/yatharth/night-shop-pytest';
describe.skipIf(!existsSync(join(demo, '.venv/bin/python')))('against the demo repo', () => {
  const spawn = (invocation: ReturnType<typeof pytest.suite>, extra: Record<string, string> = {}) =>
    spawnSync(invocation.file, invocation.args, { cwd: demo, env: { ...childEnv(), ...invocation.env, ...extra }, stdio: 'ignore' }).status!;
  const clean = () => git(demo, 'status', '--porcelain', '--ignored', '--untracked-files=all');

  it('runs the shuffled suite and a single trial without leaving files', () => {
    const before = clean();
    const suite = pytest.suite(demo, 3, dir);
    expect(suite.file).toBe(join(demo, '.venv/bin/python'));
    const code = spawn(suite);
    const tests = pytest.read(demo, dir, code)!;
    expect(tests).toHaveLength(20);
    expect(tests.map(({ id }) => id)).toContain('tests/test_checkout.py > test_sells_the_last_item_only_once');

    const scratch = join(dir, 'trial');
    mkdirSync(scratch);
    const test = selectTest('tests/test_cart.py > TestGuestCart > test_rejects_quantities_below_one[0]');
    const trialCode = spawn(pytest.trial(demo, test, scratch));
    expect(pytest.read(demo, scratch, trialCode)).toEqual([{ id: test.id, status: 'passed' }]);
    expect(clean()).toBe(before);
  });
});
