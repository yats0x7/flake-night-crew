# Flake Night Crew

A crew of agents that hunts flaky tests overnight. It doesn't stop at "this test is flaky". It has to make the test fail every single time on purpose before it's allowed to touch the code, and the fix has to pass that same forced failure every time.

The one rule: **no reproduction, no fix.** If the crew can't force the original test to fail 20 out of 20, it writes up what it saw and leaves the code alone.

Built for the WeMakeDevs Night Shift hackathon with Tirion (Sonar's coding agent) and Omega (Future AGI's agent runtime). MIT licensed.

## What a night looks like

1. **Scout** runs the target's suite in batches of 10 with shuffled order and a saved seed. A test that both passes and fails on the same commit is flaky. A test that always fails is broken, and the crew leaves those alone.
2. **Detective** reads the failing test and the code it hits and says what kind of flake it is (time, order, race) and whether the bug is in the test or the app. Read-only. The worktree is checked for changes afterwards.
3. **Reproducer** asks Tirion for a small trigger in `repro/<id>/`, a setup file or Vitest config that pins the one condition while the original test runs unchanged. The crew checks it, not Tirion: the trigger on has to fail 20 of 20 with the same assertion Scout saw, and off has to pass at least once. Triggers that edit the app, the test or `node_modules`, read answers, or just throw get refused.
4. **Fixer** asks Tirion for the real fix. The crew checks the diff (no skipped or deleted tests, dropped asserts, retries, sleeps or longer timeouts, and no edits to the trigger or CI and Sonar config), then reruns: 20 of 20 with the trigger on, plus enough normal runs that the old failure rate would have shown up (at least 30).
5. **Gatekeeper** opens a draft PR with the proof block at the top and waits for SonarQube Cloud on that PR. Gate passes, the PR goes ready for review. Gate fails or times out, it stays a draft with `needs-human`. Merging is always a person's job.
6. **Reporter** writes `runs/<night-id>/report.md` from the saved records. The model only writes sentences. Every number in the report is checked against the files.

Each step is an Omega workflow step with a checkpoint on disk, so killing the process at any point and starting the same command again picks up where it stopped.

## Numbers so far

