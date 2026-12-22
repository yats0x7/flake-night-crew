import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { frameworkFor } from '../frameworks/index.ts';
import { publicationGit, resolveSystemTool, systemPath } from '../git.ts';
import type { NightLog } from '../log.ts';
import type { PhaseCounts } from '../proof/check-trigger.ts';
import type { TestSelection } from '../proof/trials.ts';
import type { Worktree } from '../proof/worktree.ts';
import type { Diagnosis } from './diagnosis.ts';

export const flakeId = (testId: string) => createHash('sha256').update(testId).digest('hex').slice(0, 12);
const intervalMs = 30_000;
const waitMs = 15 * 60_000;
type Gate = 'passed' | 'failed' | 'timed out';
const inconclusiveGate = 'not checked (proof inconclusive)' as const;
type PublicationGate = Gate | typeof inconclusiveGate;
type Records = {
  before: { failures: number; total: number }; unfixedOn: PhaseCounts; fixedOn: PhaseCounts; fixedNormal: PhaseCounts;
  diagnosis: Diagnosis; test: TestSelection;
};
type PullRequest = { url: string; headRefOid: string; isCrossRepository: boolean; isDraft: boolean; labels?: { name: string }[] };
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const line = (text: string) => text.replace(/[\r\n]+/g, ' ').trim();
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

