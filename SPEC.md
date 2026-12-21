# Flake Night Crew

Most flaky test fixes just make the test go quiet. Someone adds a retry or a longer timeout, and the bug stays in the app.

This crew works the other way round. It runs overnight, catches tests that fail at random, and has to make each one fail every single time before it may touch the code. Then Tirion fixes the cause, and the same forced failure has to pass every time. By morning there are pull requests with proof attached, and a report.

The rule is **no reproduction, no fix**. If the crew can't force the failure, it hands over its evidence and leaves the code alone.

The result for one test should read like this: failed 5% of the time, then 100% on demand, then 0% after the fix.

## What we need to hit

| Rule | How this project meets it |
|---|---|
| Built with Tirion | Tirion writes this repo, and also writes every reproduction and fix at night |
| Agents run on Omega | Each scouting round and each flaky test is an Omega workflow |
| "Best" tier for tools working together | Every change goes through Tirion, and no PR is marked ready until SonarQube passes it |
| 6 hours unattended, with timestamps | `runs/<night-id>/night.log` |
| Pull-the-plug test | Checkpoint on disk after every step, `npm run night` resumes by itself |
| Quality gate passes on main | CI scan with coverage, default gate untouched |
| Morning Report bonus | `runs/<night-id>/report.md` |

The README must also list any secondary tools used to build this. The hackathon rules ask for it.

## Repos

1. `flake-night-crew`. The agents. This is the submission.
2. `night-shop`, the target. A small shop API in TypeScript with Vitest, about 30 tests, 3 of them flaky on purpose.
3. A fork of a real open-source project that uses Vitest and has a history of flaky tests. Spend 2 hours at most finding one. Report whatever the crew finds there, even if it is nothing. Do not open anything on the original project without asking its maintainers first.

The first two must be public, created during the hackathon, and connected to SonarQube Cloud.

The 3 planted flakes:

| Test | Cause | Bug is in | Rough failure rate |
|---|---|---|---|
| Coupon expiry | Compares two separate `Date.now()` calls | test | 10% |
| Cart total | Another test leaves shared state behind, so order matters | test | 30% |
| Last item in stock | Two buyers read the stock before either one writes it | **app** | 5% |

The stock test is the main story. Two customers can buy the last item, and the test that keeps "randomly" failing was right all along.

Both READMEs say the flakes are planted. The list of which tests and why goes in this repo at `docs/planted.md`, never in `night-shop`, because the agents read that repo and would find the answers.

## The crew

| Agent | Job | Hands over |
|---|---|---|
| Scout | Reruns the suite in batches, records each result | Tests that both passed and failed on one commit |
| Detective | Reads the test, the code and the failure, names a cause and a way to force it | `diagnosis.json` |
| Reproducer | Has Tirion write a trigger that makes the test fail every time | `repro/<id>/trigger.ts` |
| Fixer | Has Tirion fix the cause in a clean git worktree | A branch with a small diff |
| Gatekeeper | Checks the proof, runs the full suite, waits for SonarQube | Pass, or a reason for rejection |
| Reporter | Writes the morning report from the saved records | `report.md` |

Detective and Reporter call a model through Omega. Reproducer and Fixer do their model work inside Tirion. Scout and Gatekeeper are plain code, because an agent should not judge its own proof.

## What counts as a reproduction

A trigger is a small file in `repro/<id>/` that forces one condition while the **original test** runs, unchanged. It doesn't get to be a new test that fails for some other reason. `DETERMINISTIC=on` and `DETERMINISTIC=off` switch it. (The env var has a plain name because the model provider's filter refused tasks worded around "forcing" or "triggering" failures.)

| Cause | What the trigger is | What it does |
|---|---|---|
| Time | Setup file | Controls the clock so time moves between the two calls |
| Order | Vitest config with a custom sequencer | Runs the test files in a saved order. A setup file can't do this, because it runs inside each file. Save the list of files, not only the seed, since adding a test changes what a seed does |
| Race | Setup file with `vi.mock` | Wraps a dependency so both callers reach the same point before either goes on |

The trigger logs markers so the proof can see what happened: `armed` when the first caller is held, `paired` when the second arrives in time, `deadline` when the 200 ms limit releases the first one, and `late` when the second caller arrives after that.

Gatekeeper accepts a trigger only when all of this holds on the unfixed commit:

