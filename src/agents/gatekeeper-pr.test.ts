import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkGate, finishPublication, flakeId, openDraft, publishProvedFix } from './gatekeeper-pr.ts';
import { selectTest } from '../proof/trials.ts';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('../git.ts', async (original) => ({ ...await original<typeof import('../git.ts')>(), resolveSystemTool: () => '/opt/homebrew/bin/gh' }));

const url = 'https://github.com/example/shop/pull/42';
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const staged = 'c'.repeat(40);
const oldHead = 'd'.repeat(40);
const test = selectTest("[unit] src/shop.test.ts > stock > sells once");
const branch = `flake/${flakeId(test.id)}`;
const ref = `refs/heads/${branch}`;
const counts = (passed: number, failed: number) => ({ passed, failed, total: passed + failed, invalid: 0, fired: 0 });
const records = {
  test, before: { failures: 3, total: 61 }, unfixedOn: counts(0, 17), fixedOn: counts(17, 0), fixedNormal: counts(83, 0),
  diagnosis: { testId: test.id, cause: 'race', bugIsIn: 'app', evidence: ['src/stock.ts:4 two reads\nthen both write'],
    userImpact: 'Duplicate orders', howToForceIt: 'not part of the PR', confidence: 'high' } as const,
};
const sonar = (conclusion: string) => ({ name: 'SonarQube Quality Gate', status: 'COMPLETED', conclusion });
const withChecks = (statusCheckRollup: object[], headRefOid = head) => ({ headRefOid, statusCheckRollup });
const log = vi.fn();
let pr: object[];
let remote: string;
let remoteTree: string;
let labels: object[];
let checks: object[];
let polls: number;
let localHead: string;
let currentPr: object;
const calls = vi.mocked(execFileSync);
const args = (tool: 'gh' | 'git') => calls.mock.calls.filter(([path]) => path.endsWith(`/${tool}`)).map(([, argv]) => argv as string[]);
const options = () => ({ tree: { path: '/fix', target: '/target', commit: base, dependencies: '' },
  paths: ['src/stock.ts'], records: { ...records, diagnosis: { ...records.diagnosis, evidence: [...records.diagnosis.evidence] } }, log });
