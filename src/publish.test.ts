import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flakeId } from './agents/gatekeeper-pr.ts';
import { writeJson } from './files.ts';
import { parsePublishArgs, runPublish } from './publish.ts';

const testId = 'src/orders.test.ts > checkout > sells the last item only once';
const id = flakeId(testId);
const counts = (passed: number, failed: number) => ({ total: passed + failed, passed, failed, fired: passed + failed });
let roots: string[] = [];
afterEach(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); roots = []; });

function night(outcome: Record<string, unknown> = { verdict: 'proved' }, state: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'publish-'));
  roots.push(root);
  const dir = join(root, 'n1');
  mkdirSync(join(dir, 'work-flake', 'r1'), { recursive: true });
  writeJson(join(dir, 'night.json'), { startedAt: 1 });
  writeJson(join(dir, 'queue.json'), [{ commit: 'c', testId, attempts: 1, status: outcome.verdict, runId: 'r1', outcome }]);
  writeJson(join(dir, 'work-flake', 'r1', 'state.json'), {
    outcome, before: { failures: 9, total: 100 }, trigger: { unfixedOn: counts(0, 20) },
    proof: { verdict: 'proved', tree: { path: '/w', target: '/t', commit: 'c', dependencies: 'd' }, paths: ['src/shop.ts'],
      fixedOn: counts(20, 0), fixedNormal: counts(32, 0) },
    diagnosis: { testId, cause: 'race', bugIsIn: 'app', evidence: ['stock check and decrement are split'], howToForceIt: 'x',
      userImpact: 'two buyers can get the last item', confidence: 'high' },
    ...state,
  });
  return root;
}

describe('open-pr', () => {
  it('parses arguments', () => {
    expect(parsePublishArgs([])).toEqual({ night: undefined, flake: undefined, post: false });
    expect(parsePublishArgs(['--night', 'n1', '--flake', id, '--post'])).toEqual({ night: 'n1', flake: id, post: true });
    expect(() => parsePublishArgs(['--post'])).toThrow('Usage');
    expect(() => parsePublishArgs(['--flake', 'nope'])).toThrow('Invalid flake id');
    expect(() => parsePublishArgs(['--night', '../x'])).toThrow();
  });

  it('writes a preview and posts nothing without --post', async () => {
    const root = night();
    const publish = vi.fn();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runPublish({ night: 'n1', flake: undefined, post: false }, root, publish)).toEqual([{ id }]);
    expect(publish).not.toHaveBeenCalled();
    const preview = readFileSync(join(root, 'n1', 'work-flake', 'r1', 'pr-preview.md'), 'utf8');
    expect(preview).toContain('# Fix intermittent failure in checkout > sells the last item only once');
    expect(preview).toContain('Before:   failed 9 of 100 normal runs');
    expect(preview).toContain('Fixed:    passed 20 of 20 with the trigger, 32 of 32 without');
    expect(preview).toContain('SonarQube: pending');
  });

  it('posts one named flake with --post', async () => {
    const root = night();
    const publish = vi.fn(async (_options: unknown) => ({ url: 'https://github.com/o/r/pull/1', gate: 'passed' as const }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runPublish({ night: 'n1', flake: id, post: true }, root, publish))
      .toEqual([{ id, url: 'https://github.com/o/r/pull/1', gate: 'passed' }]);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][0]).toMatchObject({ paths: ['src/shop.ts'], records: { before: { failures: 9, total: 100 } } });
    await expect(runPublish({ night: 'n1', flake: id, post: true }, root, publish)).rejects.toThrow('No unpublished');
    expect(publish).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(join(root, 'n1', 'queue.json'), 'utf8'))[0].outcome.url).toBe('https://github.com/o/r/pull/1');
  });

  it('skips fixes that were not proved, were already posted, or lack records', async () => {
    const publish = vi.fn();
    await expect(runPublish({ night: 'n1', flake: id, post: true }, night({ verdict: 'needs_human' }), publish)).rejects.toThrow('No unpublished');
    await expect(runPublish({ night: 'n1', flake: id, post: true }, night({ verdict: 'proved', url: 'u' }), publish)).rejects.toThrow('No unpublished');
    await expect(runPublish({ night: 'n1', flake: id, post: true }, night(undefined, { before: undefined }), publish)).rejects.toThrow('No unpublished');
    expect(publish).not.toHaveBeenCalled();
  });
});
