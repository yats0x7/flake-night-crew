import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { childEnv } from '../git.ts';
import { selectTest } from '../proof/trials.ts';
import { go, runPattern } from './go.ts';
import { goAvailable, runChecker } from './go/toolchain.ts';

// Building the checker takes a while on a cold cache; do it once, outside the per-test timeout.
beforeAll(() => { if (goAvailable()) runChecker({ mode: 'diff', path: 'a.go', before: '', after: '' }); }, 180_000);

const module = 'example.com/demo';
let dir: string;
let scratch: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'go-adapter-')));
  scratch = mkdtempSync(join(tmpdir(), 'go-scratch-'));
  writeFileSync(join(dir, 'go.mod'), `module ${module}\n\ngo 1.22\n`);
  mkdirSync(join(dir, 'shop'));
  writeFileSync(join(dir, 'shop', 'shop.go'), 'package shop\n\nimport "time"\n\nvar now = time.Now\n\nfunc Open() bool { return now().Year() > 2000 }\n');
  writeFileSync(join(dir, 'shop', 'shop_test.go'), `package shop

import "testing"

func TestOpen(t *testing.T) {
	if !Open() {
		t.Errorf("shop closed")
	}
}

func TestTable(t *testing.T) {
	t.Run("first case", func(t *testing.T) {})
	t.Run("second", func(t *testing.T) {})
}
`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const pkg = `${module}/shop`;
type Event = Record<string, unknown>;
const ev = (Action: string, Test?: string, Output?: string, extra: Event = {}): Event => ({ Action, Package: pkg, ...(Test && { Test }), ...(Output !== undefined && { Output }), ...extra });
const report = (events: Event[]) => writeFileSync(join(scratch, 'go-test.json'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
const passing = [ev('start'), ev('run', 'TestOpen'), ev('pass', 'TestOpen'), ev('run', 'TestTable'), ev('run', 'TestTable/first_case'),
  ev('pass', 'TestTable/first_case'), ev('run', 'TestTable/second'), ev('pass', 'TestTable/second'), ev('pass', 'TestTable')];
const failingOpen = [ev('run', 'TestOpen'), ev('output', 'TestOpen', '    shop_test.go:7: shop closed\n', { OutputType: 'error' }), ev('fail', 'TestOpen')];

describe('read', () => {
  it('reads leaf tests with stable ids', () => {
    report([...passing, ev('pass')]);
    expect(go.read(dir, scratch, 0)).toEqual([
      { id: 'shop/shop_test.go > TestOpen', status: 'passed' },
      { id: 'shop/shop_test.go > TestTable/first_case', status: 'passed' },
      { id: 'shop/shop_test.go > TestTable/second', status: 'passed' },
    ]);
  });

  it('fingerprints a failure from its first error line', () => {
    report([ev('start'), ...failingOpen, ev('output', undefined, 'FAIL\n'), ev('fail')]);
    expect(go.read(dir, scratch, 1)).toEqual([{ id: 'shop/shop_test.go > TestOpen', status: 'failed',
      error: { name: 'GoTestFailure', message: 'shop closed', assertion: 't.Errorf("shop closed")' } }]);
  });

  it('fingerprints a panic at the test frame', () => {
    report([ev('run', 'TestOpen'), ev('output', 'TestOpen', 'panic: boom [recovered, repanicked]\n'),
      ev('output', 'TestOpen', `\t${join(dir, 'shop', 'shop_test.go')}:6 +0x34\n`), ev('fail', 'TestOpen'),
      ev('run', 'TestTable'), ev('fail')]);
    expect(go.read(dir, scratch, 1)).toEqual([{ id: 'shop/shop_test.go > TestOpen', status: 'failed',
      error: { name: 'panic', message: 'boom', assertion: 'if !Open() {' } }]);
  });

  it('reports a parent only when it fails on its own', () => {
    report([ev('run', 'TestTable'), ev('run', 'TestTable/second'), ev('pass', 'TestTable/second'),
      ev('output', 'TestTable', '    shop_test.go:13: after\n', { OutputType: 'error' }), ev('fail', 'TestTable'), ev('fail')]);
    expect(go.read(dir, scratch, 1)?.map(({ id, status }) => `${id} ${status}`)).toEqual([
      'shop/shop_test.go > TestTable failed', 'shop/shop_test.go > TestTable/second passed']);
  });

  it.each([
    ['a build failure', [{ ImportPath: pkg, Action: 'build-fail' }, ev('fail', undefined, undefined, { FailedBuild: pkg })], 1],
    ['a setup failure', [ev('output', undefined, 'FAIL\texample.com/demo/shop [setup failed]\n'), ev('fail')], 1],
    ['a package failure with no failing test', [...passing, ev('fail')], 1],
    ['a failing test in a passing package', [...failingOpen, ev('pass')], 1],
    ['an exit code that disagrees', [...passing, ev('pass')], 1],
    ['a test that never finished', [ev('run', 'TestOpen'), ev('fail')], 1],
    ['a timeout', [ev('run', 'TestOpen'), ev('output', 'TestOpen', 'panic: test timed out after 1s\n'), ev('fail')], 1],
    ['a package panic outside tests', [ev('output', undefined, 'panic: init\n'), ev('fail')], 1],
    ['a package with no final action', passing, 0],
    ['no tests at all', [ev('pass')], 0],
    ['an unknown test function', [ev('run', 'TestGone'), ev('pass', 'TestGone'), ev('pass')], 0],
    ['a package outside the module', [{ ...ev('run', 'TestOpen'), Package: 'other/pkg' }, { ...ev('pass', 'TestOpen'), Package: 'other/pkg' }, { ...ev('pass'), Package: 'other/pkg' }], 0],
  ] as [string, Event[], number][])('returns undefined for %s', (_name, events, code) => {
    report(events);
    expect(go.read(dir, scratch, code)).toBeUndefined();
  });

  it('returns undefined for a line that is not JSON or a missing report', () => {
    expect(go.read(dir, scratch, 0)).toBeUndefined();
    writeFileSync(join(scratch, 'go-test.json'), `${JSON.stringify(ev('run', 'TestOpen'))}\nok shop\n`);
    expect(go.read(dir, scratch, 0)).toBeUndefined();
  });
});

describe('commands', () => {
  it('anchors each subtest level', () => {
    expect(runPattern('TestTable/first_case')).toBe('^TestTable$/^first_case$');
    expect(runPattern('TestA/x.y(1)')).toBe('^TestA$/^x\\.y\\(1\\)$');
  });

  it('builds a one line rerun command', () => {
    expect(go.rerun(selectTest('shop/shop_test.go > TestTable/second'), 'shop-race')).toBe(
      `overlay="$(mktemp)" && printf '{"Replace":{"%s":"%s"}}' "$PWD/shop/zz_flake_trigger_test.go" "$PWD/repro/shop-race/trigger_test.go" > "$overlay" && DETERMINISTIC=on SCHEDULE_LOG="$(mktemp)" go test -count=1 -overlay "$overlay" -run '^TestTable$/^second$' './shop'`);
  });

  it('classifies paths', () => {
    expect(['a.go', 'shop/a_test.go', 'shop/testdata/x.json'].map((p) => [go.sourceFile(p), go.testFile(p)])).toEqual([[true, false], [true, true], [false, true]]);
    expect(['go.mod', 'sub/go.sum', 'go.work', 'Makefile', '.golangci.yml', 'vendor/x/a.go'].every(go.protectedFile)).toBe(true);
    expect(go.protectedFile('shop/shop.go')).toBe(false);
    expect(go.configFile('go.mod')).toBe(true);
  });

  it('finds package and in-repo import files for the Detective', () => {
    const text = 'package shop\n\nimport (\n\t"fmt"\n\t"example.com/demo/internal/store"\n)\n';
    const files = ['shop/shop.go', 'shop/cart.go', 'shop/shop_test.go', 'internal/store/store.go', 'internal/store/mem.go', 'go.mod'];
    const imports = go.imports as (file: string, text: string, files?: string[]) => string[];
    expect(imports('shop/shop_test.go', text, files).sort()).toEqual(['internal/store/mem.go', 'internal/store/store.go', 'shop/cart.go', 'shop/shop.go']);
    expect(go.imports('shop/shop_test.go', text)).toEqual(expect.arrayContaining(['shop/shop.go', 'internal/store/store.go']));
  });
});

const fixture = readFileSync(fileURLToPath(new URL('./go/fixtures/race-trigger/trigger_test.go', import.meta.url)), 'utf8');
const files = (text: string, name = 'trigger_test.go') => new Map([[`repro/t1/${name}`, `33188:${Buffer.from(text).toString('base64')}`]]);
const gated = (body: string, imports = '"os"') => `package shop\n\nimport (${imports})\n\nfunc init() {\n\tif os.Getenv("DETERMINISTIC") != "on" {\n\t\treturn\n\t}\n\t${body}\n}\n`;

describe.skipIf(!goAvailable())('validateTrigger', () => {
  const check = (text: string, name?: string) => () => go.validateTrigger(dir, 't1', files(text, name));

  it('accepts the race fixture', () => {
    expect(check(fixture)).not.toThrow();
  });

  it('accepts a gated clock swap', () => {
    expect(check(`package shop

import (
	"fmt"
	"os"
	"time"
)

func init() {
	if os.Getenv("DETERMINISTIC") == "on" {
		log, err := os.OpenFile(os.Getenv("SCHEDULE_LOG"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o644)
		if err != nil {
			return
		}
		now = func() time.Time { fmt.Fprintln(log, "fired"); return time.Unix(0, 0) }
	}
}
`)).not.toThrow();
  });

  it.each([
    ['reflect', gated('_ = reflect.TypeOf(1)', '"os"; "reflect"'), 'unsupported import reflect'],
    ['unsafe', gated('', '"os"; "unsafe"'), 'unsupported import unsafe'],
    ['os/exec', gated('', '"os"; "os/exec"'), 'unsupported import os/exec'],
    ['net/http', gated('', '"os"; "net/http"'), 'unsupported import net/http'],
    ['syscall', gated('', '"os"; "syscall"'), 'unsupported import syscall'],
    ['cgo', gated('', '"os"; "C"'), 'unsupported import C'],
    ['a dot import', gated('', '"os"; . "time"'), 'dot and blank imports'],
    ['os.Exit', gated('os.Exit(1)'), 'os.Exit is not allowed'],
    ['os.Setenv', gated('os.Setenv("DETERMINISTIC", "off")'), 'os.Setenv is not allowed'],
    ['another env var', gated('_ = os.Getenv("HOME")'), 'os.Getenv may only read'],
    ['os.Remove', gated('os.Remove("x")'), 'os.Remove is not allowed'],
    ['a truncating open', gated('f, _ := os.OpenFile(os.Getenv("SCHEDULE_LOG"), os.O_TRUNC|os.O_WRONLY, 0o644)\n\tf.Close()'), 'files may only be opened'],
    ['another file', gated('f, _ := os.OpenFile("/tmp/x", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)\n\tf.Close()'), 'files may only be opened'],
    ['truncating the log', gated('f, _ := os.OpenFile(os.Getenv("SCHEDULE_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)\n\tf.Truncate(0)'), 'SCHEDULE_LOG file may only be appended'],
    ['printing to stdout', gated('fmt.Println("fired")', '"fmt"; "os"'), 'fmt.Println is not allowed'],
    ['runtime calls', gated('runtime.GC()', '"os"; "runtime"'), 'runtime.GC is not allowed'],
    ['TestMain', 'package shop\n\nimport "testing"\n\nfunc TestMain(m *testing.M) { m.Run() }\n', 'must not add tests'],
    ['a new test', 'package shop\n\nimport "testing"\n\nfunc TestExtra(t *testing.T) {}\n', 'must not add tests'],
    ['linkname', `//go:linkname x runtime.x\n${gated('')}`, 'compiler directives'],
    ['an ungated init', 'package shop\n\nimport "time"\n\nfunc init() { now = func() time.Time { return time.Unix(0, 0) } }\n', 'init must do nothing unless DETERMINISTIC is on'],
    ['a package-level call', 'package shop\n\nvar started = Open()\n', 'package-level variables may not run code'],
    ['an external test package', 'package shop_test\n', 'internal test package'],
    ['an unknown package', 'package other\n', 'package other is not a package in this module'],
    ['broken source', 'package shop\n\nfunc {', 'does not parse as Go'],
  ])('rejects %s', (_name, text, message) => {
    expect(check(text)).toThrow(message);
  });

  it('rejects files that are not _test.go or not at the top of the folder', () => {
    expect(check('package shop\n', 'helper.go')).toThrow('Deterministic setup repro/t1/helper.go: only Go _test.go files are supported');
    expect(check('package shop\n', 'sub/x_test.go')).toThrow('must sit directly in repro/t1/');
  });
});

const testFile = (body: string) => `package shop

import (
	"context"
	"testing"
	"time"
)

func TestOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2 * time.Second)
	defer cancel()
	_ = ctx
	${body}
	t.Run("sub", func(t *testing.T) {
		if !Open() {
			t.Fatal("closed")
		}
	})
}
`;

describe.skipIf(!goAvailable())('diffPolicy', () => {
  const before = testFile('if !Open() {\n\t\tt.Errorf("closed")\n\t}');
  const policy = (after: string, path = 'shop/shop_test.go') => go.diffPolicy(path, before, after);

  it('accepts an unchanged test and an app fix', () => {
    expect(policy(before)).toBeUndefined();
    expect(go.diffPolicy('shop/shop.go', 'package shop\n\nfunc a() {}\n', 'package shop\n\nimport "sync"\n\nvar mu sync.Mutex\n\nfunc a() { mu.Lock(); defer mu.Unlock() }\n')).toBeUndefined();
  });

  it.each([
    ['removes an assertion', before.replace('t.Errorf("closed")', '_ = 1')],
    ['removes an assertion', before.replace('if !Open() {\n\t\tt.Errorf("closed")\n\t}', 't.Errorf("closed")')],
    ['skips or filters a test', before.replace('defer cancel()', 'defer cancel()\n\tt.Skip("flaky")')],
    ['skips or filters a test', `//go:build slow\n\n${before}`],
    ['skips or filters a test', before.replace('defer cancel()', 'defer cancel()\n\tif testing.Short() {\n\t\treturn\n\t}')],
    ['deletes or renames a test', before.replace('func TestOpen', 'func TestOpened')],
    ['deletes or renames a test', before.replace('t.Run("sub"', 't.Run("renamed"')],
    ['adds a sleep or timer', before.replace('defer cancel()', 'defer cancel()\n\ttime.Sleep(time.Millisecond)')],
    ['raises a timeout', before.replace('2 * time.Second', '5 * time.Second')],
    ['adds a test retry setting or helper', before.replace('defer cancel()', 'defer cancel()\n\tretryUntil(func() bool { return Open() })')],
    ['deletes or renames a test', ''],
    ['is not valid Go source', 'package shop\n\nfunc {'],
  ])('flags a fix that %s', (reason, after) => {
    expect(policy(after)).toBe(reason);
  });

  it('flags app code that reads a proof-only variable', () => {
    expect(go.diffPolicy('shop/shop.go', 'package shop\n', 'package shop\n\nimport "os"\n\nvar on = os.Getenv("DETERMINISTIC")\n')).toBe('reads a proof-only environment variable');
  });

  it('allows a lower timeout', () => {
    expect(policy(before.replace('2 * time.Second', '500 * time.Millisecond'))).toBeUndefined();
  });
});

describe.skipIf(!goAvailable())('a real go test run', () => {
  const run = (invocation: { file: string; args: string[]; env?: Record<string, string> }, extra: Record<string, string> = {}) =>
    spawnSync(invocation.file, invocation.args, { cwd: dir, env: { ...childEnv(), ...invocation.env, ...extra } }).status!;
  const tree = () => readdirSync(dir, { recursive: true }).map(String).sort();

  it('runs the suite and a forced trial without touching the checkout', () => {
    const before = tree();
    const code = run(go.suite(dir, 42, scratch));
    expect(code).toBe(0);
    expect(go.read(dir, scratch, code)?.map(({ id, status }) => `${id} ${status}`)).toEqual(expect.arrayContaining([
      'shop/shop_test.go > TestOpen passed', 'shop/shop_test.go > TestTable/first_case passed']));

    mkdirSync(join(dir, 'repro', 't1'), { recursive: true });
    writeFileSync(join(dir, 'repro', 't1', 'trigger_test.go'), `package shop

import (
	"fmt"
	"os"
	"time"
)

func init() {
	if os.Getenv("DETERMINISTIC") != "on" {
		return
	}
	log, _ := os.OpenFile(os.Getenv("SCHEDULE_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	now = func() time.Time { fmt.Fprintln(log, "fired"); return time.Unix(0, 0) }
}
`);
    // The full suite runs again with the trigger folder in place, and must still build.
    const withTrigger = run(go.suite(dir, 42, scratch));
    expect(withTrigger).toBe(0);
    expect(go.read(dir, scratch, withTrigger)?.map(({ id }) => id)).toContain('shop/shop_test.go > TestOpen');

    const test = selectTest('shop/shop_test.go > TestOpen');
    const markers = join(scratch, 'markers.log');
    expect(() => go.validateTrigger(dir, 't1', files(readFileSync(join(dir, 'repro', 't1', 'trigger_test.go'), 'utf8')))).not.toThrow();
    const on = run(go.trial(dir, test, scratch, { id: 't1', mode: 'on', markers }), { DETERMINISTIC: 'on', SCHEDULE_LOG: markers });
    expect(go.read(dir, scratch, on)).toEqual([{ id: 'shop/shop_test.go > TestOpen', status: 'failed',
      error: { name: 'GoTestFailure', message: 'shop closed', assertion: 't.Errorf("shop closed")' } }]);
    expect(readFileSync(markers, 'utf8')).toBe('fired\n');
    const off = run(go.trial(dir, test, scratch, { id: 't1', mode: 'off', markers }), { DETERMINISTIC: 'off', SCHEDULE_LOG: markers });
    expect(go.read(dir, scratch, off)).toEqual([{ id: 'shop/shop_test.go > TestOpen', status: 'passed' }]);
    const sub = run(go.trial(dir, selectTest('shop/shop_test.go > TestTable/first_case'), scratch));
    expect(go.read(dir, scratch, sub)).toEqual([{ id: 'shop/shop_test.go > TestTable/first_case', status: 'passed' }]);
    expect(tree()).toEqual([...before, 'repro', 'repro/t1', 'repro/t1/trigger_test.go'].sort());
  }, 120_000);
});
