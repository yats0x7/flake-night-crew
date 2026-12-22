Your flaky test was right. Concurrent purchases can both succeed for the last unit, creating two orders for inventory that only had one unit.

## Needs you
Review the pull requests and the flakes that still need evidence.
- Proved fix for `src/coupons.test.js > coupons > still applies immediately before expiration` is ready to post: `npm run open-pr -- --night 2026-12-22T12-41-49+05-30-978` shows the PR text.
- Proved fix for `src/cart.test.js > carts > starts with no items` is ready to post: `npm run open-pr -- --night 2026-12-22T12-41-49+05-30-978` shows the PR text.
- Proved fix for `src/orders.test.js > checkout > sells the last item only once` is ready to post: `npm run open-pr -- --night 2026-12-22T12-41-49+05-30-978` shows the PR text.
- Not worked tonight: `src/orders.test.js > checkout > records an order with the purchased quantities and prices`, failed 1 of 14254.

## Real bugs
The real application bugs are summarized below.
- `src/orders.test.js > checkout > sells the last item only once`: before failed 1262 of 14254; forced failed 20 of 20; after failed 0 of 44.

## Bad tests
The test-only flakes are summarized below.
- `src/coupons.test.js > coupons > still applies immediately before expiration`: before failed 4025 of 14254; forced failed 20 of 20; after failed 0 of 30.
- `src/cart.test.js > carts > starts with no items`: before failed 4742 of 14254; forced failed 20 of 20; after failed 0 of 30.
- `src/cart.test.js > carts > adds to the quantity when the SKU is already present`: before failed 1 of 14254; forced failed 20 of 20; after not proved.

## What went wrong
The log recorded the following problems.
12:52 worker call failed (src/orders.test.js > checkout > sells the last item only once): Tirion returned failure
12:52 trigger refused (src/orders.test.js > checkout > sells the last item only once): classification=failure
12:57 fix rejected (src/orders.test.js > checkout > sells the last item only once): Full suite failed, was invalid, or changed the proved worktree
17:28 worker call failed (src/cart.test.js > carts > adds to the quantity when the SKU is already present): Tirion returned permission_fail
17:28 trigger refused (src/cart.test.js > carts > adds to the quantity when the SKU is already present): classification=permission_fail
17:33 spend cap (night): no further details (3 times)

## Numbers
These totals come from the saved night records.
- Hours run: 7.00
- Suite runs: 14254
- Tests watched: 18
- Spend: $1.00
