import ts from 'typescript';

export const testPath = (path: string) => /(?:(?:^|\/)(?:test|tests|__tests__|spec|specs|__mocks__|test-utils)\/|\.(?:test|spec)\.[^.]+$)/.test(path);
export const codePath = (path: string) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path);
export const protectedPath = (path: string) => /(?:^|\/)(?:\.github|\.circleci|\.buildkite|\.gitlab|\.azure|ci|\.sonar|\.scannerwork)(?:\/|$)/i.test(path)
  || /(?:^|\/)(?:sonar[^/]*\.(?:properties|[jy]son|ya?ml)|\.gitlab-ci\.ya?ml|azure-pipelines[^/]*\.ya?ml|\.travis\.ya?ml|Jenkinsfile|package[^/]*\.json|bun\.lockb?|yarn\.lock|pnpm-(?:lock|workspace)\.ya?ml|npm-shrinkwrap\.json|\.(?:npmrc|yarnrc(?:\.yml)?|pnpmfile\.[cm]?js)|bunfig\.toml|deno\.jsonc?|deno\.lock|lerna\.json|rush\.json)$/i.test(path);

const testCall = /^(?:test|it|describe|suite)$/;
const disabled = /^(?:skip|skipIf|runIf|todo|only|fails)$/;
const timeoutKey = /^(?:timeout|testTimeout|hookTimeout|teardownTimeout)$/;
const retryKey = /^(?:retry|retries|retryTimes)$/;
const sleepCall = /^(?:sleep|delay|latency|setTimeout|setInterval|waitForTimeout|waitForDelay)$/;
const hooks = /^(?:beforeAll|beforeEach|afterAll|afterEach)$/;

