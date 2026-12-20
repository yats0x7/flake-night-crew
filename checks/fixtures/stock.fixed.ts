import type { createStore } from '../stock/store.ts';

export function createPurchase(store: ReturnType<typeof createStore>) {
  let tail = Promise.resolve();
  return () => {
    const purchase = tail.then(async () => {
      const available = await store.read();
      if (available === 0) return false;
      await store.write(available - 1);
      return true;
    });
    tail = purchase.then(() => {}, () => {});
    return purchase;
  };
}
