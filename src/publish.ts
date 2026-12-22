import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { flakeId, previewBody, prTitle, publishProvedFix } from './agents/gatekeeper-pr.ts';
import { parseReportArgs, resolveReportNight } from './agents/reporter.ts';
import { readJson, writeJson } from './files.ts';
import { createNightLog } from './log.ts';
import { readQueue, saveQueue } from './queue.ts';
import { savedPublication, workDir } from './work-flake.ts';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

export function parsePublishArgs(args: string[]) {
  const { values } = parseArgs({ args, options: { night: { type: 'string' }, flake: { type: 'string' }, post: { type: 'boolean' } }, strict: true });
  const { night } = parseReportArgs(values.night === undefined ? [] : ['--night', values.night]);
  if (values.post && !values.flake) throw new Error('Usage: npm run open-pr -- [--night <night-id>] [--flake <flake id> --post]');
  if (values.flake !== undefined && !/^[0-9a-f]{12}$/.test(values.flake)) throw new Error('Invalid flake id');
  return { night, flake: values.flake, post: Boolean(values.post) };
}

// Without --post this only writes pr-preview.md files, so a person can read the exact PR text first.
export async function runPublish({ night, flake, post }: ReturnType<typeof parsePublishArgs>, root = join(projectRoot, 'runs'),
  publish = publishProvedFix) {
  const dir = resolveReportNight(root, night);
  const log = createNightLog(dir);
  const queue = readQueue(dir);
  const ready = queue.flatMap((entry) => {
    const options = entry.runId && entry.status === 'proved' && !entry.outcome?.url
      ? savedPublication(dir, entry.runId, entry.testId, log) : undefined;
    return options ? [{ id: flakeId(entry.testId), runId: entry.runId!, options }] : [];
  });
  const previews = ready.filter((item) => !flake || item.id === flake).map(({ id, runId, options }) => {
    const path = join(workDir(dir, runId), 'pr-preview.md');
    writeFileSync(path, `# ${prTitle(options.records.test.id)}\n\n${previewBody(options.records, options.inconclusive, options.tree.path)}`);
    console.log(`${id} ${path}`);
    return { id, options };
  });
  if (flake && !previews.length) throw new Error(`No unpublished proved fix ${flake} in this night`);
  if (!post) return previews.map(({ id }) => ({ id }));
  const { url, gate } = await publish(previews[0].options);
  // Record the link so a second --post can't open a duplicate PR.
  const { runId } = ready.find((item) => item.id === previews[0].id)!;
  const entry = queue.find((item) => item.runId === runId)!;
  entry.outcome = { ...entry.outcome, verdict: 'proved', url };
  saveQueue(dir, queue);
  const statePath = join(workDir(dir, runId), 'state.json');
  const state = readJson<{ outcome?: object }>(statePath);
  if (state) writeJson(statePath, { ...state, outcome: { ...state.outcome, verdict: 'proved', url } });
  console.log(`${url} SonarQube ${gate}`);
  return [{ id: previews[0].id, url, gate }];
}

let isEntryPoint = false;
try {
  isEntryPoint = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]!);
} catch {
  // Imported, or started through a path that no longer exists.
}
if (isEntryPoint) {
  try {
    await runPublish(parsePublishArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
