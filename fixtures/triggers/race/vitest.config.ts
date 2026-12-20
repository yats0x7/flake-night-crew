import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vitest/config';
import target from '../../vitest.config.ts';

export default mergeConfig(target, defineConfig({
  test: { setupFiles: [fileURLToPath(new URL('./trigger.ts', import.meta.url))] },
}));
