# Phase 2 local demo

Use a fresh checkout, the Node.js version in `.nvmrc`, and the pnpm version in `package.json`. The demo uses local D1 and simulated Cloudflare queues. The harness seeds a workspace owner, publishes a workflow, and reads results through the application interfaces.

## Run the release checks

From the repository root, run these commands in order.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate:local
pnpm check
pnpm deploy:dry-run
pnpm exec playwright install chromium
pnpm test:e2e
pnpm audit --audit-level high
```

On a fresh Linux machine that needs Chromium system packages, use `pnpm exec playwright install --with-deps chromium`, as CI does. [Playwright browser dependencies](https://playwright.dev/docs/browsers#install-system-dependencies)

Wrangler applies the workflow, run admission, and step-attempt migrations to the local development database. The test harness starts with separate empty D1 storage and applies the same migrations. `pnpm check` runs the repository contracts, builds both Workers, and then runs the two-Worker queue tests. The browser smoke test verifies that the built SPA and API share an origin.

## Successful run

```sh
pnpm --filter @flowops/app test:queue -t "runs two steps"
```

The harness admits a `constant` → `passthrough` workflow, then publishes a newer version before dispatch. The run succeeds using the originally pinned version, with `{"total":42}` saved for each step. Reading the timeline in sequence returns `run_accepted`, `step_claimed`, `step_succeeded`, `step_claimed`, and `step_succeeded`. This command uses the build produced by `pnpm check`.

## Duplicate trigger

```sh
pnpm --filter @flowops/app exec vitest run worker/run-admission.test.ts -t "replays concurrent submissions"
```

The harness submits the same key and equivalent JSON input twice concurrently. One request is accepted and the other returns the same run ID. D1 contains one run, receipt, first step, timeline event, and outbox entry. Reusing the key with different input returns an idempotency conflict.

## Interrupted execution

```sh
pnpm --filter @flowops/app exec vitest run worker/recovery.test.ts -t "recovers one abandoned claim"
pnpm --filter @flowops/app test:queue -t "recovers through the real dead-letter handler"
```

The first test expires an abandoned claim and races two recovery attempts. One advances the step to generation 2 with a persisted retry delay. The old generation's settlement and dead-letter notice leave the run unchanged.

The queue test delivers an exhausted generation to the built Worker's dead-letter handler, which records `step_recovered`. It then simulates a lost acknowledgement after committing the step result and delivers that job again. The workflow succeeds with one result per logical step and an ordered timeline of six events, including exactly one recovery and two successful step settlements.