const publish = () => publishProvedFix(options());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubEnv('GH_TOKEN', 'do-not-forward');
  vi.stubEnv('GITHUB_TOKEN', 'do-not-forward');
  vi.stubEnv('GIT_AUTHOR_NAME', 'do-not-forward');
  pr = [];
  remote = '';
  remoteTree = staged;
  labels = [];
  checks = [withChecks([sonar('SUCCESS')])];
  polls = 0;
  localHead = base;
  currentPr = { headRefOid: head, isDraft: true, labels: [] };
  log.mockClear();
  calls.mockReset().mockImplementation((file, rawArgs) => {
    const argv = rawArgs as string[];
    const key = argv.slice(0, 2).join(' ');
    if (file.endsWith('/gh')) {
      if (key === 'pr list') return JSON.stringify(pr);
      if (key === 'pr create') return url;
      if (key === 'pr view') return JSON.stringify(argv[4].includes('statusCheckRollup') ? checks[Math.min(polls++, checks.length - 1)] : currentPr);
      if (key === 'label list') return JSON.stringify(labels);
      if (['pr edit', 'pr ready', 'label create'].includes(key)) return '';
    } else {
      if (key === 'remote get-url') return 'git@github.com:example/shop.git';
      if (argv[0] === 'ls-remote') return remote && `${remote}\t${ref}`;
      if (argv[0] === 'write-tree') return staged;
      if (argv[0] === 'rev-parse') return localHead;
      if (argv[0] === 'log') return argv.at(-1) === 'HEAD' ? `${head}\n${staged}\n${base}` : `${remoteTree}\n${base}`;
      if (['--literal-pathspecs', 'commit', 'push', 'fetch'].includes(argv[0])) return '';
    }
    throw new Error(`unexpected command: ${file} ${key}`);
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('stages only reviewed files, publishes a draft, and ignores failing unrelated CI when Sonar passes', async () => {
  checks = [withChecks([{ name: 'Full CI', status: 'COMPLETED', conclusion: 'FAILURE' }, sonar('SUCCESS')])];
  expect(flakeId('abc')).toBe('ba7816bf8f01');
  await expect(publish()).resolves.toEqual({ url, gate: 'passed' });
  const title = 'Fix intermittent failure in stock > sells once';
  expect(args('git')).toContainEqual(['--literal-pathspecs', 'add', '--force', '--', 'src/stock.ts', `repro/${branch.slice(6)}/`]);
  expect(args('git')).toContainEqual(['commit', '-m', title]);
  expect(args('git')).toContainEqual(['push', `--force-with-lease=${ref}:`, 'origin', `HEAD:${ref}`]);
  const create = calls.mock.calls.find(([, argv]) => (argv as string[])[1] === 'create')!;
  expect(create[1]).toEqual(['pr', 'create', '--draft', '--head', branch, '--title', title, '--body-file', '-', '--repo', 'github.com/example/shop']);
  const proof = [
    'Before:   failed 3 of 61 normal runs', 'Forced:   failed 17 of 17 with the trigger',
    'Fixed:    passed 17 of 17 with the trigger, 83 of 83 without', 'Cause:    race; src/stock.ts:4 two reads then both write',
    'Impact:   Duplicate orders',
  ].join('\n');
  expect(create[2]).toMatchObject({ input: expect.stringContaining(`${proof}\nSonarQube: pending`) });
  expect(create[2]).toMatchObject({ input: expect.stringContaining('DETERMINISTIC=on SCHEDULE_LOG=') });
  expect(create[2]).toMatchObject({ input: expect.stringContaining("--project 'unit'") });
  expect(JSON.stringify(create[2])).not.toContain('not part of the PR');
  const edit = calls.mock.calls.find(([, argv]) => (argv as string[]).includes('--body-file') && (argv as string[])[1] === 'edit');
  expect(edit?.[2]).toMatchObject({ input: expect.stringContaining(`${proof}\nSonarQube: passed`) });
  expect(args('gh')).toContainEqual(['pr', 'ready', url, '--repo', 'github.com/example/shop']);
  expect(log.mock.calls.flat()).toEqual(expect.arrayContaining([
    `pushed ${branch} to origin`, `opened draft PR ${url}`, 'SonarQube quality gate passed', `ready for review: ${url}`,
  ]));
  for (const [path, , options] of calls.mock.calls) {
    expect(path.startsWith('/')).toBe(true);
    expect(JSON.stringify(options)).not.toContain('do-not-forward');
  }
});

it('reuses an open PR with the same tree and parent, without creating, committing, or pushing', async () => {
  pr = [{ url, headRefOid: head, isCrossRepository: false, isDraft: false }];
  await expect(publish()).resolves.toEqual({ url, gate: 'passed' });
  expect(args('git').map(([cmd]) => cmd)).not.toContain('commit');
  expect(args('git').map(([cmd]) => cmd)).not.toContain('push');
  expect(args('gh').map(([, cmd]) => cmd)).not.toContain('create');
  expect(args('gh').map(([, cmd]) => cmd)).not.toContain('ready');
  expect(log).toHaveBeenCalledWith('gatekeeper', `reused PR ${url}`);
});

it('recovers a prior push without an open PR and does not push again', async () => {
  remote = head;
  await expect(publish()).resolves.toEqual({ url, gate: 'passed' });
  expect(args('git').map(([cmd]) => cmd)).not.toContain('push');
  expect(args('gh').map(([, cmd]) => cmd)).toContain('create');
});

it('resumes a local commit made before the push without committing again', async () => {
  localHead = head;
  await expect(publish()).resolves.toEqual({ url, gate: 'passed' });
  expect(args('git').map(([cmd]) => cmd)).not.toContain('commit');
  expect(args('git').map(([cmd]) => cmd)).toContain('push');
});

it('re-reads the PR before finishing, removes a stale rejection label, and refuses an unseen head', async () => {
  const opt = options();
  const draft = openDraft(opt);
  currentPr = { headRefOid: oldHead, isDraft: true };
  expect(() => finishPublication(opt, draft, 'passed')).toThrow('PR changed');
  currentPr = { headRefOid: head, isDraft: false, labels: [{ name: 'Needs-Human' }] };
  const gate = await checkGate(opt.tree, draft, opt.log);
  finishPublication(opt, draft, gate);
  expect(args('gh')).toContainEqual(['pr', 'edit', url, '--remove-label', 'needs-human', '--repo', 'github.com/example/shop']);
  expect(args('gh').map(([, cmd]) => cmd)).not.toContain('ready');
});

it('publishes inconclusive evidence in draft without claiming a passing gate', () => {
  const opt = { ...options(), inconclusive: true };
  finishPublication(opt, openDraft(opt), 'not checked (proof inconclusive)');
  const create = calls.mock.calls.find(([, argv]) => (argv as string[])[1] === 'create');
  expect(create?.[2]).toMatchObject({ input: expect.stringContaining('INCONCLUSIVE: trigger fired only 0 of 17 times') });
  expect(args('gh').map(([, cmd]) => cmd)).not.toContain('ready');
});

it('returns a changed PR to draft and waits for the pushed head rather than accepting a stale pass', async () => {
  pr = [{ url, headRefOid: oldHead, isCrossRepository: false, isDraft: false }];
  remoteTree = 'e'.repeat(40);
  checks = [withChecks([sonar('SUCCESS')], oldHead), withChecks([{ context: 'SonarCloud', state: 'SUCCESS' }])];
  const result = publish();
  expect(polls).toBe(1);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(polls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toEqual({ url, gate: 'passed' });
  expect(args('gh')).toContainEqual(['pr', 'ready', url, '--undo', '--repo', 'github.com/example/shop']);
  expect(args('git')).toContainEqual(['push', `--force-with-lease=${ref}:${oldHead}`, 'origin', `HEAD:${ref}`]);
});

it('keeps a failed gate in draft even if all non-Sonar checks pass', async () => {
  checks = [withChecks([{ name: 'Full CI', status: 'COMPLETED', conclusion: 'SUCCESS' }, sonar('FAILURE')])];
  await expect(publish()).resolves.toEqual({ url, gate: 'failed' });
  expect(args('gh').map(([, cmd]) => cmd)).not.toContain('ready');
  expect(args('gh')).toContainEqual(['label', 'create', 'needs-human', '--description', 'Requires human review', '--repo', 'github.com/example/shop']);
  expect(args('gh')).toContainEqual(['pr', 'edit', url, '--add-label', 'needs-human', '--repo', 'github.com/example/shop']);
  expect(log).toHaveBeenCalledWith('gatekeeper', `needs-human: ${url} (SonarQube failed)`);
});

it('times out after 15 minutes without a Sonar result and reuses the existing label', async () => {
  labels = [{ name: 'needs-human' }];
  checks = [withChecks([{ name: 'Full CI', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'SonarCloud', status: 'IN_PROGRESS' }])];
  const result = publish();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await expect(result).resolves.toEqual({ url, gate: 'timed out' });
  expect(polls).toBe(30);
  expect(args('gh').filter(([cmd, action]) => cmd === 'label' && action === 'create')).toEqual([]);
  expect(args('gh').map(([, cmd]) => cmd)).not.toContain('ready');
  expect(log).toHaveBeenCalledWith('gatekeeper', 'SonarQube quality gate timed out after 15 minutes');
});
