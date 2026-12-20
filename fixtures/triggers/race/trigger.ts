import { appendFileSync } from 'node:fs';
import { vi } from 'vitest';

vi.mock('../../src/store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store.ts')>();
  if (process.env.DETERMINISTIC !== 'on') return actual;
  const markers = process.env.SCHEDULE_LOG;
  const mark = (event: string) => { if (markers) appendFileSync(markers, `${event}\n`); };

  return {
    ...actual,
    MemoryStore: class extends actual.MemoryStore {
      private lampReads = 0;
      private gate = Promise.withResolvers<void>();
      private timer?: ReturnType<typeof setTimeout>;
      private expired = false;

      override async getProduct(sku: string) {
        const snapshot = await super.getProduct(sku);
        if (sku !== 'lamp') return snapshot;
        // The fixture's test adds one lamp to each cart before it starts checkout.
        switch (++this.lampReads) {
          case 3:
            mark('armed');
            this.timer = setTimeout(() => {
              this.expired = true;
              mark('deadline');
              this.gate.resolve();
            }, 200);
            break;
          case 4:
            if (this.expired) mark('late');
            else {
              clearTimeout(this.timer);
              mark('paired');
              this.gate.resolve();
            }
            break;
          default:
            return snapshot;
        }
        await this.gate.promise;
        return snapshot;
      }
    },
  };
});