Target: [night-shop](https://github.com/yats0x7/night-shop), a small TypeScript shop API with 30 Vitest tests and 3 planted flakes (cart order 37/100, checkout race 9/100, coupon clock 8/100 when measured by hand).

- Hands-off race run: Tirion's trigger was accepted on the first try (on 20/20 fail, off 18/20 pass). Its first fix attempt was refused, the second proved it: 20/20 with the trigger, 32/32 without. The fix makes the stock reservation atomic and releases it when payment fails. Cost $0.33.
- Detective on all three planted flakes: all three causes right, about 1.3 cents total.
- Pull-the-plug: `kill -9` in the middle of a Scout batch. The restart logged `resumed from step run_batch` and wrote 71 runs with 71 unique ids. Nothing ran twice.
- 7 hour night (`runs/2026-12-21T11-40-58+05-30-076`): 7.00 hours, 14,821 suite runs, 84 heartbeats, $0.89. The race failed 1,627 times and the coupon test 1,511. The coupon fix was proved with nobody touching it: forced 20 of 20 fail, then 20 of 20 and 30 of 30 pass. The race and cart flakes stopped at two bugs in our own checks (a valid gated config spread got refused, and the Detective got failed for citing a file it wasn't shown). Both are fixed now, and the race trigger from that night passes the check.

## Test runners

The crew picks the runner from the target repo:

| Runner | Detected by | Trigger file | Scout shuffles with |
|---|---|---|---|
| Vitest | `vitest` in package.json (the default) | `repro/<id>/vitest.config.ts` | `--sequence.shuffle --sequence.seed` |
| Jest | `jest` in package.json | `repro/<id>/setup.js`, added to `setupFilesAfterEnv` by a config the crew writes | `--randomize --seed` |
| pytest | `pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini` or `conftest.py` and no package.json | `repro/<id>/trigger.py`, loaded with `-p trigger` | the crew's own plugin, `src/frameworks/pytest/scout_plugin.py` |
| Go | `go.mod` | `repro/<id>/trigger_test.go`, placed in the package with `go test -overlay` | `-shuffle=<seed>` |

Each runner has its own trigger rules and diff rules in the same spirit as the Vitest ones: the trigger only acts when `DETERMINISTIC=on`, only appends to `SCHEDULE_LOG`, and can't import anything risky. The fix can't skip tests, drop assertions, add retries, raise timeouts or add sleeps. Python and Go are checked with their own parsers (`src/frameworks/pytest/*.py`, `src/frameworks/go/checker/`).

pytest targets need a `.venv` with pytest in the target checkout. Go targets need Go at `/opt/homebrew/bin`, `/usr/local/go/bin` or `/usr/local/bin`.

For each new runner the race from night-shop was rebuilt in a small demo repo and proved end to end with a hand-written trigger and fix (`src/frameworks/<runner>/fixtures/`), no model calls:

| Runner | Trigger on | Trigger off | Fixed, trigger on | Fixed, normal runs |
|---|---|---|---|---|
| Jest | failed 20/20 | passed 19/20 | passed 20/20 | passed 59/59 |
| pytest | failed 20/20 | passed 18/20 | passed 20/20 | passed 49/49 |
| Go | failed 20/20 | passed 7/20 | passed 20/20 | passed 30/30 |

On Dec 22 each of these demo repos also got its own 7 hour run, with Tirion writing the triggers and fixes. Each repo has three planted flakes.

| Runner | Suite runs | Proved in the run | After a recheck | Spend |
|---|---|---|---|---|
| Jest | 14,254 | 3 of 3 | 3 of 3 | $1.00 |
| pytest | 48,200 | 1 of 3 | 2 of 3 | $0.87 |
| Go | 62,766 | 0 of 3 | 1 of 3 | $0.82 |

The recheck is separate from the run. Our full suite check had two bugs that threw out good fixes: it counted other known flakes as failures, and on Go it tried to build the crew's own trigger folder. After fixing both (d8a9b2d), the saved pytest coupon fix and Go race fix passed the full suite 5 times out of 5. The other three still need a person.

The laptop lid was closed twice, about 14 minutes in total, so these runs have gaps. The 7 hour Vitest night doesn't. The sleep also made two healthy Jest tests time out once, and the crew took them for flakes. Scout now throws out any run where the machine went to sleep.

## Run it

Node 22.18 or newer, Tirion on your PATH, the GitHub CLI logged in.

```sh
npm ci
npm test
npm run night -- --target night-shop --hours 7
```

On a Mac, wrap the night in `caffeinate -is` and keep it plugged in. Targets live in `night.config.json` by name, with paths relative to this repo. Same file holds the models and the spend cap:

- `detectiveModel` and `reporterModel`: `tirion:gpt-6-luna` (cheap, read-only work)
- `tirionModel`: `gpt-6.2-sol` for triggers and fixes. Luna tried and failed all three trigger attempts on the race bug
- `nightSpendCapUsd`: once spend hits this, the crew stops new work and Scout keeps running until morning

Add `--no-publish` to keep proved fixes local. Then:

```sh
npm run open-pr -- --night <night-id>                          # writes pr-preview.md for each proved fix
npm run open-pr -- --night <night-id> --flake <id> --post      # opens that one PR
npm run report -- --night <night-id>                           # rewrite the morning report
```

To check one test by hand: `npm run work -- --target night-shop --test '<Scout test id>' --detective`, or `npm run prove` with a hand-written trigger from `fixtures/`.

## Where things go

`runs/<night-id>/` has `night.log` (one line per event, a heartbeat every 5 minutes), `events.jsonl`, `results.jsonl` with every suite run, the checkpoints, and `report.md`. Worktrees go under `../flake-night-work` so Tirion never sees this repo or the planted-flake answer key in `docs/planted.md`.

## Limits I know about

- Jest can't force an order flake inside one file yet, since a trigger can only order whole files.
- The Go trigger rules work on syntax only, and Go retry detection is by name (`Retry*`, `Eventually*`).
- pytest plugins installed in the target's venv still load during runs.
- The spend cap can go over by one Tirion call.
- The full suite check ignores tests Scout already knows are flaky, so a fix that breaks one of those for good would get through. Each one it ignores is in `night.log`.
- A trigger could in theory find the answer key by walking up from the work folder with relative paths. The key isn't in the target repo, but it's on the same disk.
- The OpenAI filter flags tasks worded around "forcing" failures, so the trigger switch is called `DETERMINISTIC=on`/`off` and the task text stays plain.

## CI

GitHub Actions runs typecheck, tests with coverage, and SonarQube Cloud (CI-based analysis, `SONAR_TOKEN` secret, gate "Sonar way", `sonar.qualitygate.wait=true`). The step 0 experiments in `checks/` are scanned but left out of coverage.

## Tools used

- Tirion wrote the original Vitest crew and does the trigger and fix work at night.
- Omega runs the Scout and work-flake workflows and handles checkpoints and resume.
- SonarQube Cloud gates this repo and every PR the crew opens.

Other tools: Claude Code, for planning, review, the Jest, pytest and Go support, and some later fixes.
