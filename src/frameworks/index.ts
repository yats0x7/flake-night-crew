import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { go } from './go.ts';
import { jest } from './jest.ts';
import { pytest } from './pytest.ts';
import type { Framework, FrameworkName } from './types.ts';

export const adapters: Record<Framework['name'], Framework> = { jest, pytest, go };

function packageJson(dir: string): { dependencies?: object; devDependencies?: object } | undefined {
  try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { return undefined; }
}

// Works on a target checkout or a worktree of it, since both hold the same tracked files.
export function detectFramework(dir: string): FrameworkName {
  if (existsSync(join(dir, 'go.mod'))) return 'go';
  const pkg = packageJson(dir);
  if (!pkg) {
    if (['pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini', 'conftest.py'].some((file) => existsSync(join(dir, file)))) return 'pytest';
    return 'vitest';
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (Object.hasOwn(deps, 'vitest')) return 'vitest';
  if (Object.hasOwn(deps, 'jest')) return 'jest';
  return 'vitest';
}

// undefined means Vitest, which keeps the original code paths.
export function frameworkFor(dir: string): Framework | undefined {
  const name = detectFramework(dir);
  return name === 'vitest' ? undefined : adapters[name];
}
