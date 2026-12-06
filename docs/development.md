# Development and deployment

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/app` | React and Tailwind shell, Hono API, and the App Worker's Wrangler configuration. |
| `apps/execution` | Private Worker that publishes outbox jobs and executes queue deliveries. |
| `packages/core` | Application interfaces, including `StorageHealth`. |
| `packages/persistence-d1` | Drizzle D1 adapter, schema entry point, and Drizzle Kit configuration. |
| `database/migrations` | Shared D1 SQL migration history and Drizzle metadata. |
| `database/test-fixtures` | SQL fixtures for local Workers tests. |
| `tests/e2e` | Browser and authenticated HTTP checks against the built Workers. |
| `tests/load` | Local k6 workload for signed webhook admission and queue execution. |
| `.github/workflows/ci.yml` | Frozen install, local D1 migrations, lint, type checks, D1 and queue tests, builds, deployment dry runs, browser smoke test, and dependency audit. |

The [architecture report](flowops-architecture.md) describes the eventual workflow features. Both Workers wire the Drizzle D1 adapter into the shared `StorageHealth` interface at their entry points. Apply the shared migrations before running execution. The Execution Worker uses cron to publish due outbox jobs and dispatches again after settling steps.

## Local configuration

Run `pnpm dev` from the repository root. The Cloudflare Vite plugin starts the App Worker and its auxiliary Execution Worker with local bindings. Both use the same placeholder D1 ID so they see the same local database. The App Worker exposes `/api/health` and `/api/openapi.json`; scheduled readiness checks in the Execution Worker log whether its D1 query completes.

Local databases and queues use the simulator. Define application tables under `packages/persistence-d1/src/schema`, then generate and review the migration SQL before applying it to the App Worker's local D1 binding.

```sh
pnpm db:generate
pnpm db:migrate:local
```

Commit the generated SQL files and Drizzle metadata together. The Workers integration suite applies the same migration files to isolated D1 storage. The Phase 2A migration probe uses a separate test fixture directory and never enters the shared migration history.

### GitHub sign-in and workspace access

Create a GitHub OAuth App with homepage URL `http://localhost:5173` and callback URL `http://localhost:5173/api/auth/callback/github`. Set these values in the ignored `apps/app/.dev.vars` file. Generate a unique authentication secret with `openssl rand -hex 32`. [Better Auth GitHub setup](https://better-auth.com/docs/authentication/github)

```dotenv
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=<generated secret>
GITHUB_CLIENT_ID=<OAuth app client ID>
GITHUB_CLIENT_SECRET=<OAuth app client secret>
```

Run `pnpm db:migrate:local` and `pnpm dev`, then open the configured origin in your browser. Choose **Sign in with GitHub** and create your workspace. Onboarding creates the workspace, its owner membership, and its audit event in one D1 batch. A repeated submission returns the user's existing workspace. Workspace reads resolve the current membership from the authenticated session and return its role. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

The [auth migration](../database/migrations/0003_github_auth.sql) adds sessions, GitHub accounts, and OAuth verification records. It reuses the existing `user` table and its IDs. Existing unlinked identities retain their memberships and require explicit account linking work if they later need GitHub access. OAuth sign-in encrypts provider tokens before storing them. A guarded cleanup after the callback's account write attempt allows a retry when that write fails, with deletion limited to the newly created user without an account, session, or workspace membership. [Better Auth Drizzle adapter](https://better-auth.com/docs/adapters/drizzle) · [Better Auth account options](https://better-auth.com/docs/reference/options#account)

