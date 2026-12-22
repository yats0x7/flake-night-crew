import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import type { ErrorFingerprint } from '../classify.ts';
import { readJson } from '../files.ts';
import { codePath, diffPolicy as sharedDiffPolicy, testPath } from '../proof/diff-policy.ts';
import type { TestSelection } from '../proof/trials.ts';
import type { Framework, FrameworkTest, Invocation, TestStatus, TrialTrigger } from './types.ts';

export const jestAllowedModules = ['@jest/globals', '@jest/test-sequencer', 'path', 'node:path', 'url', 'node:url',
  'timers', 'node:timers', 'timers/promises', 'node:timers/promises', 'async_hooks', 'node:async_hooks'] as const;
const fsModules = ['fs', 'node:fs', 'fs/promises', 'node:fs/promises'];
const projectConfigs = ['jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts', 'jest.config.cts', 'jest.config.mts', 'jest.config.json'];
const reportFile = (scratch: string) => join(scratch, 'report.json');
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

type Assertion = { ancestorTitles: string[]; title: string; status: string; failureMessages?: string[] };
type JestReport = {
  success: boolean; wasInterrupted: boolean;
  numTotalTests: number; numPassedTests: number; numFailedTests: number; numPendingTests: number; numTodoTests: number;
  numTotalTestSuites: number; numRuntimeErrorTestSuites: number;
  testResults: { name: string; status: string; message: string; assertionResults: Assertion[] }[];
};

