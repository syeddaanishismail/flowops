# FlowOps architecture and technology stack

- **Status** — Finalized design for the first release
- **Budget** — $0 hosted portfolio demo within Cloudflare Free plan limits
- **Pricing and limits checked** — December 4, 2026

FlowOps is a multi-tenant workflow automation platform. Workspace members can build and publish workflows in a visual editor, trigger them manually or through webhooks and schedules, and follow execution in a dashboard. The demo takes sample invoice text through AI extraction, validation, storage, and human approval when needed.

The design uses one TypeScript repository, two Cloudflare Workers, one D1 database, and two queues. D1 stores the authoritative run state. A transactional outbox records intent to publish work alongside each run or step transition. Cloudflare Queues delivers work to the runner, and a cron sweep recovers work whose delivery or execution stalls. This keeps the public API responsive and lets the demo show how a run survives an interrupted worker.

Phase 3B adds authenticated draft save, publication, and manual runs to the browser. The App Worker attempts outbox dispatch after run admission. The Execution Worker runs the steps and recovers eligible outbox entries. The browser reads persisted step outputs and run events. [Manual workflow demo](development.md#manual-workflow-demo)

Phase 3C adds the React Flow editor, paginated workspace run history, and manual retry of eligible failed steps. Drafts store optional canvas positions in graph JSON. History uses the existing workspace and admission-time index. Retry reopens the original run through the audited recovery command. [Workflow editor and run history](development.md#workflow-editor-and-run-history)

Phase 3D adds one signed webhook and one UTC schedule per published workflow. The App Worker authenticates raw webhook requests and shares run admission with the Execution Worker's schedule sweep. The D1 adapter commits schedule advancement with the run and its outbox entry. [Signed webhooks and UTC schedules](development.md#signed-webhooks-and-utc-schedules)

Phase 3E adds the invoice workflow and in-app approvals. The Execution Worker extracts and validates fields, commits invoices with step results, and opens review requests for invoices that meet the workflow's review rule. Approval resumes the pinned run and queues its successor in the same D1 transaction. [Invoice demo and approvals](development.md#invoice-demo-and-approvals)

## Final technology stack

| Layer | Technology and role |
| --- | --- |
| Language and repository | TypeScript with pnpm workspaces. Share contracts and execution logic across the app and worker packages. |
| Frontend | React, Vite, and Tailwind CSS. Serve the compiled app using Workers Static Assets. |
| Workflow editor | React Flow (`@xyflow/react`) for the canvas and local React state for the editable draft. |
| Dashboard | TanStack Query for server state and cursor-based polling while a run is active. |
| API | Hono, Zod, and `@hono/zod-openapi` for HTTP routes, input validation, and OpenAPI documentation. [Hono OpenAPI](https://hono.dev/examples/zod-openapi) |
| Identity and authorization | Better Auth with GitHub OAuth, secure browser sessions, and workspace roles stored in D1. [Better Auth D1 support](https://better-auth.com/blog/1-5) · [GitHub provider](https://better-auth.com/docs/authentication/github) |
| Database | Cloudflare D1 (SQLite) with Drizzle ORM. Generate SQL migrations with Drizzle Kit and apply them with Wrangler. [Drizzle D1 integration](https://orm.drizzle.team/docs/sqlite/connect-cloudflare-d1) |
| Execution and scheduling | Cloudflare Queues for step delivery and dead-lettering. Cloudflare Cron Triggers for due schedules, outbox publication, and reconciliation. [Queues](https://developers.cloudflare.com/queues/) · [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) |
| AI and approvals | Workers AI with Llama 3.3 70B Fast (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), Zod-validated output, and in-app approval tasks. [Workers AI model](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/) · [Workers AI JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/) |
| Observability | Cloudflare Workers Logs for operational diagnostics and D1 queries for the product's run analytics. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) |
| Development and delivery | Wrangler for local development and deployment. Vitest for unit and integration tests, Playwright for browser flows, k6 for local load tests, and GitHub Actions for CI/CD. [Workers testing](https://developers.cloudflare.com/workers/testing/vitest-integration/) · [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage) |

## Deployment architecture

```mermaid
flowchart LR
    UI["React editor and dashboard"] --> APP["Public App Worker<br/>Static assets, Hono API, auth"]
    CLIENT["Webhook sender or API client"] --> APP
    APP --> DB[("D1<br/>Workflow versions, run state, outbox")]
    APP -. Attempt immediate dispatch .-> Q["Step queue"]
    CRON["UTC Cron Trigger"] --> EXEC["Private Execution Worker<br/>Scheduler, dispatcher, step runner"]
    EXEC --> DB
    EXEC -->|Publish jobs| Q
    Q -->|Deliver steps| EXEC
    Q -->|Delivery retries exhausted| DLQ["Dead-letter queue"]
    DLQ -->|Record delivery failure| EXEC
    EXEC --> AI["Workers AI"]
```

The **App Worker** exposes the app on `workers.dev`, serves the SPA and API from the same origin, and handles authentication, editing, publishing, run admission, and dashboard reads. The **Execution Worker** is triggered by queue and cron events. It runs without a public route and has preview URLs disabled. Both Workers use the same D1 schema. [Workers routes](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) · [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)

### Module ownership

| Module | Owns |
| --- | --- |
| Editor | Node configuration, canvas state, draft edits, and publish feedback. |
| Identity and workspaces | Session identity, workspace membership, roles, API keys, and webhook credentials. |
| Workflow definitions | Draft revisions, graph validation, and immutable publication. |
| Execution | `startRun`, `executeStep`, and `retryFailedStep`. These operations own version selection, state transitions, duplicate handling, and retry policy. |
| Node handlers | Typed inputs and outputs for extraction, validation, conditions, invoice writes, and review. |
| Run history and audit | Workspace-scoped queries for the execution timeline, administrative activity, and analytics. |

Keep queue, cron, and HTTP handlers thin. They translate incoming events into operations on the shared modules. The execution module can use local D1 and a fake AI handler in tests while exercising the same interface as the deployed Workers.

## Data model

Store each published graph as JSON with stable node IDs, edges, and configuration versions. Store execution state as relational rows so the runner can enforce uniqueness and query due work efficiently.

| Tables | Responsibilities and constraints |
| --- | --- |
| `workspaces`, `memberships` | Relate users to workspaces and assign owner, editor, or viewer roles. |
| `workflows`, `workflow_versions` | Track the draft, draft revision, published pointer, and immutable snapshots. |
| `schedules`, `webhook_endpoints`, `api_keys` | Store workspace-owned triggers and credentials. Index schedules by `next_due_at`. |
| `runs` | Store the published version, trigger key, status, and timestamps. Enforce a unique trigger key within each workflow and workspace. |
| `step_runs`, `step_attempts` | Store one logical step per run and node. Track dispatch generation, claim token, lease expiry, error code, and attempt timings. |
| `outbox` | Record intended queue publications with a unique step and generation, a due time, and a publication timestamp. |
| `run_events`, `audit_events` | Record execution transitions for the timeline and actor-attributed actions for the workspace audit log. |
| `invoices`, `approval_requests` | Store invoice data and review tasks. Use a unique originating step for each invoice write or approval task. |

Include `workspace_id` on tenant-owned rows and use composite foreign keys between tenant-owned records where supported by the schema. Index run history by workspace and time, events by run and sequence, and pending work by due time. Use D1 `batch()` for atomic transitions that affect multiple rows. [D1 atomic batches](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

## Workflow lifecycle

1. **Publish a workflow.** Validate a single entry point, a cycle-free graph, reachable nodes, known node types, and valid configuration. The first release follows one path per run with exclusive branches. Different runs can execute concurrently. Use the draft revision to reject stale edits. Publish the immutable version and update the workflow's published pointer together.
2. **Accept a trigger.** Manual runs, scoped API calls, verified webhooks, and scheduled occurrences use `startRun`. Resolve and pin the published version. Store the run, first step, and outbox entry in one D1 batch. Use an idempotency key namespaced to its trigger source, such as the endpoint and delivery ID or the schedule and occurrence time. If the same key arrives again, return the existing run ID. A webhook returns `202 Accepted` after the write commits.
3. **Publish pending work.** Attempt dispatch after committing a run or step. A shared cron sweep republishes eligible outbox rows and starts due schedules. Each message carries only a step ID and dispatch generation. A duplicate publication is safe because the consumer checks that generation in D1. Store schedule times in UTC and advance the next due time atomically when accepting an occurrence. Coalesce missed occurrences into one catch-up run per schedule.
4. **Execute and commit.** Claim the current step generation with a conditional write and an expiring lease. Load the pinned definition and inputs from D1. Commit the result, timeline event, and next outbox entry or final run status together. Guard every dependent write with the current claim token so an expired worker cannot advance the run. Acknowledge the queue job after the commit.
5. **Wait for review when required.** Create the review task and move the run to `waiting_for_approval` in the same batch, then release the queue job. Persist an authorized decision once. Approval enqueues the next step. Rejection ends the run. The open task lives in D1 and can outlast queue retention.

### Failure and recovery rules

| Failure | Expected behavior |
| --- | --- |
| Duplicate webhook | The trigger key resolves to the existing run. |
| Database commit succeeds and queue publication fails | The outbox entry stays eligible for the cron sweep. |
| Queue publication succeeds and recording it fails | The dispatcher can send the same generation again. The consumer claims it conditionally. |
| Worker stops before completing a step | Queue redelivery or the sweep recovers the work after the lease expires. A new claim prevents the old worker from committing. |
| Worker stops after the step commit and before acknowledgement | Redelivery finds the completed or superseded step and acknowledges it without running it again. |
| Known transient failure | Record the attempt and schedule a new generation with bounded backoff. Acknowledge the old message after persisting the retry. |
| Broker retries are exhausted or a queued step expires | The dead-letter handler records delivery failures for the current generation. The sweep also checks stalled unclaimed steps because messages may expire before reaching the consumer. Recover eligible work within a bounded budget and surface exhausted failures in the dashboard. |
| Permanent validation failure | Mark the step failed and expose an actionable reason. An authorized retry resumes from the failed step on the original workflow version. |

The execution contract is **one committed result per logical step**. Cloudflare Queues can redeliver messages. For an external write, use a stable provider idempotency key when supported. If a provider may have accepted a write whose outcome is unknown, surface the step for review before trying the write again. AI inference can consume quota more than once after an interruption, while only the committed result advances the run. [Queue delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) · [Queue retry behavior](https://developers.cloudflare.com/queues/configuration/batching-retries/) · [Dead-letter queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)

## API, credentials, and workspace isolation

Group workspace routes under `/api/workspaces/:workspaceId`. Document request and response schemas with OpenAPI.

| API area | Operations |
| --- | --- |
| Workspaces | List workspaces, manage memberships, and issue or revoke API keys. |
| Workflows | Create and edit drafts, publish, list versions, and start manual runs. |
| Triggers | Manage schedules and webhook endpoints. Receive signed events at `POST /hooks/:endpointId`. |
| Runs and approvals | List runs, load a run and its steps, fetch events after a cursor, retry failed steps, and submit approval decisions. |
| Analytics and audit | Read workspace summaries and paginated audit entries for a time range. |

- **Owners** manage access and credentials and inherit editor permissions. **Editors** build, publish, trigger, retry, and review workflows. **Viewers** read definitions and run history. Resolve membership server-side for every workspace operation.
- Store API keys as hashes and scope each key to a workspace and permitted operations. Show the plaintext key when it is created and allow it to be revoked.
- Verify webhook signatures over the timestamp, delivery ID, and raw body before accepting an event. Enforce a timestamp window and use the delivery ID to deduplicate valid retries. Store signing secrets encrypted with a key held in a Worker secret. [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- Put job identifiers in queue messages. The worker resolves the workspace through the saved run and scopes its database operations accordingly. Keep credentials and raw invoice contents out of operational logs.

## Dashboard and portfolio demo

The demo workflow is **webhook → extract fields → validate → save invoice → request approval when needed**. Use synthetic invoice text with bounded input sizes. Workers AI extracts fields such as invoice number, vendor, amount, and currency. Zod validates the response shape, and workflow rules determine whether the invoice needs review. The dashboard shows the approval task and execution history.

TanStack Query fetches new persisted events every few seconds while a run is active. Track run volume, success rate, time from acceptance to first step, execution duration, and retries by node type. Track approval wait separately. Correlate Worker logs with run and step IDs to diagnose a failure from the timeline.

## $0 deployment and verification

Use Cloudflare Workers Free for the hosted demo and the included `workers.dev` URL. Use GitHub Actions standard runners in the public repository. Apply forward-compatible D1 migrations before deploying Workers that depend on them, and keep the queue message format readable by both deployment versions during a rollout. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage)

| Resource | Free allowance or limit |
| --- | --- |
| Workers | 100,000 requests per day. HTTP requests and cron invocations have a 10 ms CPU allowance. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Queues | 10,000 operations per day and 24-hour message retention. Publishing, reading, and deleting a small message normally takes three operations. [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) |
| D1 | 500 MB per database, 5 million rows read per day, and 100,000 rows written per day on the Free plan. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| Workers AI | 10,000 neurons per day across eligible model usage. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |

Keep the demo within those limits with a bounded graph size, small input payloads, per-workspace and global admission limits, and small cron batches. Set retention for old terminal runs and preserve active runs and pending work. Quota exhaustion can delay or interrupt the demo. Show quota-related failures in the timeline when the database is available. Run load tests locally and use a small hosted smoke test to confirm the deployed bindings.

### Acceptance checks

1. A published two-step workflow runs from webhook to completion and appears in the browser.
2. Two deliveries with the same webhook ID produce one run and one invoice record.
3. Publishing a new graph during execution leaves the active run pinned to its original version.
4. A failure before publishing is picked up by the outbox sweep. A failure after the step commit is recovered without creating a duplicate invoice.
5. A transient error retries and an exhausted retry appears in the run timeline. A manual retry preserves completed steps.
6. Approval resumes an open run once. A viewer or a user from another workspace cannot approve, retry, or change it. A user from another workspace cannot read it.
7. A local k6 run records throughput, error rate, and p95 time from acceptance to execution start at a stated concurrency. Publish the observed results with the demo.

Phase 3F records local acceptance evidence, the measured webhook workload, and the remaining hosted release checks. [Phase 3 release acceptance](phase-3-demo.md)

Phase 4A adds bounded D1 retention and a shared storage pause. Both Workers enforce the pause at their write boundaries, while accepted runs retain dispatch, recovery, and approval access. [Storage safeguards](development.md#storage-safeguards)
