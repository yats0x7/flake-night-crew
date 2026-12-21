# Demo video, under 3 minutes

Screen recording plus voice. Terminal font big. Every number on screen comes from `runs/`, nothing typed in by hand.

## 0:00-0:20 The flaky test

Shot: two terminals side by side in night-shop, same commit, `npx vitest run src/orders.test.ts` passes on the left and fails on the right.

Say: "Same commit, same test. Passes, fails. Most teams add a retry here and move on. This one is hiding a real bug."

## 0:20-0:45 How it was built

Shot: a Tirion session from the build (scroll through one task and its diff), then the SonarQube Cloud page for flake-night-crew with the gate green and 0 issues. Show one issue Sonar raised and the commit that fixed it (argv path taint, S8707, fixed by reading target paths from `night.config.json`).

Say: "Tirion wrote the crew. SonarQube gated every push. When Sonar flagged a path coming straight from the command line, the fix was to only accept target names from a config file."

## 0:45-1:15 The night

Shot: `runs/2026-12-21T11-40-58+05-30-076/night.log` scrolling. Pause on the Scout line that flags the checkout race, then the Detective line, then the Reproducer lines.

Say: "Over 7 hours Scout ran the suite 14,821 times. The checkout test failed 1,627 of them. The Detective said race, bug in the app. Then the rule: no reproduction, no fix. Tirion has to write a trigger that makes the original test fail every time. The crew checks it, not Tirion."

Show the trigger check from the hands-off race run (`runs/2026-12-21T04-42-01+05-30-433/night.log`): with the trigger on it failed 20 of 20, off it passed 18 of 20.

Honest bit, worth keeping: in the 7 hour night our own config check refused that same kind of trigger. Show the What went wrong line in the report and the commit that fixed the check (bbf1bfd).

## 1:15-1:45 The fix and the proof

Shot: the fix diff (atomic stock reservation, release on payment failure). Then the coupon PR on night-shop with the proof block at the top, then the SonarQube check on that PR.

Say: "Same forced failure, now it passes 20 of 20. Normal runs, 32 of 32. SonarQube passed on the PR, so it's marked ready. A person still merges it."

## 1:45-2:25 Pull the plug

Shot: start a night, `kill -9` the node process mid batch, run the same command again. Log shows `resumed from step run_batch`. Then the one-liner that counts run ids: 71 runs, 71 unique.

Say: "Every step is an Omega checkpoint on disk. Kill it, start it again, it carries on. Nothing ran twice."

## 2:25-2:55 Morning report

Shot: `runs/2026-12-21T11-40-58+05-30-076/report.md`. Scroll through Needs you, Real bugs, Bad tests, What went wrong, Numbers.

Say: "Morning report. Every number in it is checked against the saved files. What went wrong is in there too, I didn't hide it. Seven hours, 14,821 suite runs, 89 cents of API spend."

End card: repo link, "no reproduction, no fix".
