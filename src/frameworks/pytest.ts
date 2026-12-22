import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson } from '../files.ts';
import { childEnv, git } from '../git.ts';
import type { TestSelection } from '../proof/trials.ts';
import type { Framework, FrameworkTest, Invocation } from './types.ts';

const helpers = fileURLToPath(new URL('./pytest/', import.meta.url));
const systemPython = '/usr/bin/python3';
const reportName = 'pytest.json';
// The policy helpers run with the target's interpreter when one has been seen, so they parse its syntax.
let knownPython: string | undefined;

type Report = {
  exitstatus: number; rootdir: string; interrupted: boolean; collectionErrors: string[]; collected: number;
  tests: { nodeid: string; outcome: string | null; error: { name: unknown; message: unknown; assertion: unknown } | null }[];
};

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const nodeId = (test: TestSelection) => test.id.split(' > ').join('::');

// Worktrees don't contain the untracked .venv, so use the one in the main checkout.
export function venvPython(cwd: string): string {
  const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
  const python = join(dirname(common), '.venv', 'bin', 'python');
  if (!existsSync(python)) throw new Error(`No Python virtualenv at ${python}; create it with python3 -m venv .venv and install pytest there`);
  knownPython = python;
  return python;
}

function run(cwd: string, seed: number | undefined, scratch: string, test?: TestSelection, trigger?: string): Invocation {
  const file = venvPython(cwd);
  const args = ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', '-p', 'no:randomly', '-p', 'scout_plugin'];
  if (trigger) args.push('-p', 'trigger');
  if (test) args.push(nodeId(test));
  return {
    file,
    args,
    env: {
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONPATH: trigger ? `${join(cwd, 'repro', trigger)}:${helpers}` : helpers,
      NIGHT_PYTEST_REPORT: join(scratch, reportName),
      ...(seed === undefined ? {} : { NIGHT_PYTEST_SEED: String(seed) }),
    },
  };
}

