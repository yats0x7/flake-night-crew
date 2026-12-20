import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';
import { defineConfig, mergeConfig } from 'vitest/config';
import { BaseSequencer } from 'vitest/node';
import type { TestSpecification } from 'vitest/node';
import target from '../../vitest.config.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const savedFileOrder = ['src/cart.test.ts'];

class CartSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const rank = (file: TestSpecification) => {
      const index = savedFileOrder.indexOf(relative(root, file.moduleId));
      return index === -1 ? savedFileOrder.length : index;
    };
    return [...files].sort((a, b) => rank(a) - rank(b));
  }
}

export default mergeConfig(target, defineConfig(process.env.DETERMINISTIC === 'on' ? {
  test: {
    sequence: { sequencer: CartSequencer, shuffle: false },
    runner: fileURLToPath(new URL('./runner.ts', import.meta.url)),
  },
} : {}));
