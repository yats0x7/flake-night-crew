import { randomInt } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';

export function createStore() {
  let stock = 1;
  let reads = 0;
  return {
    async read() {
      // A fast second read overlaps the first purchase; a slow one sees the write.
      if (++reads === 2 && randomInt(20) !== 0) await setImmediate();
      return stock;
    },
    async write(value: number) {
      stock = value;
    },
  };
}
