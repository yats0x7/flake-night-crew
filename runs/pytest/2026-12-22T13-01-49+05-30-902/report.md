Your flaky test was right. Two customers can both buy the final unit, overselling inventory.

## Needs you
Review the pull requests and the flakes that still need evidence.
- Proved fix for `tests/test_cart.py > TestGuestCart > test_starts_with_no_items` is ready to post: `npm run open-pr -- --night 2026-12-22T13-01-49+05-30-902` shows the PR text.

## Real bugs
The real application bugs are summarized below.
- `tests/test_checkout.py > test_sells_the_last_item_only_once`: before failed 4455 of 48200; forced failed 20 of 20; after not proved.

## Bad tests
The test-only flakes are summarized below.
- `tests/test_coupons.py > test_still_applies_right_before_it_expires`: before failed 15620 of 48200; forced failed 20 of 20; after not proved.
- `tests/test_cart.py > TestGuestCart > test_starts_with_no_items`: before failed 24124 of 48200; forced failed 20 of 20; after failed 0 of 30.

## What went wrong
The log recorded the following problems.
13:07 fix rejected (tests/test_coupons.py > test_still_applies_right_before_it_expires): Full suite failed, was invalid, or changed the proved worktree (2 times)
13:09 needs human (tests/test_coupons.py > test_still_applies_right_before_it_expires): Full suite failed, was invalid, or changed the proved worktree
13:12 trigger refused (tests/test_cart.py > TestGuestCart > test_starts_with_no_items): Trigger may only add files in its own directory
13:17 worker call failed (tests/test_checkout.py > test_sells_the_last_item_only_once): Tirion returned failure
13:17 trigger refused (tests/test_checkout.py > test_sells_the_last_item_only_once): classification=failure
13:22 fix rejected (tests/test_checkout.py > test_sells_the_last_item_only_once): Full suite failed, was invalid, or changed the proved worktree (2 times)
13:24 needs human (tests/test_checkout.py > test_sells_the_last_item_only_once): Full suite failed, was invalid, or changed the proved worktree

## Numbers
These totals come from the saved night records.
- Hours run: 7.00
- Suite runs: 48200
- Tests watched: 20
- Spend: $0.87
