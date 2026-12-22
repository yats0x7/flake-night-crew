import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import type { ErrorFingerprint } from '../../classify.ts';
import type { FrameworkTest } from '../types.ts';

export const reportName = 'go-test.json';

type Event = { Action?: string; Package?: string; ImportPath?: string; Test?: string; Output?: string; OutputType?: string; FailedBuild?: string };
type TestRecord = { status?: 'passed' | 'failed' | 'skipped'; output: { text: string; type?: string }[] };
type PackageRecord = { final?: string; output: string[]; tests: Map<string, TestRecord> };

export function modulePath(dir: string): string | undefined {
  try {
    const line = readFileSync(join(dir, 'go.mod'), 'utf8').split('\n').map((text) => text.trim()).find((text) => /^module\s/.test(text));
    return line?.split(/\s+/)[1]?.replaceAll('"', '');
  } catch { return undefined; }
}

// Repo relative directory of a package, '' for the module root.
export function packageDir(module: string, importPath: string): string | undefined {
  if (importPath === module) return '';
  if (importPath.startsWith(`${module}/`)) return importPath.slice(module.length + 1);
}

const testFuncs = /^func\s+((?:Test|Example|Benchmark|Fuzz)\w*)\s*\(/gm;

// Maps each top level test function in a package dir to the _test.go file declaring it.
function declarations(root: string, dir: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const name of readdirSync(join(root, dir)).sort((a, b) => a.localeCompare(b))) {
    if (!name.endsWith('_test.go')) continue;
    const file = dir ? `${dir}/${name}` : name;
    for (const [, func] of readFileSync(join(root, file), 'utf8').matchAll(testFuncs)) if (!found.has(func)) found.set(func, file);
  }
  return found;
}

function sourceLine(root: string, file: string, line: number): string {
  try {
    return readFileSync(join(root, file), 'utf8').split('\n')[line - 1]?.trim() ?? '';
  } catch { return ''; }
}

const failureLine = /^\s*([\w.-]+\.go):(\d+): (.*)$/;

function fingerprint(root: string, dir: string, record: TestRecord): ErrorFingerprint {
  const lines = record.output.map(({ text }) => text);
  const panic = lines.find((text) => text.startsWith('panic: '));
  if (panic) {
    const raised = panic.slice('panic: '.length).trim();
    const recovered = raised.endsWith(']') ? raised.lastIndexOf('[recovered') : -1;
    const message = recovered === -1 ? raised : raised.slice(0, recovered).trim();
    let assertion = '';
    for (const text of lines) {
      const frame = /^\t(\/.+\.go):(\d+)(?: \+0x[0-9a-f]+)?$/.exec(text.trimEnd());
      if (!frame || !frame[1].endsWith('_test.go')) continue;
      const file = relative(root, frame[1]).split(sep).join('/');
      if (posix.dirname(file) !== (dir || '.')) continue;
      assertion = sourceLine(root, file, Number(frame[2]));
      break;
    }
    return { name: 'panic', message, assertion };
  }
  const first = record.output.find(({ text, type }) => type === 'error' && failureLine.test(text))
    ?? record.output.find(({ text, type }) => type !== 'frame' && failureLine.test(text));
  const match = first && failureLine.exec(first.text);
  if (!match) return { name: 'GoTestFailure', message: '', assertion: '' };
  const file = dir ? `${dir}/${match[1]}` : match[1];
  return { name: 'GoTestFailure', message: match[3].trim(), assertion: sourceLine(root, file, Number(match[2])) };
}

export function readReport(cwd: string, report: string, code: number): FrameworkTest[] | undefined {
  let root: string, text: string;
  try {
    root = realpathSync(cwd);
    text = readFileSync(report, 'utf8');
  } catch { return; }
  const module = modulePath(root);
  if (!module) return;
  const packages = new Map<string, PackageRecord>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let event: Event;
    try { event = JSON.parse(line) as Event; } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.Action === 'build-fail' || event.FailedBuild) return;
    if (event.Action === 'build-output') continue;
    if (typeof event.Package !== 'string') return;
    const pkg: PackageRecord = packages.get(event.Package) ?? { output: [], tests: new Map() };
    packages.set(event.Package, pkg);
    if (pkg.final) return;
    const output = typeof event.Output === 'string' ? event.Output.replace(/\n$/, '') : undefined;
    if (output !== undefined && /\[(?:build|setup) failed\]|panic: test timed out after/.test(output)) return;
    if (!event.Test) {
      if (output !== undefined) pkg.output.push(output);
      if (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip') pkg.final = event.Action;
      continue;
    }
    const test: TestRecord = pkg.tests.get(event.Test) ?? { output: [] };
    pkg.tests.set(event.Test, test);
    if (output !== undefined) test.output.push({ text: output, type: event.OutputType });
    if (event.Action === 'pass') test.status = 'passed';
    if (event.Action === 'fail') test.status = 'failed';
    if (event.Action === 'skip') test.status = 'skipped';
  }
  const tests: FrameworkTest[] = [];
  const ids = new Set<string>();
  for (const [importPath, pkg] of packages) {
    const dir = packageDir(module, importPath);
    if (dir === undefined || !pkg.final) return;
    if (pkg.output.some((line) => line.startsWith('panic: '))) return;
    const panicked = [...pkg.tests.values()].some((test) => test.status === 'failed' && test.output.some(({ text }) => text.startsWith('panic: ')));
    const names = [...pkg.tests.keys()];
    const children = (name: string) => names.filter((other) => other.startsWith(`${name}/`));
    let files: Map<string, string> | undefined;
    let failed = false;
    for (const [name, test] of pkg.tests) {
      if (!test.status) {
        // A panic ends the test binary; tests still paused or running never report.
        if (panicked) continue;
        return;
      }
      if (test.status === 'failed') failed = true;
      // Report leaves, and a parent only when it failed on its own.
      const below = children(name);
      if (below.length && !(test.status === 'failed' && below.every((child) => pkg.tests.get(child)?.status !== 'failed'))) continue;
      try { files ??= declarations(root, dir); } catch { return; }
      const file = files.get(name.split('/')[0]);
      if (!file) return;
      const id = `${file} > ${name}`;
      if (ids.has(id)) return;
      ids.add(id);
      tests.push(test.status === 'failed' ? { id, status: 'failed', error: fingerprint(root, dir, test) } : { id, status: test.status });
    }
    if ((pkg.final === 'fail') !== failed) return;
    if (pkg.final === 'skip' && pkg.tests.size) return;
  }
  const failed = tests.some((test) => test.status === 'failed');
  if (code !== (failed ? 1 : 0) || (!failed && !tests.some((test) => test.status === 'passed'))) return;
  return tests;
}

export const reportPath = (scratch: string) => join(scratch, reportName);