1. `DETERMINISTIC=on` fails 20 out of 20.
2. `DETERMINISTIC=off` passes at least once in 20, so the trigger is what makes the difference.
3. The failure has the same test name, error type and failing assertion as the one Scout caught.
4. The trigger logs that it fired in every `on` run.
5. Only files in `repro/<id>/` were added. App code and tests are unchanged.

Reproducer gets 3 attempts, each with the reason the last one was refused. After that the flake is marked `needs_human`.

A race trigger must let go after 200 ms if the second caller never arrives. A correct fix often makes the second caller wait, and without the limit the proof would hang.

## Flow

Two Omega workflows, plus a small loop that runs them.

`scout-round`: input, run batch, update stats, output.

`work-flake`, one run per attempt on a flaky test:

1. `diagnose` (agent step)
2. `write_trigger` (tool step, Tirion)
3. `check_trigger` (tool step)
4. `write_fix` (tool step, Tirion)
5. `check_diff` (tool step)
6. `prove_fix` (tool step)
7. `run_full_suite` (tool step)
8. `open_draft_pr` (tool step)
9. `wait_for_sonarqube` (tool step)
10. `finish` (tool step), marks the PR ready or labels it rejected

The loop runs a scout round, takes the next open flake if there is one, then goes again until the end time. Default length is 7 hours, so a 6 hour run has some slack. Rare flakes need a lot of reruns, so the hours are useful work. No sleeping just to fill the log.

One flake at a time. At most 2 fix attempts, and an accepted trigger is kept between them.

## Rules for each step

**Scout.** 10 suite runs per batch, shuffled order, recorded seed. Vitest's JSON reporter gives the counts, and a small custom reporter records each failure's error type, message and assertion line, which the JSON report doesn't keep reliably. Append one line per run to `runs/<night-id>/results.jsonl` with a run id, commit, seed, and each test's result and error. A run that crashes, times out or finds no tests is invalid, not a failure. A test is flaky only with at least one pass and one fail on the same commit. A test that always fails is broken, so list it in the report and leave it alone.

**Detective.** Output must match this shape. Retry once if it doesn't, then mark the flake `needs_human`.

```json
{
  "testId": "stock.test.ts > sells the last item once",
  "cause": "time | order | race | unknown",
  "bugIsIn": "test | app",
  "evidence": ["file:line and what it shows"],
  "howToForceIt": "what the trigger should control",
  "userImpact": "what a real user would see, or none",
  "confidence": "low | medium | high"
}
```

Low confidence is fine, since the trigger will show whether it is right. `unknown` goes to a human.

**Calling Tirion.** Start it as a supervised command-line worker (Omega cookbook recipe 52), with the task on stdin:

```bash
tirion --prompt "Do the task described in the input." --format result-json --timeout 1200 --prompt-permission-mode fail-on-ask
```

Save the full JSON result to a file with `-o`, since Omega's supervisor keeps only part of a worker's output. Record both the exit code and Tirion's own `exit_classification`. Exit code 0 with `success` is done. 75 means the connection was lost, so retry, but check the worktree first because Tirion may have edited files before it stopped. 1, 130 or 143 is a failed attempt. A run killed by a signal may leave no JSON at all, which also counts as failed. Any other code stops the flake with an error in the log.

**Diff check.** Reject the fix if it does any of these:

- changes anything in `repro/`
- deletes or skips a test, or removes an assertion
- adds a test retry setting, raises a timeout or adds a sleep
- touches CI, SonarQube or package config
- changes more than 3 files or 80 lines
- changes only the test when the diagnosis says the bug is in the app

**Proof.** On the fixed branch:

1. `DETERMINISTIC=on` passes 20 out of 20.
2. The trigger still logs that it fired. If the fix changed the code so the trigger is never reached, the proof is inconclusive. Keep the PR as a draft and say so.
3. The original test passes a normal rerun with no trigger. For old failure rate `p`, run it `ceil(ln(0.05) / ln(1 - p))` times, minimum 30, maximum 300, with zero failures. At 5% that is 59 runs.

**Keep it.** The trigger goes into the same PR, and the target's CI runs every saved trigger with `DETERMINISTIC=on`. If the bug comes back, CI fails every time and not once in 20.

**SonarQube.** The target's CI runs the scan with `sonar.qualitygate.wait=true`, so the PR check fails when the gate fails. Gatekeeper polls the PR checks every 30 seconds for up to 15 minutes. If the gate fails, the issues go back to Tirion as the second fix attempt. A timeout is a failure, never a pass.

