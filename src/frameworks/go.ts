import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { childEnv } from '../git.ts';
import type { TestSelection } from '../proof/trials.ts';
import { modulePath, readReport, reportPath } from './go/report.ts';
import { goBinary, goEnv, runChecker } from './go/toolchain.ts';
import type { Framework, Invocation, TrialTrigger } from './types.ts';

export const goAllowedImports = ['os', 'time', 'sync', 'sync/atomic', 'testing', 'math/rand', 'strings', 'fmt', 'context', 'runtime'];
const entry = 'trigger_test.go';
const overlayName = (name: string) => `zz_flake_${name}`;

// go test writes JSON events to stdout, which the crew doesn't keep for Scout runs, so a
// shell wrapper sends them to the report file. Paths travel as arguments, never as script text.
function wrapped(scratch: string, args: string[]): Invocation {
  return { file: '/bin/sh', args: ['-c', 'out=$1; shift; exec "$@" > "$out"', 'sh', reportPath(scratch), goBinary(), ...args], env: goEnv };
}

const quoteMeta = (text: string) => text.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');
const title = (test: TestSelection) => test.id.slice(test.id.indexOf(' > ') + 3);
const packageOf = (test: TestSelection) => posix.dirname(test.file);
const packageArg = (dir: string) => dir === '.' ? '.' : `./${dir}`;
// -run splits on '/' level by level, so each level gets its own anchors.
export const runPattern = (name: string) => name.split('/').map((part) => `^${quoteMeta(part)}$`).join('/');
const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

function overlay(cwd: string, test: TestSelection, scratch: string, trigger: TrialTrigger): string {
  const root = realpathSync(cwd);
  const folder = join(root, 'repro', trigger.id);
  const replace: Record<string, string> = {};
  for (const name of readdirSync(folder).sort((a, b) => a.localeCompare(b))) {
    const path = join(folder, name);
    if (name.endsWith('_test.go') && lstatSync(path).isFile()) replace[join(root, packageOf(test), overlayName(name))] = path;
  }
  const file = join(scratch, 'overlay.json');
  writeFileSync(file, JSON.stringify({ Replace: replace }));
  return file;
}

// A trigger folder only compiles through the overlay, so ./... would fail to build it.
function suitePackages(cwd: string): string[] {
  const repro = join(cwd, 'repro');
  const triggers = existsSync(repro) ? readdirSync(repro).filter((id) => existsSync(join(repro, id, entry))) : [];
  if (!triggers.length) return ['./...'];
  const skip = new Set(triggers.map((id) => `${modulePath(cwd)}/repro/${id}`));
  try {
    const listed = execFileSync(goBinary(), ['list', '-e', './...'], { cwd, encoding: 'utf8', env: { ...childEnv(), ...goEnv }, stdio: ['ignore', 'pipe', 'ignore'] });
    const packages = listed.split('\n').filter((path) => path && !skip.has(path));
    return packages.length ? packages : ['./...'];
  } catch { return ['./...']; }
}

function packageNames(root: string): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string) => {
    for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (!/^[._]/.test(item.name) && !['testdata', 'vendor', 'node_modules', 'repro'].includes(item.name)) walk(rel);
      } else if (item.isFile() && item.name.endsWith('.go') && !item.name.endsWith('_test.go')) {
        const match = /^package\s+(\w+)/m.exec(readFileSync(join(root, rel), 'utf8'));
        if (match) names.add(match[1]);
      }
    }
  };
  walk('');
  return names;
}

function validateTrigger(worktree: string, id: string, files: Map<string, string>): void {
  const refuse = (path: string, reason: string): never => { throw new Error(`Deterministic setup ${path}: ${reason}`); };
  const prefix = `repro/${id}/`;
  const sources = [...files].map(([path, content]) => {
    const name = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    if (!name || name.includes('/')) refuse(path, `trigger files must sit directly in ${prefix}`);
    if (!name.endsWith('_test.go')) refuse(path, 'only Go _test.go files are supported');
    return { path, text: Buffer.from(content.slice(content.indexOf(':') + 1), 'base64').toString('utf8') };
  });
  const answer = runChecker({ mode: 'trigger', module: modulePath(worktree) ?? '', files: sources });
  if (answer.reason) refuse(answer.path ?? `${prefix}${entry}`, answer.reason);
  if (!answer.package || !packageNames(realpathSync(worktree)).has(answer.package)) {
    refuse(`${prefix}${entry}`, `package ${answer.package ?? '(none)'} is not a package in this module`);
  }
}