export function readReport(cwd: string, scratch: string, code: number): FrameworkTest[] | undefined {
  try {
    const report = readJson<Report>(join(scratch, reportName));
    if (!report || report.exitstatus !== code || (code !== 0 && code !== 1) || report.interrupted
      || report.collectionErrors.length || !report.tests.length || report.collected !== report.tests.length
      || realpathSync(report.rootdir) !== realpathSync(cwd)) return;
    const tests: FrameworkTest[] = [];
    const seen = new Set<string>();
    for (const { nodeid, outcome, error } of report.tests) {
      if (typeof nodeid !== 'string') return;
      const [file] = nodeid.split('::');
      if (seen.has(nodeid) || !nodeid.includes('::') || file.startsWith('/')
        || file.split('/').includes('..') || (outcome !== 'passed' && outcome !== 'failed' && outcome !== 'skipped')) return;
      seen.add(nodeid);
      if (outcome === 'failed') {
        if (!error || typeof error.name !== 'string' || typeof error.message !== 'string' || typeof error.assertion !== 'string') return;
        tests.push({ id: nodeid.split('::').join(' > '), status: 'failed', error: { name: error.name, message: error.message, assertion: error.assertion } });
      } else tests.push({ id: nodeid.split('::').join(' > '), status: outcome });
    }
    const failed = tests.some((test) => test.status === 'failed');
    if (code !== (failed ? 1 : 0) || (!failed && !tests.some((test) => test.status === 'passed'))) return;
    return tests;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError || (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
  }
}

function helper<T>(name: string, input: unknown, python = knownPython ?? systemPython): T {
  const run = () => spawnSync(python, ['-I', '-B', join(helpers, name)], {
    input: JSON.stringify(input), encoding: 'utf8', env: childEnv(), maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  });
  // A busy machine can kill or starve the interpreter once; a second try tells that apart from a real error.
  let result = run();
  if (result.status !== 0 && (result.error || result.signal)) result = run();
  if (result.status !== 0) throw new Error(`${name} failed: ${(result.stderr || result.error?.message || '').trim().split('\n').at(-1)}`);
  return JSON.parse(result.stdout) as T;
}

// Top level packages (folders with __init__.py) at the repo root or under src/.
function projectPackages(worktree: string): string[] {
  const packages: string[] = [];
  for (const base of [worktree, join(worktree, 'src')]) {
    let names: string[];
    try { names = readdirSync(base); } catch { continue; }
    for (const name of names) {
      if (!/^[A-Za-z_]\w*$/.test(name) || name === 'repro') continue;
      if (statSync(join(base, name, '__init__.py'), { throwIfNoEntry: false })?.isFile()) packages.push(name);
    }
  }
  return packages;
}

export function validateTrigger(worktree: string, id: string, files: Map<string, string>): void {
  const entry = `repro/${id}/trigger.py`;
  const refuse = (path: string, reason: string): never => { throw new Error(`Deterministic setup ${path}: ${reason}`); };
  const texts: Record<string, string> = {};
  const siblings: string[] = [];
  for (const [path, value] of files) {
    if (!path.endsWith('.py')) refuse(path, 'only Python source is supported');
    const rest = path.slice(`repro/${id}/`.length);
    if (!rest.includes('/')) siblings.push(rest.slice(0, -3));
    texts[path] = Buffer.from(value.slice(value.indexOf(':') + 1), 'base64').toString('utf8');
  }
  let python = systemPython;
  if (existsSync(join(worktree, '.git'))) {
    try { python = venvPython(worktree); } catch { /* fall back to the system Python */ }
  }
  let result: { ok?: boolean; path?: string; reason?: string };
  try {
    result = helper('trigger_policy.py', { files: texts, packages: projectPackages(worktree), siblings }, python);
  } catch (error) {
    return refuse(entry, `could not run the Python policy check (${(error as Error).message})`);
  }
  if (!result.ok) refuse(result.path ?? entry, result.reason ?? 'refused');
}

export function diffPolicy(path: string, before: string, after: string, cwd?: string): string | undefined {
  if (!path.endsWith('.py')) return;
  let python: string | undefined;
  if (cwd) {
    try { python = venvPython(cwd); } catch { /* fall back to the default */ }
  }
  return helper<{ reason: string | null }>('diff_policy.py', { path, before, after, isTest: testFile(path) }, python).reason ?? undefined;
}

export const testFile = (path: string) => /(?:^|\/)(?:tests?)\//.test(path) || /(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/.test(path);

export const protectedFile = (path: string) =>
  /(?:^|\/)(?:pyproject\.toml|setup\.cfg|setup\.py|tox\.ini|pytest\.ini|requirements[^/]*\.txt|poetry\.lock|Pipfile[^/]*|uv\.lock|noxfile\.py)$/.test(path);

export function imports(file: string, text: string): string[] {
  const candidates = new Set<string>();
  const add = (parts: string[], roots: string[]) => {
    if (!parts.length || parts.some((part) => !/^\w+$/.test(part))) return;
    for (const root of roots) {
      const stem = posix.join(root, ...parts);
      candidates.add(`${stem}.py`);
      candidates.add(`${stem}/__init__.py`);
    }
  };
  for (const line of text.split('\n')) {
    const plain = /^\s*import\s+([\w., ]+)/.exec(line);
    if (plain) {
      for (const item of plain[1].split(',')) add(item.trim().split(/\s+/)[0].split('.'), ['', 'src']);
      continue;
    }
    const from = /^\s*from\s+([\w.]+)\s+import\b(.*)/.exec(line);
    if (!from) continue;
    const dots = /^\.*/.exec(from[1])![0];
    const module = from[1].slice(dots.length);
    const names = from[2].split(/[)#]/)[0].replace('(', '');
    let roots = ['', 'src'];
    if (dots) {
      let base = posix.dirname(file);
      for (let i = 1; i < dots.length; i++) base = posix.dirname(base);
      roots = [base === '.' ? '' : base];
    }
    const parts = module ? module.split('.') : [];
    if (parts.length) add(parts, roots);
    for (const name of names.split(',')) {
      const bare = name.trim().split(/\s+/)[0];
      if (bare) add([...parts, bare], roots);
    }
  }
  return [...candidates].map((path) => path.replace(/^\//, ''));
}

const triggerTask = (id: string) => `Create repro/${id}/trigger.py. The crew loads it as a pytest plugin with -p trigger and repro/${id} on PYTHONPATH, so other .py helpers in that folder can be imported by module name. Put everything that changes behavior inside a module level block \`if os.environ.get('DETERMINISTIC') == 'on':\`: pytest hooks, fixtures, and monkeypatching of project functions or time.time to force the schedule.
Allowed trigger contents:
- Imports: os (only os.environ.get, os.environ[...] or os.getenv of DETERMINISTIC and SCHEDULE_LOG), time, datetime, threading, random, functools, contextlib, collections, itertools, weakref, typing, pytest, unittest.mock, the project's own top level packages, and other modules in this repro folder. No relative imports.
- open() only on the SCHEDULE_LOG path, read directly or through a name assigned once, with mode 'a'.
- No exec, eval, compile, __import__, importlib, subprocess, socket, sys, builtins, globals, locals, vars, dunder attribute access, getattr or setattr with a non-literal name, pytest_plugins, monkeypatch.setenv, delenv, chdir or syspath_prepend, or string patch targets outside the allowed modules.
- Outside the gate, only imports, constants and plain undecorated function or class definitions. Leave only .py files in the folder.`;

export const pytest: Framework = {
  name: 'pytest',
  language: 'Python',
  sourceFile: (path) => path.endsWith('.py'),
  testFile,
  protectedFile,
  suite: (cwd, seed, scratch) => run(cwd, seed, scratch),
  trial: (cwd, test, scratch, trigger) => run(cwd, undefined, scratch, test, trigger?.id),
  read: readReport,
  triggerEntry: 'trigger.py',
  validateTrigger,
  triggerTask,
  diffPolicy,
  rerun: (test, id) => `DETERMINISTIC=on SCHEDULE_LOG="$(mktemp)" PYTHONPATH=repro/${id} PYTHONDONTWRITEBYTECODE=1 .venv/bin/python -m pytest -p no:cacheprovider -p trigger ${shellQuote(nodeId(test))}`,
  configFile: (path) => basename(path) === 'conftest.py' || ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini'].includes(path),
  imports,
};
