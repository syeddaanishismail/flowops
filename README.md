# FlowOps

FlowOps is a workflow automation platform for building and publishing workflows and tracking their execution. Phase 2 provides draft publishing, manual run admission, queue execution, and recovery through a local test harness. The React app supports GitHub sign-in and workspace onboarding.

## Quick start

Use the Node.js version in `.nvmrc` and the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate:local
pnpm dev
```

Open `http://localhost:5173`. The Vite dev server runs both Workers with a shared local D1 database. The app links to `/api/health` for database readiness and `/api/openapi.json` for the API contract.

Configure GitHub OAuth to sign in and create your first workspace. [GitHub sign-in setup](docs/development.md#github-sign-in-and-workspace-access)

## Checks

```sh
pnpm check
pnpm deploy:dry-run
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm check` runs lint and type checks, exercises D1 contracts from an empty migrated database, builds both Workers, and runs the queue tests against the built Execution Worker. The dry runs validate the deployment bundles. The browser smoke test uses the same build.

## Project docs

- [Architecture and finalized stack](docs/flowops-architecture.md) describes the product design, technology choices, and free-tier constraints.
- [Development and deployment](docs/development.md) covers local bindings, checks, and the Cloudflare setup for a hosted demo.
- [Phase 2 local demo](docs/phase-2-demo.md) reproduces a successful run, a duplicate trigger, and recovery after an interrupted delivery.
