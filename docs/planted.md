# Planted flaky tests in night-shop

This is the answer key. It lives here and not in night-shop, because the crew reads night-shop and would find it.

Measured on Dec 21 2026, 100 runs of the full suite one after another on an M-series Mac, Node 24. The other 27 tests passed every time.

| Test | Where | Cause | Bug is in | Failed |
|---|---|---|---|---|
| carts > starts with no items | `src/cart.test.ts:8` | Another test leaves items in a shared cart, and the suite runs in shuffled order | test | 37/100 |
| checkout > sells the last item only once | `src/orders.test.ts:83` | Two checkouts both read the last unit before either one writes the new stock | app, `src/shop.ts` | 9/100 |
| coupons > still applies immediately before expiration | `src/coupons.test.ts:23` | The test reads the clock twice and fails when the millisecond changes in between | test | 8/100 |

The race is the one that matters. Two customers can buy the last item, and the test that keeps failing "at random" is right.

Rates will move a bit on other machines, and the race depends on timing. Scout measures them again each night, so use its numbers in the report, not these.
