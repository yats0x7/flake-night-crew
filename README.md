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
