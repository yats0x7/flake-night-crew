import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { triggerFiles } from './trigger-files.ts';

let dir: string;
const id = 'test';
const config = (overrides: string) => `import { defineConfig, mergeConfig } from 'vitest/config';
import base from '../../vitest.config.ts';
export default mergeConfig(base, defineConfig(${overrides}));`;
const write = (path: string, text: string) => writeFileSync(join(dir, 'repro', id, path), text);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'setup-policy-'));
  mkdirSync(join(dir, 'repro', id), { recursive: true });
  writeFileSync(join(dir, 'vitest.config.ts'), `export default { test: { include: ['src/**/*.test.ts'] } };`);
  write('vitest.config.ts', config('{ test: { setupFiles: [] } }'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each(['order', 'race'])('accepts the existing %s fixture', (name) => {
  cpSync(fileURLToPath(new URL(`../../fixtures/triggers/${name}`, import.meta.url)), join(dir, 'repro', name), { recursive: true });
  expect(triggerFiles(dir, name).size).toBe(2);
});

it('allows a root override that resolves from the repro config to the worktree root', () => {
  write('vitest.config.ts', `import { fileURLToPath } from 'node:url';\n${config('{ root: fileURLToPath(new URL("../../", import.meta.url)) }')}`);
  expect(triggerFiles(dir, id).size).toBe(1);
});

it.each(['../', '../../../'])('rejects root override URL %s', (specifier) => {
  write('vitest.config.ts', `import { fileURLToPath } from 'node:url';\n${config(`{ root: fileURLToPath(new URL(${JSON.stringify(specifier)}, import.meta.url)) }`)}`);
  expect(() => triggerFiles(dir, id)).toThrow('configuration override root is not allowed');
});

it('rejects a non-literal root override URL', () => {
  write('vitest.config.ts', `import { fileURLToPath } from 'node:url';\n${config('{ root: fileURLToPath(new URL(rootPath, import.meta.url)) }')}`);
  expect(() => triggerFiles(dir, id)).toThrow('configuration override root is not allowed');
});

it('accepts a DETERMINISTIC conditional with independently valid object branches', () => {
  write('vitest.config.ts', config('{ test: process.env.DETERMINISTIC === "on" ? { setupFiles: [] } : {} }'));
  expect(triggerFiles(dir, id).size).toBe(1);
});

it.each([
  '{ test: { ...(process.env.DETERMINISTIC === "on" && { setupFiles: [] }) } }',
  '{ test: { ...(process.env.DETERMINISTIC === "on" ? { setupFiles: [] } : {}) } }',
])('accepts a switched-on spread of explicit keys: %s', (overrides) => {
  write('vitest.config.ts', config(overrides));
  expect(triggerFiles(dir, id).size).toBe(1);
});

it.each([
  ['{ test: { ...(process.env.OTHER === "on" && { setupFiles: [] }) } }', 'configuration condition'],
  ['{ test: { ...(process.env.DETERMINISTIC === "on" && other) } }', 'explicit object literals'],
  ['{ test: { ...(process.env.DETERMINISTIC === "on" && { plugins: [] }) } }', 'override plugins'],
  ['{ ...(process.env.DETERMINISTIC === "on" && { resolve: {} }) }', 'override resolve'],
  ['{ test: { ...(process.env.DETERMINISTIC === "on" || { setupFiles: [] }) } }', 'explicit keys'],
])('rejects spread config override %s', (overrides, reason) => {
  write('vitest.config.ts', config(overrides));
  expect(() => triggerFiles(dir, id)).toThrow(reason);
});

it.each([
  ['process.env.SCHEDULE_LOG === "on" ? { setupFiles: [] } : {}', 'configuration condition'],
  ['process.env.DETERMINISTIC ? { setupFiles: [] } : {}', 'configuration condition'],
  ['true ? { setupFiles: [] } : {}', 'configuration condition'],
  ['process.env.DETERMINISTIC === "on" ? { setupFiles: [] } : other', 'explicit object literals'],
  ['process.env.DETERMINISTIC === "on" ? { setupFiles: [] } : { plugins: [] }', 'override plugins'],
])('rejects conditional config override %s', (expression, reason) => {
  write('vitest.config.ts', config(`{ test: ${expression} }`));
  expect(() => triggerFiles(dir, id)).toThrow(reason);
});

it.each([
  ['{ resolve: { alias: { app: "stub" } } }', 'override resolve'],
  ['{ plugins: [] }', 'override plugins'],
  ["{ test: { include: ['other.test.ts'] } }", 'include differs'],
  ['{ test: { include: process.env.INCLUDE } }', 'include differs'],
  ['{ test: { ...other } }', 'explicit keys'],
  ['other', 'explicit object literals'],
  ['{ [key]: [] }', 'computed'],
])('rejects config override %s', (overrides, reason) => {
  write('vitest.config.ts', config(overrides));
  expect(() => triggerFiles(dir, id)).toThrow(reason);
});

it('allows the same literal test include and append to the named log', () => {
  write('vitest.config.ts', config("{ test: { include: ['src/**/*.test.ts'] } }"));
  write('setup.ts', `import { appendFileSync as append } from 'node:fs';
const log = process.env.SCHEDULE_LOG;
if (log) append(log, 'fired\\n');`);
  expect(triggerFiles(dir, id).size).toBe(2);
});

it('allows importing AsyncLocalStorage from node:async_hooks', () => {
  write('setup.ts', `import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();`);
  expect(triggerFiles(dir, id).size).toBe(2);
});

it('allows static imports from project src files', () => {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/shop.ts'), 'export class Shop {}');
  write('setup.ts', `import { Shop } from '../../src/shop.ts'; void Shop;`);
  expect(triggerFiles(dir, id).size).toBe(2);
});

it.each([
  '../../src/../package.json',
  '../../../src/shop.ts',
])('rejects static imports outside project src: %s', (specifier) => {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/shop.ts'), 'export class Shop {}');
  write('setup.ts', `import value from '${specifier}'; void value;`);
  expect(() => triggerFiles(dir, id)).toThrow(`unsupported runtime import ${specifier}`);
});

it('rejects static imports that pass through node_modules', () => {
  mkdirSync(join(dir, 'src/node_modules/pkg'), { recursive: true });
  writeFileSync(join(dir, 'src/node_modules/pkg/index.ts'), 'export const value = true;');
  write('setup.ts', `import { value } from '../../src/node_modules/pkg/index.ts'; void value;`);
  expect(() => triggerFiles(dir, id)).toThrow('unsupported runtime import');
});

it('rejects static imports through symlinks', () => {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/real.ts'), 'export class Shop {}');
  symlinkSync('real.ts', join(dir, 'src/shop.ts'));
  write('setup.ts', `import { Shop } from '../../src/shop.ts'; void Shop;`);
  expect(() => triggerFiles(dir, id)).toThrow('unsupported runtime import');
});

it('still rejects dynamic imports of project src files', () => {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/shop.ts'), 'export class Shop {}');
  write('setup.ts', `await import('../../src/shop.ts');`);
  expect(() => triggerFiles(dir, id)).toThrow('dynamic code loading');
});

it.each(['importActual', 'importMock'])('rejects %s calls outside project src files', (method) => {
  for (const module of ['node:fs', 'vitest', '../../package.json']) {
    write('setup.ts', `import { vi } from 'vitest'; await vi.${method}(${JSON.stringify(module)});`);
    expect(() => triggerFiles(dir, id)).toThrow('project src files');
  }
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/app.ts'), 'export const app = true;');
  write('setup.ts', `import { vi } from 'vitest'; await vi.${method}('../../src/app.ts');`);
  expect(triggerFiles(dir, id).size).toBe(2);
});

it('rejects aliased dynamic imports', () => {
  write('setup.ts', `import { vi } from 'vitest'; const load = vi.importActual; await load('node:fs');`);
  expect(() => triggerFiles(dir, id)).toThrow('project src files');
});

it.each(['[].constructor.constructor("return process")()', "[][ 'constructor' ]"])('rejects constructor access: %s', (expression) => {
  write('setup.ts', `${expression};`);
  expect(() => triggerFiles(dir, id)).toThrow('constructor access');
});

it.each([
  ["import { writeFileSync } from 'node:fs'; writeFileSync('app.ts', 'changed');", 'only append'],
  ["import fs from 'node:fs'; fs.writeFileSync('app.ts', 'changed');", 'name an append operation'],
  ["import { appendFileSync as append } from 'node:fs'; append('app.ts', 'changed');", 'only append'],
  ["import { appendFileSync as append } from 'node:fs'; append(process.env.SCHEDULE_LOG, 'fired', { flag: 'w' });", 'write options'],
  ["import { appendFile } from 'node:fs'; appendFile(process.env.SCHEDULE_LOG, 'fired', options);", 'callback'],
  ["import { appendFileSync } from 'node:fs'; const writer = appendFileSync;", 'called directly'],
  ["process.env.SCHEDULE_LOG = 'app.ts';", 'read-only'],
  ["Object.assign(process.env, unknown);", 'limited to reading'],
  ["await import('node:fs');", 'dynamic code loading'],
  ["import program from 'node:child_process';", 'unsupported runtime import'],
  ["export { writeFileSync } from 'node:fs';", 're-exports'],
])('rejects unapproved filesystem capabilities (%#)', (script, reason) => {
  write('setup.ts', script);
  expect(() => triggerFiles(dir, id)).toThrow(reason);
});

it('requires the supported file types and a default export', () => {
  write('vitest.config.ts', 'export const thing = {};');
  expect(() => triggerFiles(dir, id)).toThrow('missing default');
  write('setup.json', '{}');
  expect(() => triggerFiles(dir, id)).toThrow('only JavaScript or TypeScript');
});

it.each([
  ['const key = "constr" + "uctor"; const x = ({} as Record<string, unknown>)[key];', 'computed property access is not allowed'],
  ['const x = Reflect.ownKeys({});', 'reflection is not allowed'],
])('rejects %s', (code, message) => {
  write('trigger.ts', code);
  write('vitest.config.ts', config('{ test: { setupFiles: ["./repro/test/trigger.ts"] } }'));
  expect(() => triggerFiles(dir, id)).toThrow(message);
});
