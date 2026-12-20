import { readFileSync, writeFileSync } from 'node:fs';
import type { Reporter } from 'vitest/node';
import type { ErrorFingerprint } from '../classify.ts';

export type SuiteEvidence = {
  invalid: boolean;
  modules: { name: string; project: string; tests: { title: string; error?: ErrorFingerprint }[] }[];
};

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

export default class ScoutReporter implements Reporter {
  onTestRunEnd(...[modules, unhandled, reason]: Parameters<NonNullable<Reporter['onTestRunEnd']>>) {
    const file = process.env.SCOUT_EVIDENCE;
    if (!file) return;
    const invalid = reason === 'interrupted' || unhandled.length > 0 || modules.some((module) =>
      module.errors().length > 0 || [...module.children.allSuites()].some((suite) => suite.errors().length > 0));
    const evidence: SuiteEvidence = {
      invalid,
      modules: modules.map((module) => ({
        name: module.moduleId,
        project: module.project.name,
        tests: [...module.children.allTests()].map((test) => {
          const error = test.result().errors?.[0];
          return {
            title: test.fullName,
            error: error && {
              name: error.name ?? 'Error',
              message: error.message ?? '',
              assertion: assertionLine(module.moduleId, error.stack ?? ''),
            },
          };
        }),
      })),
    };
    writeFileSync(file, JSON.stringify(evidence));
  }
}
