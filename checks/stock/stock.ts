import type { createStore } from './store.ts';

export function createPurchase(store: ReturnType<typeof createStore>) {
  return async () => {
    const available = await store.read();
    if (available === 0) return false;
    await store.write(available - 1);
    return true;
  };
}
