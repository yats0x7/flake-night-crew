import { writeFileSync } from 'node:fs';
import type { Reporter } from 'vitest/node';

export const evidence: Reporter = {
  onTestRunEnd(modules, unhandledErrors, reason) {
    const tests = modules.flatMap((module) => [...module.children.allTests()].map((test) => {
      const result = test.result();
      return {
        name: test.fullName,
        state: result.state,
        errors: result.errors?.map(({ name, message, stack }) => ({ name, message, stack })),
      };
    }));
    writeFileSync(process.env.RACE_EVIDENCE!, JSON.stringify({ tests, unhandledErrors, reason }));
  },
};
