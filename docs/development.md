# Development and deployment

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/app` | React and Tailwind shell, Hono API, and the App Worker's Wrangler configuration. |
| `apps/execution` | Private Worker with scheduled readiness and queue entry points, plus its Wrangler configuration. |
| `packages/core` | Application interfaces, including `StorageHealth`. |
| `packages/persistence-d1` | Drizzle D1 adapter, schema entry point, and Drizzle Kit configuration. |
| `database/migrations` | Shared D1 SQL migration history and Drizzle metadata. |
| `database/test-fixtures` | SQL fixtures for local Workers tests. |
| `tests/e2e` | Production-build browser smoke test. |
| `.github/workflows/ci.yml` | Frozen install, lint, type checks, integration tests, builds, deployment dry runs, browser smoke test, and dependency audit. |

The [architecture report](flowops-architecture.md) describes the eventual workflow features. Both Workers wire the Drizzle D1 adapter into the shared `StorageHealth` interface at their entry points. The first application migration creates the user identity reference, workspaces, memberships, workflow drafts, immutable versions, and audit events. A queue delivery to the foundation handler is retried and can reach the dead-letter queue. Send workflow jobs when the execution handlers are in place.

## Local configuration

Run `pnpm dev` from the repository root. The Cloudflare Vite plugin starts the App Worker and its auxiliary Execution Worker with local bindings. Both use the same placeholder D1 ID so they see the same local database. The App Worker exposes `/api/health` and `/api/openapi.json`; scheduled readiness checks in the Execution Worker log whether its D1 query completes.

Local databases and queues use the simulator. Define application tables under `packages/persistence-d1/src/schema`, then generate and review the migration SQL before applying it to the App Worker's local D1 binding.

```sh
pnpm db:generate
pnpm db:migrate:local
```

Commit the generated SQL files and Drizzle metadata together. The Workers integration suite applies the same migration files to isolated D1 storage. The Phase 2A migration probe uses a separate test fixture directory and never enters the shared migration history.

### Workflow publishing contract

The publishing suite seeds workspace actors in isolated D1 and calls the workflow application interface. Run it with `pnpm --filter @flowops/app exec vitest run worker/workflow-publishing.test.ts`. Drafts can be incomplete. Publishing accepts the initial linear graph of `constant` and `passthrough` nodes after validating its structure and configuration. Authenticated HTTP routes and GitHub sign-in come with the app integration. When adding Better Auth, reconcile its generated `user` schema with the initial identity migration and preserve the user IDs referenced by memberships.

Wrangler generates each Worker's binding declarations from its configuration during `pnpm typecheck`. Change the Wrangler configuration when a binding changes. Use ignored `.dev.vars` files for local secrets and Wrangler secrets for deployed Workers when those integrations are added. [Workers local development](https://developers.cloudflare.com/workers/local-development/multi-workers/) · [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

### Manual run admission contract

The second migration adds runs, trigger receipts, logical steps, run events, and the outbox. Run `pnpm --filter @flowops/app exec vitest run worker/run-admission.test.ts` to exercise `startRun` using a published workflow and local workspace members.

An owner or editor supplies a caller-generated idempotency key of at most 128 UTF-8 bytes and a JSON input of at most 32 KiB. Reusing the key for the same actor, workflow, and canonical JSON input returns the original run, including its pinned version. Reusing it with different input returns a conflict. A new run receives a 24-hour deadline and a generation-1 outbox row. The D1 batch checks quotas and commits the run, receipt, first step, event, and outbox row together. [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

Phase 2D will dispatch the outbox, execute the step, and expose the run timeline to the local harness.

## Cloudflare setup

Use a Cloudflare account on **Workers Free**. The repository starts with local resource identifiers. Before a hosted deployment, authenticate Wrangler and create one D1 database and the two queues in the same account.

```sh
pnpm exec wrangler login
pnpm exec wrangler d1 create flowops
pnpm exec wrangler queues create flowops-steps
pnpm exec wrangler queues create flowops-steps-dead-letter
```

Set `database_id` to the created database's ID in both Wrangler configurations. Keep the App Worker's `workers.dev` route enabled and the Execution Worker's public and preview URLs disabled. From the repository root, build and validate the deployment bundles.

```sh
pnpm check
pnpm deploy:dry-run
```

When the project has migrations, apply them with `pnpm --filter @flowops/app exec wrangler d1 migrations apply DB --remote` before deploying code that depends on the schema. Deploy the Execution Worker and then the App Worker from the same build.

```sh
pnpm --filter @flowops/app exec wrangler deploy --config dist/flowops_execution/wrangler.json
pnpm --filter @flowops/app exec wrangler deploy
```

The Vite build emits a Wrangler configuration for each Worker. Deploying the App Worker through Wrangler picks up the Vite-generated configuration and uploads the compiled static assets. After deploying, open the public URL and check the App Worker's `/api/health` endpoint and the Execution Worker's next scheduled log. [Cloudflare Vite build and deployment](https://developers.cloudflare.com/workers/vite-plugin/reference/api/) · [D1 command reference](https://developers.cloudflare.com/workers/wrangler/commands/d1/)

GitHub Actions validates changes using local resources and deployment dry runs. The Cloudflare setup above is a separate, authenticated release step.
