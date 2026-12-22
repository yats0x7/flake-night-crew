import type { ErrorFingerprint } from '../classify.ts';
import type { TestSelection } from '../proof/trials.ts';

export type FrameworkName = 'vitest' | 'jest' | 'pytest' | 'go';
export type TestStatus = 'passed' | 'failed' | 'skipped' | 'todo' | 'pending';
export type FrameworkTest = { id: string; status: TestStatus; error?: ErrorFingerprint };
// env is added on top of the crew's minimal child environment.
export type Invocation = { file: string; args: string[]; env?: Record<string, string> };
// With a trigger, the caller also sets DETERMINISTIC=<mode> and SCHEDULE_LOG=<markers>.
export type TrialTrigger = { id: string; mode: 'on' | 'off'; markers: string };

// Vitest keeps its original code paths; these adapters cover the other runners.
export type Framework = {
  name: Exclude<FrameworkName, 'vitest'>;
  // Named in worker prompts, e.g. "Python".
  language: string;
  // Files the safety checks parse.
  sourceFile: (path: string) => boolean;
  testFile: (path: string) => boolean;
  // Build, dependency, CI and runner config a fix may not touch.
  protectedFile: (path: string) => boolean;
  // `scratch` is an empty folder outside the worktree for reports.
  suite: (cwd: string, seed: number, scratch: string) => Invocation;
  trial: (cwd: string, test: TestSelection, scratch: string, trigger?: TrialTrigger) => Invocation;
  // undefined means the run can't be trusted (crash, missing report, counts that don't add up).
  read: (cwd: string, scratch: string, code: number) => FrameworkTest[] | undefined;
  // The file every trigger must have, relative to repro/<id>/.
  triggerEntry: string;
  // Throws Error('Deterministic setup <path>: <reason>') on anything outside the rules.
  validateTrigger: (worktree: string, id: string, files: Map<string, string>) => void;
  // Runner specific part of the Reproducer task.
  triggerTask: (id: string) => string;
  diffPolicy: (path: string, before: string, after: string, cwd?: string) => string | undefined;
  rerun: (test: TestSelection, id: string) => string;
  configFile: (path: string) => boolean;
  // Repo relative candidate paths a file imports, for the Detective's excerpts.
  imports: (file: string, text: string, files?: string[]) => string[];
  // Extra Fixer guidance for this runner.
  fixHint?: string;
  // A folder copied from the target into each worktree, like node_modules.
  dependencies?: string;
};
