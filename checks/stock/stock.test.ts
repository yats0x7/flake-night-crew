import { expect, test } from 'vitest';
import { createPurchase } from './stock.ts';
import { createStore } from './store.ts';

test('sells the last item once', async () => {
  const buy = createPurchase(createStore());
  const purchases = await Promise.all([buy(), buy()]);
  expect(purchases.filter(Boolean)).toHaveLength(1);
});