function signals(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const names = new Map<string, string>();
  const tests: string[] = [], assertions: string[] = [], skips: string[] = [], retries: string[] = [], sleeps: string[] = [];
  const timeouts = new Map<string, number[]>();
  let proofEnv = false;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    if (!/^(?:vitest|node:assert(?:\/strict)?|assert(?:\/strict)?|(?:node:)?timers(?:\/promises)?)$/.test(module)) continue;
    const clause = statement.importClause;
    if (clause?.name && module.includes('assert')) names.set(clause.name.text, 'assert');
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      if (module === 'vitest') names.set(clause.namedBindings.name.text, '');
      else if (module.includes('assert')) names.set(clause.namedBindings.name.text, 'assert');
    }
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const { name, propertyName } of clause.namedBindings.elements) names.set(name.text, propertyName?.text ?? name.text);
    }
  }
  function chain(node: ts.Expression): string[] {
    if (ts.isIdentifier(node)) {
      const name = names.get(node.text) ?? node.text;
      return name ? [name] : [];
    }
    if (ts.isPropertyAccessExpression(node)) return [...chain(node.expression), node.name.text];
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return [...chain(node.expression), node.argumentExpression.text];
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) return chain(ts.isCallExpression(node) ? node.expression : node.tag);
    return [];
  }
  function timeout(key: string, value: ts.Expression | undefined) {
    if (!value) return;
    const ms = ts.isNumericLiteral(value) ? Number(value.text) : Infinity;
    const values = timeouts.get(key) ?? [];
    values.push(ms === 0 ? Infinity : ms);
    timeouts.set(key, values);
  }
  function visit(node: ts.Node, scope = '') {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && /^(?:DETERMINISTIC|SCHEDULE_LOG)$/.test(node.text)) proofEnv = true;
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) {
        const key = node.name.text;
        if (retryKey.test(key)) retries.push(key);
        if (timeoutKey.test(key) && (key !== 'timeout' || testPath(path) || /config\./.test(path))) {
          timeout(`${key}:${scope}`, ts.isPropertyAssignment(node) ? node.initializer : node.name);
        }
        if (/(?:vite|vitest)\.config\./.test(path) && /^(?:include|exclude|testNamePattern)$/.test(key)) {
          skips.push(`${key}:${ts.isPropertyAssignment(node) ? node.initializer.getText(source) : key}`);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const [base, helper] = chain(node);
      if ((base === 'expect' && helper === 'poll') || (base === 'vi' && helper === 'waitFor')) retries.push(`${base}.${helper}`);
    }
    if (ts.isCallExpression(node)) {
      const [base = '', ...parts] = chain(node.expression);
      const last = parts.at(-1) ?? base;
      const name = node.arguments[0];
      const title = name && ts.isStringLiteralLike(name) ? name.text : undefined;
      const isTest = testCall.test(base);
      const prefixed = /^(?:x|f)(?:it|test|describe)$/.test(base);
      const modifierFactory = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if ((isTest || prefixed) && !modifierFactory) {
        scope = JSON.stringify([scope, prefixed ? base.slice(1) : base, title ?? name?.getText(source) ?? '']);
        tests.push(scope);
      }
      if ((isTest && parts.some((part) => disabled.test(part))) || /^(?:x|f)(?:it|test|describe)$/.test(base)) skips.push(last);
      if ((base === 'expect' && parts.some((part) => /^(?:to[A-Z]|fail$)/.test(part))) || /^assert(?:[A-Z]|$)/.test(base)) {
        assertions.push(`${scope}:${parts.includes('not') ? 'not.' : ''}${last}`);
      }
      if (retryKey.test(last) || /^(?:setConfig|configure)$/.test(last) && node.arguments.some((arg) => /\bretry\b/.test(arg.getText(source)))) retries.push(last);
      const testTimeout = last === 'setTimeout' && (base === 'vi' || base === 'jest');
      if (!testTimeout && sleepCall.test(last)) sleeps.push(last);
      if (testTimeout) timeout(`${last}:${scope}`, name);
      if (isTest && (title !== undefined || ts.isCallExpression(node.expression) || ts.isTaggedTemplateExpression(node.expression))) {
        const [, second, third] = node.arguments;
        const options = second && ts.isNumericLiteral(second) ? second : third;
        if (options && !ts.isFunctionLike(options) && !ts.isObjectLiteralExpression(options)) timeout(`test:${scope}`, options);
      }
      if (hooks.test(base)) timeout(`hook:${scope}`, node.arguments[1]);
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  }
  visit(source);
  return { tests, assertions, skips, retries, sleeps, timeouts, proofEnv };
}

function added(before: string[], after: string[]): boolean {
  const available = [...before];
  return after.some((value) => {
    const index = available.indexOf(value);
    if (index === -1) return true;
    available.splice(index, 1);
    return false;
  });
}

export function diffPolicy(path: string, before: string, after: string): string | undefined {
  const old = signals(path, before), next = signals(path, after);
  if (added(next.tests, old.tests) || testPath(path) && before && !after) return 'deletes or renames a test';
  if (added(old.skips, next.skips)) return 'skips or filters a test';
  if (added(next.assertions, old.assertions)) return 'removes an assertion';
  if (added(old.retries, next.retries)) return 'adds a test retry setting or helper';
  if (!testPath(path) && next.proofEnv) return 'reads a proof-only environment variable';
  const ordered = (values: number[] = []) => [...values].sort((a, b) => b - a);
  const raised = [...new Set([...old.timeouts.keys(), ...next.timeouts.keys()])].some((key) => {
    const fallback = /^(?:hook|hookTimeout|teardownTimeout):/.test(key) ? 10_000 : 5_000;
    const previous = ordered(old.timeouts.get(key)), current = ordered(next.timeouts.get(key));
    for (let i = 0; i < Math.max(previous.length, current.length); i++) {
      if ((current[i] ?? fallback) > (previous[i] ?? fallback)) return true;
    }
    return false;
  });
  if (raised) return 'raises a timeout';
  if (added(old.sleeps, next.sleeps)) return 'adds a sleep or timer';
}
