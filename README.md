# Flake Night Crew

Flake Night Crew is being built to find tests that sometimes pass and sometimes fail on the same commit. It aims to force each failure on demand, then prove the fix works with and without the trigger. The current code classifies recorded test results and calculates how many normal reruns a fix needs.

**No reproduction, no fix.** If the crew can't force the original test to fail reliably, it reports the evidence and leaves the code alone.

## Step 0: stock race proof

- Normal runs: **5 of 100** failed.
- Forced runs before the fix: **20 of 20** failed.
- Forced runs after the fix: **0 of 20** failed.

## Run the project

Use Node.js 22.18 or newer. Run `npm install` from the root to create `package-lock.json` the first time. Once the lockfile exists, use `npm ci` for repeat installs and include the lockfile in the repository so CI can use it too.

```sh
npm run typecheck
npm test
npm run test:coverage
```

To scout a repository, select a target name from `night.config.json`, for example:

```sh
npm run night -- --target night-shop --hours 1
```

Target names use lowercase letters, digits, and hyphens. The configured paths are relative to this project's root, not to the directory from which you launch the CLI.

To check a hand-written trigger against Scout's latest evidence for a test, and optionally prove its fix:

```sh
npm run prove -- --target night-shop --test 'src/orders.test.ts > checkout > sells the last item only once' --trigger race --fix race
```

The command needs Scout to have recorded both a pass and a failure first. It leaves the detached worktree under `runs/<night-id>/worktrees/` with the trigger in `repro/<id>/` so it can be retained with the fix. Phase counts go to `night.log` and `events.jsonl`; raw trial artifacts go under `runs/<night-id>/proof/`. The fixture names resolve under `fixtures/`, not in the target checkout.

The cart order fixture is for a whole-file run: Vitest's file sequencer cannot run a sibling test excluded by `-t`. In a worktree containing `repro/order/`, use `TRIGGER=on TRIGGER_MARKERS=/absolute/path/to/markers.log node node_modules/vitest/vitest.mjs run src/cart.test.ts --config repro/order/vitest.config.ts --configLoader=runner`. The single-test proof command will not accept this fixture for the cart test because the sibling that contaminates the cart is filtered out.

The night loop scouts one batch, then works the oldest open flake before scouting again. The Detective uses `detectiveModel` in `night.config.json` (default `ollama:qwen3:8b`) on `OLLAMA_HOST` (default `http://localhost:11434`). If the Tirion spend cap or three consecutive failures stop new work, Scout continues until the deadline. Restart the same night command to resume the active workflow.

For a manual run, use `npm run work -- --target <name> --test '<Scout test id>' --detective`, or replace `--detective` with `--diagnosis <fixture-name>` to use a saved diagnosis.

`npm run work` publishes a proved fix and its saved trigger to the target's GitHub `origin`. It uses the target's Git author configuration and the GitHub CLI's stored login. It opens or reuses a draft and marks it ready only when the SonarQube check passes; a failed or timed-out gate leaves it in draft with `needs-human`. Review and merge are manual.

Coverage is written to `coverage/lcov.info`. The step 0 experiments live in a separate package. To typecheck them and repeat the stock race proof:

```sh
cd checks
npm ci
npm run typecheck
npm run check:race
```

CI uses CI-based SonarQube Cloud analysis with the `SONAR_TOKEN` repository secret. Fork pull requests run checks but cannot scan with that secret. The `checks/` scripts are analyzed but excluded from coverage.

## Tools used

- Tirion — implementation and code changes.
- Omega — workflow execution and checkpointing.

Other tools: TBD
