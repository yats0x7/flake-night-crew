import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { codePath } from './diff-policy.ts';

const nameOf = (node: ts.Node) => ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
export const triggerFilesystemModules = ['fs', 'node:fs', 'fs/promises', 'node:fs/promises'] as const;
export const triggerAllowedModules = ['vitest', 'vitest/config', 'vitest/node', 'vitest/runners',
  'path', 'node:path', 'url', 'node:url', 'timers', 'node:timers', 'timers/promises', 'node:timers/promises',
  'async_hooks', 'node:async_hooks'] as const;
export const triggerConfigKeys = ['test', 'root'] as const;
export const triggerTestConfigKeys = ['sequence', 'setupFiles', 'runner'] as const;
const fsModule = new RegExp(`^(?:${triggerFilesystemModules.join('|')})$`);
const modules = new RegExp(`^(?:${triggerAllowedModules.join('|')})$`);
const configNames = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs',
  'vitest.config.cts', 'vitest.config.cjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs'];

function literalList(node: ts.Node) {
  if (ts.isArrayLiteralExpression(node) && node.elements.every(ts.isStringLiteralLike)) return JSON.stringify(node.elements.map(nameOf));
}

function projectInclude(worktree: string) {
  for (const path of configNames) {
    let text: string;
    try { text = readFileSync(join(worktree, path), 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const exported = source.statements.find(ts.isExportAssignment)?.expression;
    const config = exported && ts.isCallExpression(exported) && nameOf(exported.expression) === 'defineConfig' ? exported.arguments[0] : exported;
    const valueAt = (node: ts.Expression | undefined, key: string) => {
      if (!node || !ts.isObjectLiteralExpression(node)) return;
      const properties = node.properties.filter(ts.isPropertyAssignment);
      if (properties.length !== node.properties.length || properties.some((p) => nameOf(p.name) === undefined)) return;
      return properties.filter((p) => nameOf(p.name) === key).at(-1)?.initializer;
    };
    const include = valueAt(valueAt(config, 'test'), 'include');
    return include && literalList(include);
  }
}

const scheduleLog = (node: ts.Node): boolean => ts.isPropertyAccessExpression(node) && node.name.text === 'SCHEDULE_LOG'
  && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'env' && nameOf(node.expression.expression) === 'process';

function projectSource(worktree: string, path: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const destination = posix.normalize(posix.join(posix.dirname(path), specifier));
  if (!destination.startsWith('src/')) return false;
  const root = realpathSync(worktree);
  const candidates = [destination, `${destination}.ts`, `${destination}.tsx`, `${destination}.js`, `${destination}.jsx`,
    `${destination}/index.ts`, `${destination}/index.tsx`, `${destination}/index.js`, `${destination}/index.jsx`];
  return candidates.some((candidate) => {
    try {
      const file = join(root, ...candidate.split('/'));
      const actual = realpathSync(file);
      const rel = relative(root, actual);
      return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && statSync(actual).isFile();
    } catch { return false; }
  });
}

function staticProjectSource(worktree: string, path: string, specifier: string): boolean {
  if (!specifier.startsWith('.') || specifier.split('/').includes('node_modules')) return false;
  try {
    const root = realpathSync(worktree);
    const src = join(root, 'src');
    if (realpathSync(src) !== src) return false;
    const importer = resolve(root, path);
    const destination = resolve(importer, '..', specifier);
    const srcRelative = relative(src, destination);
    if (!srcRelative || srcRelative === '..' || srcRelative.startsWith(`..${sep}`) || isAbsolute(srcRelative)) return false;
    if (relative(root, destination).split(sep).includes('node_modules')) return false;
    const candidates = [destination, `${destination}.ts`, `${destination}.tsx`, `${destination}.mts`, `${destination}.cts`,
      `${destination}.js`, `${destination}.jsx`, `${destination}.mjs`, `${destination}.cjs`,
      join(destination, 'index.ts'), join(destination, 'index.tsx'), join(destination, 'index.mts'), join(destination, 'index.cts'),
      join(destination, 'index.js'), join(destination, 'index.jsx'), join(destination, 'index.mjs'), join(destination, 'index.cjs')];
    return candidates.some((candidate) => {
      try {
        const candidateRelative = relative(src, candidate);
        if (!candidateRelative || candidateRelative === '..' || candidateRelative.startsWith(`..${sep}`) || isAbsolute(candidateRelative)
          || relative(root, candidate).split(sep).includes('node_modules')) return false;
        const actual = realpathSync(candidate);
        return actual === candidate && statSync(actual).isFile();
      } catch { return false; }
    });
  } catch { return false; }
}

function accessName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && node.argumentExpression) return nameOf(node.argumentExpression);
}

