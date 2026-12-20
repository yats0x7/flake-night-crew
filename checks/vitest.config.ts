import { defineConfig } from 'vitest/config';
import { evidence } from './vitest-evidence.ts';

export default defineConfig({
  cacheDir: process.env.RACE_CACHE,
  test: {
    include: ['stock/stock.test.ts'],
    retry: 0,
    setupFiles: process.env.RACE_LOAD_TRIGGER === 'yes' ? ['repro/stock/trigger.ts'] : [],
    reporters: ['json', evidence],
  },
});
