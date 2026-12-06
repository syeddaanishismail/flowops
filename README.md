# FlowOps

FlowOps is a workflow automation platform with a visual editor, manual runs, signed webhooks, and UTC schedules. The invoice demo extracts and validates invoice fields, saves the invoice, and pauses for approval when review is required.

## Live demo

[Open FlowOps](https://flowops-app.syeddaanishismail.workers.dev) · [Watch the captioned walkthrough](docs/media/flowops-walkthrough.mp4) · [Browse the OpenAPI contract](https://flowops-app.syeddaanishismail.workers.dev/api/openapi.json)

1. Sign in with GitHub and create a workspace.
2. Choose **Save invoice sample**, then **Publish workflow**.
3. Choose **Run workflow** with the prefilled synthetic invoice. Open the run in **Run history** and choose **Approve invoice** to resume it.

The recorded walkthrough uses the local sample extractor and shows the signed webhook path, including duplicate delivery and approval. The hosted demo uses live Workers AI. [Hosted verification](docs/phase-3-demo.md#hosted-checks)

The local k6 benchmark completed **10 of 10 runs** with two concurrent virtual users, **0% errors**, **0.94 runs/s**, and **1.01 s p95** from acceptance to first step. It used two local workspaces and simulated D1 and Queues. [Benchmark conditions and reproduction](docs/phase-3-demo.md#local-benchmark)

## Quick start

Use the Node.js version in `.nvmrc` and the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate:local
pnpm dev
```

Open `http://localhost:5173`. The Vite dev server runs both Workers with a shared local D1 database. The app links to `/api/health` for database readiness and `/api/openapi.json` for the API contract.

Configure GitHub OAuth to sign in and create your first workspace. Build a workflow or try a sample. [GitHub sign-in setup](docs/development.md#github-sign-in-and-workspace-access) · [Workflow editor and run history](docs/development.md#workflow-editor-and-run-history) · [Invoice demo and approvals](docs/development.md#invoice-demo-and-approvals)

## Checks

```sh
pnpm check
pnpm deploy:dry-run
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm check` runs lint and type checks, exercises D1 contracts from an empty migrated database, builds both Workers, and runs the queue tests against the built Execution Worker. The dry runs validate the deployment bundles. The Playwright suite builds a graph, reopens it, runs it, and exercises manual recovery against both built Workers using isolated D1 and queues.

## Project docs

- [Architecture and finalized stack](docs/flowops-architecture.md) describes the product design, technology choices, and free-tier constraints.
- [Development and deployment](docs/development.md) covers local bindings, checks, and the Cloudflare setup for a hosted demo.
- [Phase 2 local demo](docs/phase-2-demo.md) reproduces a successful run, a duplicate trigger, and recovery after an interrupted delivery.
- [Phase 3 release acceptance](docs/phase-3-demo.md) covers the invoice demo, reliability checks, and bounded local load results.