function common(cwd: string, scratch: string): string[] {
  return [join(cwd, 'node_modules/jest/bin/jest.js'), '--ci', '--json', `--outputFile=${reportFile(scratch)}`, '--no-cache',
    `--cacheDirectory=${join(scratch, 'jest-cache')}`, '--watchman=false', '--coverage=false'];
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// Jest matches -t against the title path joined with spaces; ids join it with ' > '.
export function namePattern(test: TestSelection): string {
  const path = test.id.slice(test.file.length + 3).replace(/ \(#\d+\)$/, '');
  return `^${path.split(' > ').map(escape).join('(?: | > )')}$`;
}

// The crew, not the trigger, decides how the trigger is wired into Jest.
function triggerConfig(cwd: string, id: string, scratch: string): string {
  const root = realpathSync(cwd);
  const project = projectConfigs.map((name) => join(root, name)).find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  const sequencer = join(root, 'repro', id, 'sequencer.js');
  const hasSequencer = statSync(sequencer, { throwIfNoEntry: false })?.isFile() ?? false;
  const config = join(scratch, 'jest.trigger.config.cjs');
  writeFileSync(config, `const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const root = ${JSON.stringify(root)};
const project = ${JSON.stringify(project ?? null)};
module.exports = async () => {
  let base = {};
  if (project?.endsWith('.json')) base = require(project);
  else if (project) {
    const loaded = await import(pathToFileURL(project).href);
    base = loaded.default ?? loaded;
    if (typeof base === 'function') base = await base();
  } else base = require(resolve(root, 'package.json')).jest ?? {};
  return {
    ...base,
    rootDir: base.rootDir ? resolve(root, base.rootDir) : root,
    setupFilesAfterEnv: [...(base.setupFilesAfterEnv ?? []), ${JSON.stringify(join(root, 'repro', id, 'setup.js'))}],
    ${hasSequencer ? `testSequencer: ${JSON.stringify(sequencer)},` : ''}
  };
};
`);
  return config;
}

function assertionLine(file: string, stack: string): string {
  for (const frame of stack.split('\n').slice(1)) {
    const index = frame.lastIndexOf(`${file}:`);
    if (index === -1) continue;
    const location = /^:(\d+):\d+/.exec(frame.slice(index + file.length));
    if (!location) continue;
    try {
      return readFileSync(file, 'utf8').split('\n')[Number(location[1]) - 1]?.trim() ?? '';
    } catch {
      return '';
    }
  }
  return '';
}

export function fingerprint(file: string, failure: string): ErrorFingerprint {
  const at = failure.search(/\n[ \t]+at /);
  const head = at === -1 ? failure : failure.slice(0, at);
  const match = /^([A-Za-z_$][\w$]*)(?: \[[^\]\n]+\])?: ([\s\S]*)$/.exec(head);
  return { name: match?.[1] ?? 'Error', message: (match?.[2] ?? head).trim(), assertion: assertionLine(file, failure) };
}

const statuses: Record<string, TestStatus> = { passed: 'passed', failed: 'failed', pending: 'pending', skipped: 'skipped', disabled: 'skipped', todo: 'todo' };

export function readReport(cwd: string, report: JestReport | undefined, code: number): FrameworkTest[] | undefined {
  if (!report?.numTotalTests || report.wasInterrupted !== false || report.numRuntimeErrorTestSuites !== 0
    || !Array.isArray(report.testResults) || report.testResults.length !== report.numTotalTestSuites) return;
  const root = realpathSync(cwd);
  const tests: FrameworkTest[] = [];
  const occurrences = new Map<string, number>();
  for (const suite of report.testResults) {
    const file = relative(root, suite.name);
    if (!file || isAbsolute(file) || file === '..' || file.startsWith(`..${sep}`)) return;
    if (!['passed', 'failed', 'pending', 'focused'].includes(suite.status) || /Test suite failed to run/.test(suite.message ?? '')) return;
    const start = tests.length;
    for (const result of suite.assertionResults) {
      const status = Object.hasOwn(statuses, result.status) ? statuses[result.status] : undefined;
      if (!status || typeof result.title !== 'string' || !Array.isArray(result.ancestorTitles)) return;
      const failure = result.failureMessages?.[0];
      if (status === 'failed' && typeof failure !== 'string') return;
      const base = `${file.split(sep).join('/')} > ${[...result.ancestorTitles, result.title].join(' > ')}`;
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      tests.push({
        id: occurrence === 1 ? base : `${base} (#${occurrence})`, status,
        ...(status === 'failed' && { error: fingerprint(suite.name, failure!) }),
      });
    }
    if (suite.status === 'failed' && !tests.slice(start).some((test) => test.status === 'failed')) return;
  }
  const count = (...wanted: TestStatus[]) => tests.filter((test) => wanted.includes(test.status)).length;
  const failed = count('failed') > 0;
  if (tests.length !== report.numTotalTests || count('passed') !== report.numPassedTests || count('failed') !== report.numFailedTests
    || count('pending', 'skipped') !== report.numPendingTests || count('todo') !== report.numTodoTests
    || report.success === failed || code !== (failed ? 1 : 0) || (!failed && !count('passed'))) return;
  return tests;
}

function suite(cwd: string, seed: number, scratch: string): Invocation {
  return { file: process.execPath, args: [...common(cwd, scratch), '--randomize', `--seed=${seed}`], env: { FORCE_COLOR: '0' } };
}

function trial(cwd: string, test: TestSelection, scratch: string, trigger?: TrialTrigger): Invocation {
  const args = [...common(cwd, scratch), '--runInBand', '--runTestsByPath', resolve(cwd, test.file), `--testNamePattern=${namePattern(test)}`];
  if (trigger) args.push(`--config=${triggerConfig(cwd, trigger.id, scratch)}`);
  return { file: process.execPath, args, env: { FORCE_COLOR: '0' } };
}

function read(cwd: string, scratch: string, code: number): FrameworkTest[] | undefined {
  try {
    return readReport(cwd, readJson<JestReport>(reportFile(scratch)), code);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
  }
}

const nameOf = (node: ts.Node) => ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
const envRead = (node: ts.Node, key: string): boolean => ts.isPropertyAccessExpression(node) && node.name.text === key
  && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'env' && nameOf(node.expression.expression) === 'process';
const sourceExtensions = ['', '.js', '.cjs', '.mjs', '.ts', '.tsx', '.mts', '.cts', '.jsx'];

function projectSource(worktree: string, destination: string): boolean {
  if (!destination.startsWith('src/') || destination.split('/').includes('node_modules')) return false;
  try {
    const root = realpathSync(worktree);
    const src = join(root, 'src');
    if (realpathSync(src) !== src) return false;
    const base = join(root, ...destination.split('/'));
    const candidates = [...sourceExtensions.map((ext) => base + ext), ...sourceExtensions.slice(1).map((ext) => join(base, `index${ext}`))];
    return candidates.some((candidate) => {
      try {
        const actual = realpathSync(candidate);
        return actual === candidate && statSync(actual).isFile();
      } catch { return false; }
    });
  } catch { return false; }
}

export function validateTrigger(worktree: string, id: string, files: Map<string, string>): void {
  const folder = `repro/${id}/`;
  for (const [path, entry] of files) {
    const refuse = (message: string): never => { throw new Error(`Deterministic setup ${path}: ${message}`); };
    if (!/\.(?:c?js|mjs)$/.test(path)) refuse('only JavaScript source (.js, .cjs, .mjs) is supported');
    const text = Buffer.from(entry.slice(entry.indexOf(':') + 1), 'base64').toString('utf8');
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const local = (specifier: string) => {
      if (!specifier.startsWith('.')) return false;
      const destination = posix.normalize(posix.join(posix.dirname(path), specifier));
      if (destination.startsWith(folder)) return ['', '.js', '.cjs', '.mjs'].some((ext) => files.has(destination + ext));
      return projectSource(worktree, destination);
    };
    const checkModule = (specifier: string) => {
      if (!(jestAllowedModules as readonly string[]).includes(specifier) && !local(specifier)) refuse(`unsupported runtime import ${specifier}`);
    };
    const append = new Map<string, string>();
    const logPaths = new Set<string>();
    const declarations = new Map<string, number>();
    const jestNames = new Set(['jest']);
    const appendBinding = (name: ts.Identifier, property?: ts.Node) => {
      const operation = property ? nameOf(property) : name.text;
      if (!operation || !/^(?:appendFile|appendFileSync)$/.test(operation)) refuse('filesystem writes may only append to SCHEDULE_LOG');
      append.set(name.text, operation!);
    };
    function collect(node: ts.Node) {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node)
        || ts.isClassDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
        declarations.set(node.name.text, (declarations.get(node.name.text) ?? 0) + 1);
        if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)
          && node.initializer && envRead(node.initializer, 'SCHEDULE_LOG')) logPaths.add(node.name.text);
      }
      ts.forEachChild(node, collect);
    }
    collect(source);
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node)) {
        const specifier = nameOf(node.moduleSpecifier) ?? refuse('import specifier must be a string literal');
        const clause = node.importClause;
        if (fsModules.includes(specifier)) {
          if (clause?.name || !clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) refuse('filesystem imports must name an append operation');
          for (const item of (clause!.namedBindings as ts.NamedImports).elements) appendBinding(item.name, item.propertyName ?? item.name);
        } else {
          checkModule(specifier);
          if (specifier === '@jest/globals' && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const item of clause.namedBindings.elements) if ((item.propertyName ?? item.name).text === 'jest') jestNames.add(item.name.text);
          }
        }
        return;
      }
      if (ts.isImportEqualsDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)
        || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
        refuse('dynamic code loading and re-exports are not allowed');
      }
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression) && !ts.isNumericLiteral(node.argumentExpression)) {
        refuse('computed property access is not allowed');
      }
      if ((ts.isPropertyAccessExpression(node) && node.name.text === 'constructor')
        || (ts.isElementAccessExpression(node) && nameOf(node.argumentExpression) === 'constructor')) {
        refuse('constructor access is not allowed');
      }
      const propertyName = ts.isIdentifier(node) && ((ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        || ((ts.isPropertyAssignment(node.parent) || ts.isMethodDeclaration(node.parent) || ts.isPropertyDeclaration(node.parent)) && node.parent.name === node));
      if (ts.isIdentifier(node) && !propertyName) {
        if (/^(?:eval|Function|globalThis|global|Reflect|Proxy|Bun|Deno|getBuiltinModule|binding|mainModule|__non_webpack_require__)$/.test(node.text)) {
          refuse('dynamic code loading and global access are not allowed');
        }
        if (node.text === 'module' && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text === 'exports')) {
          refuse('module access is limited to module.exports');
        }
        if (node.text === 'require') {
          const call = node.parent;
          if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 1 || !ts.isStringLiteralLike(call.arguments[0])) {
            return refuse('require must be called with one string literal');
          }
          const specifier = call.arguments[0].text;
          if (fsModules.includes(specifier)) {
            const declaration = call.parent;
            if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== call || !ts.isObjectBindingPattern(declaration.name)) {
              return refuse('filesystem imports must name an append operation');
            }
            for (const element of declaration.name.elements) {
              if (!ts.isIdentifier(element.name) || element.dotDotDotToken || element.initializer) return refuse('filesystem imports must name an append operation');
              appendBinding(element.name, element.propertyName ?? element.name);
            }
          } else {
            checkModule(specifier);
            const declaration = call.parent;
            if (specifier === '@jest/globals' && ts.isVariableDeclaration(declaration) && ts.isObjectBindingPattern(declaration.name)) {
              for (const element of declaration.name.elements) {
                if (ts.isIdentifier(element.name) && nameOf(element.propertyName ?? element.name) === 'jest') jestNames.add(element.name.text);
              }
            }
          }
        }
        if (node.text === 'process') {
          const env = node.parent;
          const access = env.parent;
          if (!ts.isPropertyAccessExpression(env) || env.expression !== node || env.name.text !== 'env'
            || !ts.isPropertyAccessExpression(access) || access.expression !== env || !/^(?:DETERMINISTIC|SCHEDULE_LOG)$/.test(access.name.text)) {
            return refuse('process access is limited to reading the schedule environment');
          }
          const use = access.parent;
          if (ts.isDeleteExpression(use) || ts.isPrefixUnaryExpression(use) || ts.isPostfixUnaryExpression(use)
            || (ts.isBinaryExpression(use) && use.left === access && use.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
              && use.operatorToken.kind <= ts.SyntaxKind.LastAssignment)) refuse('the schedule environment is read-only');
        }
        if (append.has(node.text) && !ts.isBindingElement(node.parent) && !ts.isImportSpecifier(node.parent)) {
          if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) return refuse('append must be called directly');
          const args = node.parent.arguments;
          const alias = args[0] && nameOf(args[0]);
          if (!args[0] || (!envRead(args[0], 'SCHEDULE_LOG') && !(alias && logPaths.has(alias) && declarations.get(alias) === 1))
            || args.length < 2 || (append.get(node.text) === 'appendFileSync' ? args.length !== 2 : args.length > 3)) {
            refuse('filesystem writes may only append to SCHEDULE_LOG without write options');
          }
          if (args.length === 3 && !ts.isArrowFunction(args[2]) && !ts.isFunctionExpression(args[2])) refuse('append callback must be a function');
        }
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && jestNames.has(node.expression.text)) {
        const member = node.name.text;
        if (/^(?:retryTimes|setTimeout)$/.test(member)) refuse(`jest.${member} is not allowed`);
        if (/^(?:mock|doMock|unmock|dontMock|setMock|requireActual|requireMock|createMockFromModule|unstable_mockModule)$/.test(member)) {
          const call = node.parent;
          const specifier = ts.isCallExpression(call) && call.expression === node && call.arguments[0] && ts.isStringLiteralLike(call.arguments[0])
            ? call.arguments[0].text : undefined;
          if (!specifier?.startsWith('.') || !projectSource(worktree, posix.normalize(posix.join(posix.dirname(path), specifier)))) {
            refuse('module mocks must target project src files');
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

const jestOnly = (text: string) => ({
  failing: text.match(/\.failing\b/g)?.length ?? 0,
  retries: text.match(/\bretryTimes\b/g)?.length ?? 0,
});

function diffPolicy(path: string, before: string, after: string): string | undefined {
  const reason = sharedDiffPolicy(path, before, after);
  if (reason) return reason;
  const old = jestOnly(before), next = jestOnly(after);
  if (next.failing > old.failing) return 'skips or filters a test';
  if (next.retries > old.retries) return 'adds a test retry setting or helper';
}

const triggerTask = (id: string) => `Create repro/${id}/setup.js, a CommonJS file. The crew runs the selected test with Jest, using the project's own Jest config plus repro/${id}/setup.js appended to setupFilesAfterEnv, so it runs inside the test file's module registry just before the test file. Only the selected test runs (--runTestsByPath <file> --testNamePattern <its full name>), other tests in the file are skipped. To change clock or timing, patch the project module the test uses (require it by a relative path to src/ and wrap a function or a prototype method), or use jest.mock with a literal src/ path. If file order matters, you may also add repro/${id}/sequencer.js exporting a class that extends require('@jest/test-sequencer').default; the crew sets it as testSequencer when it exists. Do not write a Jest config.
Allowed setup contents:
- require or import only: ${jestAllowedModules.join(', ')}; relative paths to project src/ files or other .js files in this repro folder; fs or node:fs only as const { appendFileSync } = require('node:fs') for appending to SCHEDULE_LOG.
- process only as reads of process.env.DETERMINISTIC and process.env.SCHEDULE_LOG. module only as module.exports.
- No eval, Function, globalThis, global, Reflect, Proxy, dynamic import, require of a non-literal, computed property access like obj[key], constructor access, jest.retryTimes or jest.setTimeout. Leave only .js or .cjs files in the folder.
`;

function rerun(test: TestSelection, id: string): string {
  return `DETERMINISTIC=on SCHEDULE_LOG="$(mktemp)" node node_modules/jest/bin/jest.js --ci --no-cache --runInBand --runTestsByPath ${shellQuote(`./${test.file}`)} --testNamePattern=${shellQuote(namePattern(test))} --setupFilesAfterEnv ${shellQuote(`./repro/${id}/setup.js`)}`;
}

function imports(file: string, text: string): string[] {
  const candidates: string[] = [];
  for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
    if (!/^\.\.?\//.test(fileName)) continue;
    const path = posix.normalize(posix.join(posix.dirname(file), fileName));
    if (path.startsWith('../')) continue;
    const stem = path.replace(/\.[cm]?[jt]sx?$/, '');
    candidates.push(path, ...sourceExtensions.slice(1).flatMap((ext) => [stem + ext, `${path}/index${ext}`]));
  }
  return [...new Set(candidates)];
}

export const jest: Framework = {
  name: 'jest',
  language: 'JavaScript',
  sourceFile: codePath,
  testFile: testPath,
  protectedFile: (path) => /(?:^|\/)(?:jest\.config\.[^/]+|jest\.preset\.[^/]+|babel\.config\.[^/]+|\.babelrc(?:\.[^/]+)?|tsconfig[^/]*\.json)$/.test(path),
  suite,
  trial,
  read,
  triggerEntry: 'setup.js',
  validateTrigger,
  triggerTask,
  diffPolicy,
  rerun,
  configFile: (path) => /^jest\.config\.[^/]+$/.test(path),
  imports,
  dependencies: 'node_modules',
};