function diffPolicy(path: string, before: string, after: string): string | undefined {
  if (!path.endsWith('.go')) return;
  const test = go.testFile(path);
  if (test && before && !after) return 'deletes or renames a test';
  try {
    return runChecker({ mode: 'diff', path, before, after, test }).reason || undefined;
  } catch {
    return 'could not be checked as Go source';
  }
}

const triggerTask = (id: string) => `Create repro/${id}/${entry} in the same package as the test (the internal test package, not <name>_test). The crew compiles it into the test's package directory with go test -overlay, so it can read and replace that package's unexported variables, such as a clock func or a hook on the racing path. Use func init() that returns at once unless os.Getenv("DETERMINISTIC") == "on"; package-level variables may not run code. Extra _test.go helpers may sit in the same folder; nothing else.
Allowed in the trigger:
- Imports: ${goAllowedImports.join(', ')} (runtime only for Gosched), and packages of this module.
- os only for os.Getenv("DETERMINISTIC"), os.Getenv("SCHEDULE_LOG") and os.OpenFile(<SCHEDULE_LOG>, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644). Write markers with fmt.Fprintln, Fprintf, Write or WriteString on that file only.
- No Test, Benchmark, Fuzz or Example functions and no TestMain, no compiler directives (//go:, //line), no unsafe, reflect, os/exec, net, syscall, plugin or cgo, no os.Exit or os.Setenv.`;

function rerun(test: TestSelection, id: string): string {
  const dir = packageOf(test);
  const target = `$PWD/${dir === '.' ? '' : `${dir}/`}${overlayName(entry)}`;
  return `overlay="$(mktemp)" && printf '{"Replace":{"%s":"%s"}}' "${target}" "$PWD/repro/${id}/${entry}" > "$overlay" && DETERMINISTIC=on SCHEDULE_LOG="$(mktemp)" go test -count=1 -overlay "$overlay" -run ${shellQuote(runPattern(title(test)))} ${shellQuote(packageArg(dir))}`;
}

// Same package files plus files of imported packages that live in this repo.
function imports(file: string, text: string, files?: Iterable<string>): string[] {
  const dir = posix.dirname(file);
  const known = files ? [...files].filter((path) => path.endsWith('.go') && !path.endsWith('_test.go')) : undefined;
  const inDir = (folder: string) => known?.filter((path) => posix.dirname(path) === folder).sort() ?? [];
  const stem = posix.basename(file).replace(/(?:_test)?\.go$/, '');
  const own = known ? inDir(dir) : [`${dir}/${stem}.go`, `${dir}/${posix.basename(dir)}.go`].map((path) => posix.normalize(path));
  const paths = new Set(own.filter((path) => path !== file));
  const block = /^import\s*\(([\s\S]*?)^\)/m.exec(text)?.[1] ?? '';
  const specs = [...block.matchAll(/"([^"]+)"/g), ...text.matchAll(/^import\s+(?:[\w.]+\s+)?"([^"]+)"/gm)].map((match) => match[1]);
  for (const spec of specs) {
    const parts = spec.split('/');
    // Try each suffix of the import path as a repo directory; the rest is the module path.
    // Without a file list every guess goes back; the caller keeps the ones that exist.
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(i).join('/');
      const found = known ? inDir(folder) : [`${folder}/${parts.at(-1)}.go`];
      found.forEach((path) => paths.add(path));
      if (known && found.length) break;
    }
  }
  return [...paths];
}

export const go: Framework = {
  name: 'go',
  fixHint: 'Run go test on the single package (go test ./<package>), not ./..., because the trigger folder does not build as a package of its own.',
  language: 'Go',
  sourceFile: (path) => path.endsWith('.go'),
  testFile: (path) => path.endsWith('_test.go') || /(?:^|\/)testdata\//.test(path),
  protectedFile: (path) => /(?:^|\/)(?:go\.mod|go\.sum|go\.work|go\.work\.sum|Makefile|GNUmakefile|\.golangci\.(?:ya?ml|toml|json))$/.test(path)
    || /(?:^|\/)vendor\//.test(path),
  suite: (cwd, seed, scratch) => wrapped(scratch, ['test', '-json', '-count=1', `-shuffle=${Math.trunc(seed)}`, ...suitePackages(cwd)]),
  trial: (cwd, test, scratch, trigger) => wrapped(scratch, ['test', '-json', '-count=1', '-run', runPattern(title(test)),
    ...(trigger ? ['-overlay', overlay(cwd, test, scratch, trigger)] : []), packageArg(packageOf(test))]),
  read: (cwd, scratch, code) => readReport(cwd, reportPath(scratch), code),
  triggerEntry: entry,
  validateTrigger,
  triggerTask,
  diffPolicy,
  rerun,
  configFile: (path) => path === 'go.mod',
  imports,
};
