# Phase 3 release acceptance

The local demo runs both built Workers with isolated D1 and simulated Cloudflare queues. The browser and load harnesses generate test sessions and use the deterministic invoice extractor.

## Run the checks

Use the Node.js version in `.nvmrc` and the pnpm version in `package.json`. Install k6 and put its executable on your path. [Grafana k6 installation](https://grafana.com/docs/k6/latest/set-up/install-k6/)

```sh
pnpm install --frozen-lockfile
pnpm db:migrate:local
pnpm check
pnpm deploy:dry-run
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:load
pnpm audit --audit-level high
```

The migration command initializes the development database. The tests and benchmark apply the same migrations to fresh isolated databases. To watch the invoice demo in Chromium, run `pnpm test:e2e manual-workflow.spec.ts -g "saves one invoice" --headed` after building.

## Local acceptance evidence

| Check | Evidence |
| --- | --- |
| Signed webhook completes a two-step workflow | Chromium opens the persisted run history and shows the completed run. [Browser tests](../tests/e2e/manual-workflow.spec.ts) |
| Duplicate delivery creates one run and invoice | Two simultaneous signed deliveries return the same run ID. The browser shows one entry and one saved invoice. [Browser tests](../tests/e2e/manual-workflow.spec.ts) |
| Publishing preserves the active run's version | Publish version 2 while version 1 awaits approval. Approve the run, then verify its original version ID and final step. [Browser tests](../tests/e2e/manual-workflow.spec.ts) |
| Recovery preserves committed effects | The outbox tests recover a lost publication. The local queue test exercises the dead-letter handler and replays a stored invoice step after commit. The run has one invoice, one storage settlement, and one successor. [Outbox tests](../apps/app/worker/outbox.test.ts) · [Queue integration](../apps/app/worker/testing/queue-flow.integration.ts) |
| Retry preserves completed steps | The D1 contract test injects transient failures until the execution budget is exhausted. The browser test opens a seeded exhausted run and retries the original run while preserving its completed predecessor. [Recovery tests](../apps/app/worker/recovery.test.ts) · [Browser tests](../tests/e2e/manual-workflow.spec.ts) |
| Approval and tenant permissions | The owner approves once and can replay that decision. A viewer can read the run. Both the viewer and an outsider receive a denial when they try to approve or retry, and the outsider cannot read the run. [Browser tests](../tests/e2e/manual-workflow.spec.ts) |
| Bounded local load | k6 submits signed deliveries, polls the workspace-scoped run endpoint, and verifies the version and both step outputs for every completed run. [Load scenario](../tests/load/webhook.js) |

## Local benchmark

`pnpm test:load` provisions one workflow and webhook per workspace through the API. Two virtual users run five iterations each. Each virtual user keeps one run in flight and polls every 250 ms. Ten deliveries exercise the normal daily limit of five runs per workspace and ten runs across the demo. [Run admission policy](../packages/core/src/application/runs.ts)

Throughput is the k6 completion counter's per-second rate. The error rate counts iterations with failed admission, reads, execution, or verification. Time to execution start is the difference between the persisted acceptance and first-start timestamps. Polling affects the measured completion throughput. These measurements describe a small workload on the local simulator. [k6 custom metrics](https://grafana.com/docs/k6/latest/using-k6/metrics/create-custom-metrics/)

Measured December 5, 2026 on macOS arm64 with Node.js 22.22.0 and k6 2.4.0.

| Metric | Observed |
| --- | --- |
| Virtual users | 2 |
| Runs accepted and completed | 10 of 10 |
| Elapsed time | 10.7 s |
| Completion throughput | 0.94 runs/s |
| Run error rate | 0% (0 of 10) |
| p95 acceptance to first step | 1.01 s |

## Hosted checks

Live GitHub OAuth passed against the local app on December 5, 2026. The GitHub callback established a session, onboarding created a workspace with the owner role, and signing out and back in reopened the same workspace.

The deployed OAuth callback, hosted Workers and queue bindings, and Workers AI extraction still need verification. Once the Workers Free deployment is configured, check App Worker readiness and Execution Worker scheduled logs, sign in through the deployed GitHub callback, and confirm that the workspace survives sign-out and sign-in. Send one signed two-step workflow delivery. Enable live extraction for a single synthetic invoice and confirm the expected invoice fields, approval, and final run state. [Cloudflare setup](development.md#cloudflare-setup) · [GitHub sign-in setup](development.md#github-sign-in-and-workspace-access) · [Workers AI setup](development.md#invoice-demo-and-approvals)

Phase 4A adds the retention sweep and 350 MB intake pause, verified against local D1. Hosted verification still includes checking reported storage size and the scheduled handlers. The current editor publishes linear graphs, and invoice workflows can pause for approval. Exclusive graph branches, API key and membership management, version listing, and analytics and audit reads remain design requirements. [Storage safeguards](development.md#storage-safeguards) · [Database design summary](flowops-architecture.md#data-model)

## Standards review

The OpenAPI graph field currently describes the draft graph in prose. Clients need field definitions for its version, nodes, and edges. The review also found that retry eligibility is evaluated separately in D1 reads and writes, and that invoice review defaults are repeated in the editor and sample. [Workflow routes](../apps/app/worker/workflow-routes.ts) · [Run queries](../packages/persistence-d1/src/run-queries.ts) · [Manual retry](../packages/persistence-d1/src/manual-retry.ts) · [Graph editor](../apps/app/src/graph-editor.tsx) · [Workflow sample](../apps/app/src/workflow-workspace.tsx)