function isWorktreeRoot(node: ts.Expression, worktree: string, config: string): boolean {
  if (!ts.isCallExpression(node) || node.questionDotToken || nameOf(node.expression) !== 'fileURLToPath' || node.arguments.length !== 1) return false;
  const url = node.arguments[0];
  if (!ts.isNewExpression(url) || nameOf(url.expression) !== 'URL' || url.arguments?.length !== 2) return false;
  const [specifier, base] = url.arguments;
  if (!ts.isStringLiteral(specifier) || !ts.isPropertyAccessExpression(base) || base.name.text !== 'url'
    || !ts.isMetaProperty(base.expression) || base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword
    || base.expression.name.text !== 'meta') return false;
  try {
    const root = realpathSync(worktree);
    const configUrl = pathToFileURL(join(root, config));
    return resolve(fileURLToPath(new URL(specifier.text, configUrl))) === root;
  } catch { return false; }
}

export function validateTrigger(worktree: string, id: string, files: Map<string, string>): void {
  const config = `repro/${id}/vitest.config.ts`;
  const refuse = (path: string, message: string): never => { throw new Error(`Deterministic setup ${path}: ${message}`); };
  for (const [path, entry] of files) {
    if (!codePath(path)) refuse(path, 'only JavaScript or TypeScript source is supported');
    const source = ts.createSourceFile(path, Buffer.from(entry.slice(entry.indexOf(':') + 1), 'base64').toString('utf8'), ts.ScriptTarget.Latest, true);
    const append = new Map<string, string>();
    const logPaths = new Set<string>();
    const declarations = new Map<string, number>();
    let project: string | undefined;
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      if (fsModule.test(specifier)) {
        if (clause?.name || !clause?.namedBindings || !ts.isNamedImports(clause.namedBindings)) refuse(path, 'filesystem imports must name an append operation');
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const item of clause.namedBindings.elements) {
            if (!/^(?:appendFile|appendFileSync)$/.test((item.propertyName ?? item.name).text)) refuse(path, 'filesystem writes may only append to SCHEDULE_LOG');
            append.set(item.name.text, (item.propertyName ?? item.name).text);
          }
        }
      } else if (!modules.test(specifier)) {
        const destination = posix.normalize(posix.join(posix.dirname(path), specifier));
        if (path === config && specifier.startsWith('.') && configNames.includes(destination) && clause?.name) project = clause.name.text;
        else if (!specifier.startsWith('.') || (![destination, `${destination}.ts`, `${destination}.js`].some((name) => files.has(name))
          && !staticProjectSource(worktree, path, specifier))) {
          refuse(path, `unsupported runtime import ${specifier}`);
        }
      }
    }
    function collect(node: ts.Node) {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) {
        declarations.set(node.name.text, (declarations.get(node.name.text) ?? 0) + 1);
        if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)
          && node.initializer && scheduleLog(node.initializer)) logPaths.add(node.name.text);
      }
      ts.forEachChild(node, collect);
    }
    collect(source);
    function checkCondition(condition: ts.Expression) {
      const comparison = ts.isBinaryExpression(condition) && [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].some((kind) => condition.operatorToken.kind === kind);
      const sides = comparison ? [condition.left, condition.right] : [];
      const allowedCondition = sides.some(ts.isStringLiteralLike)
        && sides.some((side) => ts.isPropertyAccessExpression(side) && side.name.text === 'DETERMINISTIC'
          && ts.isPropertyAccessExpression(side.expression) && side.expression.name.text === 'env'
          && nameOf(side.expression.expression) === 'process');
      if (!allowedCondition) refuse(path, 'configuration condition must compare process.env.DETERMINISTIC with a string literal');
    }
    function options(node: ts.Expression, level = ''): void {
      if (ts.isParenthesizedExpression(node)) return options(node.expression, level);
      if (ts.isConditionalExpression(node)) {
        checkCondition(node.condition);
        options(node.whenTrue, level); options(node.whenFalse, level); return;
      }
      if (!level && ts.isCallExpression(node)) {
        const name = nameOf(node.expression);
        if (name === 'defineConfig' && node.arguments.length === 1) return options(node.arguments[0]);
        if (name === 'mergeConfig' && project && node.arguments.length === 2 && nameOf(node.arguments[0]) === project) return options(node.arguments[1]);
      }
      if (!ts.isObjectLiteralExpression(node)) return refuse(path, 'configuration overrides must be explicit object literals');
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          // `...(process.env.DETERMINISTIC === 'on' && { ... })` adds the same explicit keys, only when switched on.
          let spread = property.expression;
          while (ts.isParenthesizedExpression(spread)) spread = spread.expression;
          if (ts.isBinaryExpression(spread) && spread.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
            checkCondition(spread.left);
            options(spread.right, level);
          } else if (ts.isConditionalExpression(spread)) options(spread, level);
          else refuse(path, 'configuration overrides must use explicit keys');
          continue;
        }
        if (!ts.isPropertyAssignment(property)) return refuse(path, 'configuration overrides must use explicit keys');
        const key = nameOf(property.name);
        if (!level && triggerConfigKeys.includes(key as (typeof triggerConfigKeys)[number])) {
          if (key === 'test') options(property.initializer, 'test');
          else if (path !== config || !isWorktreeRoot(property.initializer, worktree, config)) refuse(path, 'configuration override root is not allowed');
        } else if (level === 'test' && key === 'include') {
          const include = literalList(property.initializer);
          if (!include || include !== projectInclude(worktree)) refuse(path, 'test include differs from the project');
        } else if (level !== 'test' || !triggerTestConfigKeys.includes(key as (typeof triggerTestConfigKeys)[number])) {
          refuse(path, `configuration override ${key ?? '(computed)'} is not allowed`);
        }
      }
    }
    let exported = false;
    function visit(node: ts.Node) {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && accessName(node) === 'constructor') {
        refuse(path, 'constructor access is not allowed');
      }
      // A computed key could spell out constructor or a dunder at run time.
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression) && !ts.isNumericLiteral(node.argumentExpression)) {
        refuse(path, 'computed property access is not allowed');
      }
      if (ts.isIdentifier(node) && /^(?:Reflect|Proxy)$/.test(node.text)) refuse(path, 'reflection is not allowed');
      if (ts.isIdentifier(node) && /^(?:importActual|importMock)$/.test(node.text)
        && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        refuse(path, 'dynamic module imports must target project src files');
      }
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        && /^(?:importActual|importMock)$/.test(accessName(node) ?? '')) {
        if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) refuse(path, 'dynamic module imports must target project src files');
        const call = node.parent as ts.CallExpression;
        const specifier = call.arguments.length === 1 && ts.isStringLiteralLike(call.arguments[0]) ? call.arguments[0].text : undefined;
        if (!specifier || !projectSource(worktree, path, specifier)) refuse(path, 'dynamic module imports must target project src files');
      }
      if (ts.isIdentifier(node) && node.text === 'process') {
        const env = node.parent;
        const access = env.parent;
        if (!ts.isPropertyAccessExpression(env) || env.expression !== node || env.name.text !== 'env'
          || !ts.isPropertyAccessExpression(access) || access.expression !== env || !/^(?:DETERMINISTIC|SCHEDULE_LOG)$/.test(access.name.text)) {
          return refuse(path, 'process access is limited to reading the schedule environment');
        }
        const use = access.parent;
        if (ts.isDeleteExpression(use) || ts.isPrefixUnaryExpression(use) || ts.isPostfixUnaryExpression(use)
          || (ts.isBinaryExpression(use) && use.left === access && use.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
            && use.operatorToken.kind <= ts.SyntaxKind.LastAssignment)) refuse(path, 'the schedule environment is read-only');
      }
      if (path === config && ts.isExportAssignment(node)) {
        exported = true;
        options(node.expression);
      }
      if ((ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
        (ts.isIdentifier(node) && /^(?:require|eval|Function|globalThis|Bun|Deno|getBuiltinModule|binding|mainModule)$/.test(node.text)) ||
        ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly || ts.isImportEqualsDeclaration(node)) {
        refuse(path, 'dynamic code loading and re-exports are not allowed');
      }
      if (ts.isIdentifier(node) && append.has(node.text) && !ts.isImportSpecifier(node.parent)) {
        if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) return refuse(path, 'append must be called directly');
        const args = node.parent.arguments;
        const alias = args[0] && nameOf(args[0]);
        const length = args.length;
        if (!args[0] || (!scheduleLog(args[0]) && !(alias && logPaths.has(alias) && declarations.get(alias) === 1))
          || length < 2 || (append.get(node.text) === 'appendFileSync' ? length !== 2 : length > 3)) {
          refuse(path, 'filesystem writes may only append to SCHEDULE_LOG without write options');
        }
        if (length === 3 && !ts.isArrowFunction(args[2]) && !ts.isFunctionExpression(args[2])) refuse(path, 'append callback must be a function');
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (path === config && !exported) refuse(path, 'missing default configuration export');
  }
}