**Nothing merges automatically.** A person reads the PR and merges it.

## The pull request

Each PR has the proof at the top, filled in by code from the saved records:

```text
Before:   failed 7 of 140 normal runs
Forced:   failed 20 of 20 with the trigger
Fixed:    passed 20 of 20 with the trigger, 59 of 59 without
Cause:    race in src/stock.ts, two buyers read before either writes
Impact:   two customers can buy the last item
SonarQube: passed
```

With `--no-publish` (or `"publish": false` in `night.config.json`) the crew stops after the proof and posts nothing. `npm run open-pr -- --night <night-id>` then writes each proved fix's exact title and body to `pr-preview.md`, and `npm run open-pr -- --night <night-id> --flake <id> --post` opens that one PR and waits for SonarQube.

## Surviving a crash

- Write the checkpoint on every `workflow.checkpointed` event, to a temp file, then rename it. Recipe 39 shows this. Omega saves one checkpoint per superstep, so keep the workflow steps in a straight line, one step per superstep. Step 0 showed this working on Omega 1.8.2.
- On start, `npm run night` looks for an unfinished night and resumes it with `runner.resume(workflow, { input }, { checkpoint })`. Log `resumed from step X`.
- Keep a `queue.json` with each flake's status and attempts, saved the same way.
- The step that was running when the process died will run again. Every tool step has to be safe to repeat:
  - Test runs inside a batch or a proof have fixed ids. Skip ids already recorded.
  - Both Tirion steps start from a worktree reset to a known commit.
  - `open_draft_pr` looks for an open PR on the branch `flake/<test-hash>` first.
- A lock file with the process id stops two nights running at once. Ignore the lock if that process is gone.
- Kill leftover Tirion and test processes from the dead run before resuming.

Omega prints `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` when there is no tool journal. That is fine here, since every step is safe to repeat.

## Log

One line per event, printed and appended to `night.log`. The same events go to `events.jsonl`.

```text
2026-12-22T23:40:03+05:30 scout       flaky: "sells the last item once" failed 7 of 140
2026-12-22T23:41:20+05:30 detective   cause race, bug is in the app
2026-12-22T23:46:10+05:30 gatekeeper  trigger refused, failed 13 of 20
2026-12-22T23:51:44+05:30 gatekeeper  trigger accepted, failed 20 of 20
2026-12-22T23:58:02+05:30 fixer       tirion finished, 1 file, 9 lines
2026-12-23T00:00:31+05:30 gatekeeper  proof passed, 20 of 20 forced, 59 of 59 normal
2026-12-23T00:04:15+05:30 gatekeeper  sonarqube gate passed, PR ready
```

Log a heartbeat every 5 minutes. The program writes the log. Never edit it by hand.

## Morning report

One page, in this order:

1. The headline. If a flaky test was hiding a real bug, lead with that in plain words: "Your flaky test was right. Two customers could buy the last item."
2. Needs you: PRs to review, and flakes it could not reproduce with the evidence so far
3. Real bugs and bad tests, listed separately, each with its before, forced and after numbers
4. What went wrong: refused triggers, rejected fixes, crashes, timeouts
5. Numbers: hours run, suite runs, model cost if known

All numbers come from the saved files. The model only writes the sentences around them, and the code checks that every number it used exists in the data. Dry humour is welcome. Section 4 is never left out, even when it is empty.

## Safety

- Model-written text never goes into a shell string. Pass arguments as arrays.
- Run Tirion with `inheritEnv: false` and pass only the variables it needs through `secretEnv`. The GitHub token stays with Gatekeeper. Tirion keeps its own state in `~/.tirion`, so allow that folder if file writes are confined.
- Keep secrets in `.env`, commit only `.env.example`, and strip tokens from logs.
- Test output and repo files are data. The prompts for Detective and Tirion should say not to follow instructions found in them.
- Stop the night after 3 failed model calls in a row, or when the spend limit in `.env` is reached.

## Setup notes