Run `pnpm --filter @flowops/app exec vitest run worker/auth.test.ts worker/workspaces.test.ts` to verify the callback with simulated GitHub responses and inspect the behavior against local D1. Use real OAuth credentials for a live sign-in check. For hosted sign-in, use the deployed HTTPS origin and its matching GitHub callback URL, and store the secret values as App Worker secrets. [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

### Manual workflow demo

After signing in, select a workspace where you are an owner or editor. Choose **Save sample draft**, **Publish workflow**, and **Run workflow**. The `constant` and `passthrough` steps each return `{"total":42}`. The run page reads the pinned version ID, step outputs, and ordered events from D1. Its URL reopens the run for current workspace members.

### Workflow editor and run history

Choose **Create workflow** to start an empty draft. Add `constant` and `passthrough` steps on the canvas. Edit a constant’s JSON value in the step panel. Draw a connection on the canvas or use **Connect from** and **Connect to**. **Save draft** persists the graph and node positions. **Publish workflow** validates the saved revision and creates an immutable version. The server rejects a stale revision, and the editor offers to discard local edits and load the current draft. Existing graphs without positions open with a default layout. [React Flow interactivity](https://reactflow.dev/learn/concepts/adding-interactivity)

**Run history** lists the workspace’s newest runs first. Open a run to inspect its pinned version, persisted outputs, and event timeline. Owners and editors can retry one eligible failure within the original run deadline, subject to active-run capacity. A retry resumes the original run and preserves its version and completed steps. Viewers can open published definitions and run history.

The workspace API requires a session. Workflow and run writes require the configured app origin and an owner or editor membership. Trigger settings require an owner membership.

| Method | Path under `/api/workspaces/{workspaceId}` | Purpose |
| --- | --- | --- |
| GET | `/workflows` | List workflows visible to the member. |
| POST | `/workflows` | Create a named draft. |
| GET | `/workflows/{workflowId}/draft` | Read the editable draft and its revision. |
| PUT | `/workflows/{workflowId}/draft` | Save a graph against its expected revision. |
| GET | `/workflows/{workflowId}/published` | Read the current published definition. |
| POST | `/workflows/{workflowId}/publish` | Publish an immutable version for a draft revision. |
| POST | `/workflows/{workflowId}/runs` | Start a manual run with an `Idempotency-Key` and JSON input. |
| GET | `/runs` | Read newest-first history. Pass the returned cursor as `before=<acceptedAt>:<id>` for older results. |
| GET | `/runs/{runId}` | Read persisted run status and step outputs. |
| GET | `/runs/{runId}/events` | Read ascending event sequences with optional `after` and `limit` parameters. |
| POST | `/runs/{runId}/retry` | Reopen an eligible failed step with a UUID `operationId` that can be reused if the response is lost. |

After accepting a manual run or retry, the App Worker attempts outbox dispatch in the background. The Execution Worker consumes the message and dispatches subsequent steps. Its scheduled sweep recovers eligible outbox rows after publication failures. The browser polls active runs and reads new events after its last cursor. [Workers `waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)

Run `pnpm build` and then `pnpm test:e2e manual-workflow.spec.ts` to verify editing, publication, run history, and manual retry through Chromium, the built Workers, D1, and queues. Tests seed signed sessions and an exhausted-step fixture in an isolated local harness. [Wrangler integration test harness](https://developers.cloudflare.com/workers/wrangler/api/#createtestharness)

### Signed webhooks and UTC schedules

Apply migration `0004_workflow_triggers.sql` using `pnpm db:migrate:local`. Open a published workflow as a workspace owner and expand **Triggers**. Each workflow has one webhook endpoint and one schedule.

To enable webhooks, generate a 32-byte key with `openssl rand -hex 32` and add it as `FLOWOPS_WEBHOOK_ENCRYPTION_KEY` in the App Worker's ignored `apps/app/.dev.vars` file. Set the same binding as an App Worker secret for a hosted environment. Restart local development after changing it. Keep the encryption key with the database during a migration. Changing that key requires reissuing the existing endpoint secrets. [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

Choose **Enable webhook** and copy the URL and one-time signing secret. Rotation preserves the endpoint URL and invalidates the previous secret. Revocation clears the encrypted secret. Send an uncompressed, UTF-8 JSON body to `POST /hooks/{endpointId}`.

| Header | Value |
| --- | --- |
| `X-FlowOps-Timestamp` | Unix time in seconds within five minutes of the Worker clock. |
| `X-FlowOps-Delivery` | Unique delivery ID for this endpoint, up to 128 ASCII characters using letters, digits, periods, underscores, or hyphens. Start with a letter or digit. |
| `X-FlowOps-Signature` | `v1=` followed by the hex HMAC-SHA-256. Sign the UTF-8 prefix `<timestamp>.<delivery-id>.` followed by the exact body bytes. Use the displayed signing secret as UTF-8 text. |

Set `FLOWOPS_WEBHOOK_URL` and `FLOWOPS_SIGNING_SECRET` in your local environment, then send a sample delivery with Node.js.

```sh
node --input-type=module <<'JS'
import { createHmac, randomUUID } from "node:crypto";
const { FLOWOPS_WEBHOOK_URL, FLOWOPS_SIGNING_SECRET, FLOWOPS_DELIVERY_ID } = process.env;
const delivery = FLOWOPS_DELIVERY_ID ?? randomUUID();
const timestamp = String(Math.floor(Date.now() / 1000));
const body = JSON.stringify({ total: 17 });
const signature = createHmac("sha256", FLOWOPS_SIGNING_SECRET)
  .update(`${timestamp}.${delivery}.${body}`)
  .digest("hex");
const response = await fetch(FLOWOPS_WEBHOOK_URL, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-FlowOps-Timestamp": timestamp,
    "X-FlowOps-Delivery": delivery,
    "X-FlowOps-Signature": `v1=${signature}`,
  },
  body,
});
console.log(response.status, delivery, await response.json());
JS
```

A `202` response contains the accepted run ID. On retry, reuse the delivery ID and input, and generate a fresh timestamp and signature. Reusing a delivery ID with changed input returns `409`. Invalid, expired, or revoked credentials return `401`. Quota rejection returns `429` with a `Retry-After` hint. The raw body limit is 128 KiB and the canonical run input limit is 32 KiB. [Workers Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)

For scheduling, enter five numeric UTC cron fields with wildcards, lists, ranges, or steps. For example, `0 9 * * 1-5` runs at 09:00 UTC on weekdays. Enter JSON input, enable the schedule, and save it. The existing one-minute Worker trigger scans due schedules and coalesces missed ticks into one run. If admission succeeds, D1 advances to the next future occurrence in the same transaction. Quota denial leaves the schedule due. Disable it by unchecking **Enable schedule** and saving. Use **Refresh runs** to see the trigger type in history. [Cloudflare scheduled handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) · [Cron expression parser](https://github.com/harrisiirak/cron-parser)

The owner API groups settings under `/api/workspaces/{workspaceId}/workflows/{workflowId}/triggers`. Use `GET` for settings, `PUT /webhook` to issue or rotate a secret, `POST /webhook/revoke` to revoke it, and `PUT /schedule` to configure the schedule. Writes require `expectedRevision`, with zero for initial creation. A stale revision returns `409`.

Run `pnpm build` and then `pnpm test:e2e manual-workflow.spec.ts -g 'duplicate signed webhook|coalesces missed'` to exercise the triggers locally. The tests use a synthetic key, simulated Cron invocations, and the real local queue consumer.

### Invoice demo and approvals

Apply migration `0005_invoice_approvals.sql` with `pnpm db:migrate:local`. The Execution Worker defaults to `FLOWOPS_INVOICE_AI=sample`, which extracts fields from the built-in invoice text locally.

Choose **Save invoice sample** in the workspace, then publish and run it. The input editor provides the sample text as `{"invoiceText":"..."}`. Signed webhooks accept the same JSON input. The sample extracts the invoice fields, validates them, saves one invoice, checks whether it needs review, and continues to a final step after approval.

| Node | Behavior |
| --- | --- |
| `extract_invoice` | Reads up to 4,096 UTF-8 bytes of invoice text and requests structured extraction. Publish at most one extraction node per workflow. |
| `validate_invoice` | Requires an invoice number, vendor, supported currency, and a nonnegative safe integer total in minor units. A supplied date must use `YYYY-MM-DD`. |
| `store_invoice` | Saves the validated fields in D1 with a unique originating step. |
| `review_invoice` | Opens a request when the amount meets the configured threshold or the currency differs from the configured review currency. The sample uses USD 1,000.00. |

The demo supports USD, EUR, GBP, and AED. Amounts use hundredths of the input currency. Use synthetic invoice text in the portfolio demo.

Run details display saved invoices and approval requests. Owners and editors can approve or reject. Viewers can read the records. Approval resumes the original run on its pinned workflow version. Rejection ends the run and preserves the invoice already written by the preceding step. Open approvals expire after 12 hours or at the original run deadline, whichever comes first.

The decision endpoint is `POST /api/workspaces/{workspaceId}/runs/{runId}/approvals/{approvalId}/decision`, with `decision` set to `approved` or `rejected` and a UUID `operationId`. Reuse the operation ID with the same decision after a lost response. The D1 transaction records the decision, audit event, and next outbox entry together.

To enable live extraction, set the deployed Execution Worker's `FLOWOPS_INVOICE_AI` variable to `workers-ai` on Workers Free. The `AI` binding runs `@cf/meta/llama-3.3-70b-instruct-fp8-fast` in JSON mode, with a 256-token response cap and a 20-second local timeout. Zod validates the returned fields. [Workers AI model](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/) · [Workers AI Free allocation](https://developers.cloudflare.com/workers-ai/platform/pricing/)

Run `pnpm build` and `pnpm test:e2e manual-workflow.spec.ts -g 'saves one invoice'` to verify duplicate signed deliveries and approval in Chromium. Run `pnpm --filter @flowops/app exec vitest run worker/invoice-approvals.test.ts` for validation, rejection, rollback, and expiry. Both use local D1 and deterministic extraction. [Testing Workers AI offline](https://developers.cloudflare.com/workers/testing/vitest-integration/#offline-and-local-binding-support)

### Workflow publishing contract

The publishing suite seeds workspace actors in isolated D1 and calls the workflow application interface. Run it with `pnpm --filter @flowops/app exec vitest run worker/workflow-publishing.test.ts`. Drafts can be incomplete. Publishing accepts the initial linear graph of `constant` and `passthrough` nodes after validating its structure and configuration.

Wrangler generates each Worker's binding declarations from its configuration during `pnpm typecheck`. Change the Wrangler configuration when a binding changes. Use ignored `.dev.vars` files for local secrets and Wrangler secrets for deployed Workers when those integrations are added. [Workers local development](https://developers.cloudflare.com/workers/local-development/multi-workers/) · [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

### Manual run admission contract

The second migration adds runs, trigger receipts, logical steps, run events, and the outbox. Run `pnpm --filter @flowops/app exec vitest run worker/run-admission.test.ts` to exercise `startRun` using a published workflow and local workspace members.

An owner or editor supplies a caller-generated idempotency key of at most 128 UTF-8 bytes and a JSON input of at most 32 KiB. Reusing the key for the same actor, workflow, and canonical JSON input returns the original run, including its pinned version. Reusing it with different input returns a conflict. A new run receives a 24-hour deadline and a generation-1 outbox row. The D1 batch checks quotas and commits the run, receipt, first step, event, and outbox row together. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

### Queue execution contract

Run `pnpm build` and then `pnpm test:queue` to exercise the built Execution Worker through a simulated Cloudflare queue. The test uses isolated D1 and a workspace fixture, then reads the persisted run and timeline through the workspace-scoped query interface. `pnpm check` runs this test after building. [Workers Vitest configuration](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/)

The test publishes a `constant` → `passthrough` workflow and verifies both steps produce the same output. Its timeline contains `run_accepted` followed by one `step_claimed` and one `step_succeeded` for each step. Queue messages carry the step ID and generation. Busy or uncertain deliveries are retried. An unconfirmed publication can reuse the generation after its dispatch lease expires. [Cloudflare queue acknowledgement and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/#explicit-acknowledgement-and-retries)

### Execution recovery and expiry

The scheduled handler closes overdue runs, recovers abandoned claims and unclaimed deliveries, then publishes due outbox entries. The same Worker consumes `flowops-steps-dead-letter`. It checks the generation and step state before recording broker exhaustion. Expired claims and obsolete deliveries cannot change the result or advance the workflow. [Cloudflare dead-letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)

Automatic retry persists a jittered delay and advances the dispatch generation. Each retry cycle permits three execution attempts, each generation permits five publish attempts, and a step permits three consecutive redispatches without a claim. Ambiguous queue sends retain their generation and wait at least through their dispatch lease. Automatic and manual retries require enough time for a new claim within the original run deadline.

Owners and editors can use the recovery repository from the local harness to request one audited retry of a run that exhausted a retry budget. The operation ID lets a repeat return the committed result. The retry preserves completed steps and checks active-run capacity in the same transaction.

Run `pnpm --filter @flowops/app exec vitest run worker/recovery.test.ts worker/outbox.test.ts` for the local D1 contract tests, or `pnpm check` for the full suite and simulated queue replay.

Follow the [Phase 2 local demo](phase-2-demo.md) to replay the release checks and inspect the expected outcomes for a successful run, a duplicate trigger, and recovery after interrupted delivery.

Run `pnpm test:load` after building to measure a bounded signed-webhook workload. It uses both built Workers and fresh isolated D1 and queues. [Phase 3 release acceptance and benchmark results](phase-3-demo.md)

### Storage safeguards

Apply `0006_storage_control.sql` before starting Workers that enforce the pause. Both Workers use one control row in D1. The Execution Worker reads D1's reported database size on its minute tick. At **350,000,000 bytes (350 MB)** it sets the pause, which stays in effect until an operator reopens intake. [D1 query metadata](https://developers.cloudflare.com/d1/worker-api/return-object/)

The guarded D1 writes stop manual, webhook, and scheduled admission, draft creation and saves, and new publications. HTTP clients receive `503`. A due schedule stays due and catches up after reopening. Existing delivery receipts and publication replays still work. Queue dispatch, recovery, approvals, eligible retries, and expiration continue for accepted runs.

The hourly cron at minute 17 UTC deletes up to 10 terminal runs and their receipts, invoices, attempts, approvals, queue outbox entries, and timeline rows after 30 days. The same D1 batch prunes up to 30 noncurrent, unpinned versions after 30 days and 100 audit rows after 90 days. Current versions and versions referenced by any retained run are preserved. Failed cleanup rolls back and the next scheduled sweep retries. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

From the repository root, inspect the current flag or practice a manual pause against local D1.

```sh
pnpm --filter @flowops/app exec wrangler d1 execute DB --local --command "SELECT intake_paused FROM storage_control WHERE id = 1"
pnpm --filter @flowops/app exec wrangler d1 execute DB --local --command "UPDATE storage_control SET intake_paused = 1 WHERE id = 1"
```

For the hosted demo, build with the `hosted` environment and use `--remote --config dist/flowops_app/wrangler.json` for those two commands. Inspect the hosted size using `pnpm --filter @flowops/app exec wrangler d1 info flowops` or the Cloudflare dashboard. Review usage before opening the demo and daily while it is public. Once the reported size is below the threshold and usage has been reviewed, reopen intake with `UPDATE storage_control SET intake_paused = 0 WHERE id = 1` against that same database. [D1 commands](https://developers.cloudflare.com/d1/wrangler-commands/) · [D1 storage metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/)

Run `pnpm --filter @flowops/app exec vitest run worker/storage-admission.test.ts worker/storage-maintenance.test.ts` to check the pause, retention, and rollback with local D1. The browser suite also invokes the built Execution Worker's scheduled handlers.

## Cloudflare setup

Use the **Workers Free** plan. The default Wrangler environment uses local resources and deterministic invoice extraction. The `hosted` environment targets the deployed D1 database and queues, and enables Workers AI. Both Workers use the same D1 ID. The App Worker has a `workers.dev` route and the Execution Worker has private queue and cron handlers. [Cloudflare Vite environments](https://developers.cloudflare.com/workers/vite-plugin/reference/cloudflare-environments/)

The hosted FlowOps account already has the `flowops` D1 database and both queues. For a fresh Cloudflare account, authenticate Wrangler and provision the following resources, then update the `hosted` database ID in both Wrangler configurations and set the App Worker's hosted origin.

```sh
pnpm exec wrangler login
pnpm exec wrangler d1 create flowops
pnpm exec wrangler queues create flowops-steps
pnpm exec wrangler queues create flowops-steps-dead-letter
```

From the repository root, run the local checks first. Build again with the hosted environment selected, since a regular local build writes local deployments to the same output directory.

```sh
pnpm check
CLOUDFLARE_ENV=hosted pnpm build
pnpm deploy:dry-run
```

Apply pending migrations using the generated App Worker configuration, then deploy the Execution Worker and App Worker from that build.

```sh
pnpm --filter @flowops/app exec wrangler d1 migrations apply DB --remote --config dist/flowops_app/wrangler.json
pnpm --filter @flowops/app exec wrangler deploy --config dist/flowops_execution/wrangler.json
pnpm --filter @flowops/app exec wrangler deploy --config dist/flowops_app/wrangler.json
```

For the first App Worker deployment, use `--secrets-file` with a protected JSON file containing `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `BETTER_AUTH_SECRET`, and `FLOWOPS_WEBHOOK_ENCRYPTION_KEY`. Generate hosted session and webhook encryption secrets independently. The generated local `.dev.vars` copy is for preview use. Keep credential files out of source control and static assets. Register the App Worker's hosted `/api/auth/callback/github` URL with GitHub. [Deploy commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/) · [GitHub OAuth app setup](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

Check the App Worker's `/api/health` endpoint and observe a scheduled readiness log on the Execution Worker. Sign in with GitHub, then run the signed two-step sample and one synthetic invoice through approval. Reuse the invoice delivery ID to verify that a duplicate returns the same run. Keep load tests local. [Hosted App Worker health](https://flowops-app.syeddaanishismail.workers.dev/api/health) · [Phase 3 acceptance checks](phase-3-demo.md)

GitHub Actions validates changes using local resources and deployment dry runs. The Cloudflare setup above is a separate, authenticated release step.
