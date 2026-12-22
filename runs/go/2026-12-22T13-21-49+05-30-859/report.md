Your flaky test was right. Concurrent checkouts can both sell the same last unit, overselling inventory.

## Needs you
Review the pull requests and the flakes that still need evidence.
- Could not reproduce `shop/coupons_test.go > TestCouponStillAppliesBeforeExpiry`: Trigger off never passed; unfixed-on: 0/20 passed, 20/20 failed, 0/20 invalid, 20/20 fired; unfixed-off: 0/20 passed, 20/20 failed, 0/20 invalid, 0/20 fired.

## Real bugs
The real application bugs are summarized below.
- `shop/shop_test.go > TestCheckoutSellsLastLampOnce`: before failed 16649 of 62765; forced failed 20 of 20; after not proved.

## Bad tests
The test-only flakes are summarized below.
- `shop/coupons_test.go > TestCouponStillAppliesBeforeExpiry`: before failed 9907 of 62765; forced not reproduced; after not proved.
- `shop/cart_test.go > TestCartStartsEmpty`: before failed 21028 of 62765; forced failed 20 of 20; after not proved.

## What went wrong
The log recorded the following problems.
13:22 worker call failed (shop/shop_test.go > TestCheckoutSellsLastLampOnce): Tirion returned failure (2 times)
13:22 trigger refused (shop/shop_test.go > TestCheckoutSellsLastLampOnce): classification=failure (2 times)
13:27 fix rejected (shop/shop_test.go > TestCheckoutSellsLastLampOnce): Full suite failed, was invalid, or changed the proved worktree (2 times)
13:29 needs human (shop/shop_test.go > TestCheckoutSellsLastLampOnce): Full suite failed, was invalid, or changed the proved worktree
13:31 trigger refused (shop/coupons_test.go > TestCouponStillAppliesBeforeExpiry): Trigger off never passed (3 times)
13:34 needs human (shop/coupons_test.go > TestCouponStillAppliesBeforeExpiry): Trigger off never passed; unfixed-on: passed, failed, invalid, fired; unfixed-off: passed, failed, invalid, fired
13:36 worker call failed (shop/cart_test.go > TestCartStartsEmpty): Tirion returned permission_fail (2 times)
and 4 more in night.log

## Numbers
These totals come from the saved night records.
- Hours run: 7.00
- Suite runs: 62765
- Tests watched: 17
- Spend: $0.82
