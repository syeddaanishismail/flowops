# FlowOps

FlowOps is a workflow automation platform for building and publishing visual workflows and tracking their execution. The repository currently contains the Phase 1 foundation for a public React app and API, a private execution Worker, and their shared Cloudflare infrastructure.

## Quick start

Use the Node.js version in `.nvmrc` and the pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:5173`. The Vite dev server runs both Workers with a shared local D1 database. The app links to `/api/health` for database readiness and `/api/openapi.json` for the API contract.

## Checks

```sh
pnpm check
pnpm deploy:dry-run
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm check` runs lint, generates Worker binding types, type-checks the workspace, runs the Workers integration tests, and builds both Workers. The dry run validates both deployment bundles. The browser smoke test uses the production build created by `pnpm check`.

## Project docs

- [Architecture and finalized stack](docs/flowops-architecture.md) describes the product design, technology choices, and free-tier constraints.
- [Development and deployment](docs/development.md) covers local bindings, checks, and the Cloudflare setup for a hosted demo.
