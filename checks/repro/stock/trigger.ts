import { appendFileSync } from 'node:fs';
import { vi } from 'vitest';

vi.mock('../../stock/store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stock/store.ts')>();
  if (process.env.TRIGGER !== 'on') return actual;
  const mark = (event: string) => appendFileSync(process.env.RACE_MARKERS!, `${event}\n`);
  return {
    ...actual,
    createStore() {
      const store = actual.createStore();
      const { promise, resolve } = Promise.withResolvers<void>();
      let arrivals = 0;
      let timer: NodeJS.Timeout;
      let releasedByDeadline = false;
      return {
        ...store,
        async read() {
          const snapshot = await store.read();
          if (++arrivals === 1) {
            mark('armed');
            timer = setTimeout(() => {
              releasedByDeadline = true;
              mark('deadline');
              resolve();
            }, 200);
          } else if (arrivals === 2) {
            if (releasedByDeadline) {
              mark('late');
            } else {
              clearTimeout(timer);
              mark('paired');
              resolve();
            }
          }
          await promise;
          return snapshot;
        },
      };
    },
  };
});