function body({ before, unfixedOn, fixedOn, fixedNormal, diagnosis, test }: Records, gate: PublicationGate | 'pending', cwd?: string) {
  const cause = [diagnosis.cause, ...diagnosis.evidence.map(line).filter(Boolean)].join('; ');
  const adapter = cwd ? frameworkFor(cwd) : undefined;
  const command = adapter ? adapter.rerun(test, flakeId(test.id)) : `DETERMINISTIC=on SCHEDULE_LOG="$(mktemp)" node node_modules/vitest/vitest.mjs run ${shellQuote(`./${test.file}`)} --config repro/${flakeId(test.id)}/vitest.config.ts --configLoader=runner --no-cache${test.project ? ` --project ${shellQuote(test.project)}` : ''}`;
  const ticks = '`'.repeat(1 + Math.max(0, ...(command.match(/`+/g) ?? []).map((run) => run.length)));
  return `\`\`\`text
Before:   failed ${before.failures} of ${before.total} normal runs
Forced:   failed ${unfixedOn.failed} of ${unfixedOn.total} with the trigger
Fixed:    passed ${fixedOn.passed} of ${fixedOn.total} with the trigger, ${fixedNormal.passed} of ${fixedNormal.total} without${gate === inconclusiveGate ? `; INCONCLUSIVE: trigger fired only ${fixedOn.fired} of ${fixedOn.total} times` : ''}
Cause:    ${cause}
Impact:   ${line(diagnosis.userImpact)}
SonarQube: ${gate}
\`\`\`

A person should review and merge this PR. To rerun the forced proof for the selected test locally, run ${ticks} ${command} ${ticks} from the target checkout.\n`;
}

export const prTitle = (testId: string) => `Fix intermittent failure in ${line(testId.slice(testId.indexOf(' > ') + 3))}`;
export const previewBody = (records: Records, inconclusive = false, cwd?: string) => body(records, inconclusive ? inconclusiveGate : 'pending', cwd);

// Use the target's origin, not gh's inferred default (which may be an upstream).
function originRepo(remote: string) {
  const match = /^(?:https:\/\/|ssh:\/\/git@|git@)([\w.-]+)[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote);
  if (!match) throw new Error('Target origin must be a GitHub HTTPS or git SSH URL');
  return `${match[1]}/${match[2]}/${match[3]}`;
}

function prUrl(url: string, repo: string) {
  const prefix = `https://${repo}/pull/`;
  if (typeof url !== 'string' || !url.toLowerCase().startsWith(prefix.toLowerCase()) || !/^\d+$/.test(url.slice(prefix.length))) {
    throw new Error('GitHub CLI did not return a pull request URL for the target origin');
  }
  return url;
}

function github(cwd: string, repo: string) {
  const path = resolveSystemTool('gh');
  const { HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME } = process.env;
  return (args: string[], input?: string, timeout = 60_000) => {
    try {
      return execFileSync(path, [...args, '--repo', repo], {
        cwd, input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        timeout, killSignal: 'SIGKILL', env: { PATH: systemPath, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME, GH_PROMPT_DISABLED: '1' },
      }).trim();
    } catch {
      throw new Error(`GitHub CLI ${args.slice(0, 2).join(' ')} failed`);
    }
  };
}

type Check = { name?: string; context?: string; status?: string; conclusion?: string; state?: string };
async function waitForGate(gh: ReturnType<typeof github>, url: string, head: string): Promise<Gate> {
  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline) {
    const next = performance.now() + intervalMs;
    try {
      const { headRefOid, statusCheckRollup } = JSON.parse(gh(['pr', 'view', url, '--json', 'headRefOid,statusCheckRollup'], undefined,
        Math.max(1, Math.ceil(Math.min(next, deadline) - performance.now())))) as { headRefOid: string; statusCheckRollup: Check[] };
      const sonar = (headRefOid === head ? statusCheckRollup ?? [] : [])
        .filter((check) => /sonarqube|sonarcloud/i.test(check.name ?? check.context ?? ''));
      const results = sonar.map((check) => check.status === 'COMPLETED' ? check.conclusion : check.state);
      if (performance.now() >= deadline) break;
      if (results.some((result) => result && !['PENDING', 'EXPECTED', 'SUCCESS'].includes(result))) return 'failed';
      if (results.length && results.every((result) => result === 'SUCCESS')) return 'passed';
    } catch {
      // A transient CLI/API error is not evidence of a passing gate.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, Math.ceil(Math.min(next, deadline) - performance.now()))));
  }
  return 'timed out';
}

export type PublishOptions = { tree: Worktree; paths: string[]; records: Records; log: NightLog; inconclusive?: boolean };
type Draft = { url: string; head: string; draft: boolean; repo: string };

export function openDraft({ tree, paths, records, log, inconclusive }: PublishOptions): Draft {
  const id = flakeId(records.test.id);
  const branch = `flake/${id}`;
  const ref = `refs/heads/${branch}`;
  const title = prTitle(records.test.id);
  const git = (...args: string[]) => publicationGit(tree.path, args);
  const repo = originRepo(git('remote', 'get-url', '--push', 'origin'));
  const gh = github(tree.path, repo);
  const prs = JSON.parse(gh(['pr', 'list', '--state', 'open', '--head', branch, '--json', 'url,headRefOid,isCrossRepository,isDraft'])) as PullRequest[];
  const pr = prs.find((candidate) => !candidate.isCrossRepository);
  let url = pr && prUrl(pr.url, repo);
  let draft = pr?.isDraft ?? true;
  if (url) log('gatekeeper', `reused PR ${url}`);

  const remoteHead = pr?.headRefOid ?? git('ls-remote', '--refs', 'origin', ref).split(/\s/)[0];
  if (remoteHead && !oid.test(remoteHead)) throw new Error('Invalid publication branch commit');
  git('--literal-pathspecs', 'add', '--force', '--', ...paths, `repro/${id}/`);
  const stagedTree = git('write-tree');
  let sameCommit = false;
  if (remoteHead) {
    // After a restart or a fresh clone, the remote head may not be local yet.
    git('fetch', '--no-tags', 'origin', remoteHead);
    const [remoteTree, parent] = git('log', '-1', '--format=%T%n%P', remoteHead).split('\n');
    sameCommit = remoteTree === stagedTree && parent === tree.commit;
  }
  let head = remoteHead;
  if (!sameCommit) {
    if (url && !draft) {
      gh(['pr', 'ready', url, '--undo']);
      draft = true;
    }
    const localHead = git('rev-parse', 'HEAD');
    if (localHead === tree.commit) git('commit', '-m', title);
    const [newHead, committedTree, parent] = git('log', '-1', '--format=%H%n%T%n%P', 'HEAD').split('\n');
    if (!oid.test(newHead) || committedTree !== stagedTree || parent !== tree.commit) throw new Error('Commit differs from the proved fix');
    head = newHead;
    // Replace only the observed head of this automation branch, never an unseen update.
    git('push', `--force-with-lease=${ref}:${remoteHead}`, 'origin', `HEAD:${ref}`);
    log('gatekeeper', `pushed ${branch} to origin`);
  }
  if (!url) {
    url = prUrl(gh(['pr', 'create', '--draft', '--head', branch, '--title', title, '--body-file', '-'], body(records, inconclusive ? inconclusiveGate : 'pending', tree.path)), repo);
    log('gatekeeper', `opened draft PR ${url}`);
  }

  return { url, head, draft, repo };
}

export async function checkGate(tree: Worktree, { url, head, repo }: Draft, log: NightLog): Promise<Gate> {
  const gate = await waitForGate(github(tree.path, repo), url, head);
  log('gatekeeper', `SonarQube quality gate ${gate}${gate === 'timed out' ? ' after 15 minutes' : ''}`);
  return gate;
}

export function finishPublication({ tree, records, log }: PublishOptions, { url, repo, head, draft: wasDraft }: Draft, gate: PublicationGate, refresh = true) {
  const gh = github(tree.path, repo);
  let draft = wasDraft;
  let needsHuman = false;
  if (refresh) {
    const current = JSON.parse(gh(['pr', 'view', url, '--json', 'headRefOid,isDraft,labels'])) as PullRequest;
    if (current.headRefOid !== head || typeof current.isDraft !== 'boolean') throw new Error('PR changed before publication finished');
    draft = current.isDraft;
    needsHuman = current.labels?.some(({ name }) => name.toLowerCase() === 'needs-human') ?? false;
  }
  if (gate !== 'passed' && !draft) gh(['pr', 'ready', url, '--undo']);
  gh(['pr', 'edit', url, '--body-file', '-'], body(records, gate, tree.path));
  if (gate === 'passed') {
    if (needsHuman) gh(['pr', 'edit', url, '--remove-label', 'needs-human']);
    if (draft) gh(['pr', 'ready', url]);
    log('gatekeeper', `ready for review: ${url}`);
  } else {
    const labels = JSON.parse(gh(['label', 'list', '--search', 'needs-human', '--json', 'name'])) as { name: string }[];
    if (!labels.some(({ name }) => name.toLowerCase() === 'needs-human')) {
      gh(['label', 'create', 'needs-human', '--description', 'Requires human review']);
    }
    gh(['pr', 'edit', url, '--add-label', 'needs-human']);
    log('gatekeeper', `needs-human: ${url} (SonarQube ${gate})`);
  }
  return { url, gate };
}

export async function publishProvedFix(options: PublishOptions): Promise<{ url: string; gate: Gate }> {
  const draft = openDraft(options);
  const gate = await checkGate(options.tree, draft, options.log);
  finishPublication(options, draft, gate, false);
  return { url: draft.url, gate };
}