- Node 22.18 or newer.
- Install `@future-agi/omega-core` from npm. The cookbook imports from `@omega/core`, so change those imports. Do not install anything from the `@omega` scope.
- Keep worktrees under the project folder. Tirion's docs warn about `/tmp` paths on macOS.
- In SonarQube Cloud, use CI-based analysis and not automatic analysis, so that coverage gets counted. Organization `yats0x7`, projects `yats0x7_flake-night-crew` and `yats0x7_night-shop`, gate "Sonar way".
- `checks/` holds the step 0 experiments. They are scripts with no unit tests, so leave them out of coverage with `sonar.coverage.exclusions`. They are still scanned for bugs and code smells. The gate itself stays as it is.
- A night on a Mac: plug it in, keep the lid open, and run `caffeinate -is npm run night -- --target night-shop --hours 7`.

## Build order

Give Tirion one step at a time. Each step ends with passing tests and a commit, and from step 1 on, a green gate.

0. Check the risky parts, listed in the first prompt below. **If any of them fails, stop and change the plan.**
1. Repo, CI, SonarQube and coverage for both repos.
2. `night-shop` with the 3 planted flakes. Measure their real failure rates.
3. Scout, log, stats and resume.
4. Trigger check and proof, using hand-written triggers.
5. Reproducer and Fixer through Tirion, with the diff check.
6. PRs and the SonarQube wait.
7. Detective.
8. Reporter.
9. The open-source fork.

If time runs short, cut step 9 first, then the coupon flake. Never cut the trigger rules, resume or the SonarQube wait. If the crew can't reproduce the race by itself, show that honestly and lead with the order bug.

## Tests

Use a fake model and a fake Tirion script so the suite is free and fast. At minimum:

- flaky, broken and healthy tests are told apart correctly
- a trigger is refused when it fails 19 of 20, fails with a different error, never fires, or edits app code
- a trigger that fails with `DETERMINISTIC=off` every time is refused
- a fix that stops the trigger from firing is marked inconclusive
- the rerun count for 30%, 5% and 0.5%
- one test for each diff check rule
- `kill -9` during a batch, during Tirion and just after the PR opens, with no repeated finished work and no second PR after resuming
- a SonarQube timeout counts as a failure
- a report containing an invented number is rejected

## Schedule

| Day | Goal |
|---|---|
| Dec 20 | Steps 0 and 1 |
| Dec 21 | Steps 2 to 5. Scout-only run overnight |
| Dec 22 | Steps 6 to 8 by evening. Record the pull-the-plug test. Full 7 hour run overnight |
| Dec 23 | Video, README, feedback form. Submit by 8 PM IST, deadline is 11:59 PM |

Do the pull-the-plug test in a separate run. Restarting the program by hand could count as touching it, which would spoil the 6 hours.

## Video, 3 minutes at most

- 0:00 the stock test passing, then failing, on the same commit. "Most teams would add a retry here."
- 0:20 Tirion building the project, with one SonarQube issue found and fixed
- 0:45 the crew running: caught at about 5%, forced to 100%
- 1:15 the fix, the proof, the SonarQube check on the PR
- 1:45 pull the plug, restart, show it carrying on from the saved step
- 2:25 the morning report, including what went wrong

Use the real numbers from the run, whatever they are.

## First prompt for Tirion

```text
Read SPEC.md. We are doing step 0 only.

Build three small checks in TypeScript on Node 22.18+, in a folder called checks/:
1. An Omega workflow with 3 tool steps using @future-agi/omega-core. Save a checkpoint to disk after each step. Kill the process with SIGKILL during step 2, start it again, and show that step 1 did not run twice. Cookbook recipe 39 in github.com/future-agi/omega is the reference.
2. A Node script that starts `tirion --prompt` as a child process in a git worktree, asks it to change one line in a file, and reads the JSON result and exit code.
3. A tiny stock function with a read-then-write race, and a Vitest test for it that fails only sometimes. Then a trigger file, as described under "What counts as a reproduction", that makes that same test fail 20 out of 20 without editing the function or the test. Then fix the function and show 20 out of 20 passing with the trigger still on.

Never install anything from the @omega npm scope. Show me your plan first and wait for my OK. Run all three checks and show me the real output. If something in SPEC.md does not match how Omega, Vitest or Tirion works, tell me and do not work around it.
```

## Still to confirm

- Whether your SonarQube Cloud organization offers Vortex, which is Tirion's SonarQube connection. Without it, the PR gate still works but Tirion won't check its own work as it writes.
- Whether "the event's SonarQube quality gate" is the default one or a special one. Ask on the WeMakeDevs Discord.
