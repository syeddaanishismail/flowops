# Development and deployment

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/app` | React and Tailwind shell, Hono API, and the App Worker's Wrangler configuration. |
| `apps/execution` | Private Worker with scheduled readiness and queue entry points, plus its Wrangler configuration. |
| `database/migrations` | Shared location for SQL migrations as the D1 schema is introduced. |
| `tests/e2e` | Production-build browser smoke test. |
| `.github/workflows/ci.yml` | Frozen install, lint, type checks, integration tests, builds, deployment dry runs, browser smoke test, and dependency audit. |

The [architecture report](flowops-architecture.md) describes the eventual workflow features. Phase 1 verifies the app shell, the API contract, and the D1 and Worker configuration. Workflow tables and Drizzle migrations begin with the first domain schema. A queue delivery during Phase 1 is retried and can reach the dead-letter queue. Send workflow jobs only when the execution handlers are in place.

## Local configuration

Run `pnpm dev` from the repository root. The Cloudflare Vite plugin starts the App Worker and its auxiliary Execution Worker with local bindings. Both use the same placeholder D1 ID so they see the same local database. The App Worker exposes `/api/health` and `/api/openapi.json`; scheduled readiness checks in the Execution Worker log whether its D1 query completes.

Local databases and queues use the simulator. Once a SQL migration exists, apply it with the App Worker's D1 binding.

```sh
pnpm --filter @flowops/app exec wrangler d1 migrations apply DB --local
```

Wrangler generates each Worker's binding declarations from its configuration during `pnpm typecheck`. Change the Wrangler configuration when a binding changes. Use ignored `.dev.vars` files for local secrets and Wrangler secrets for deployed Workers when those integrations are added. [Workers local development](https://developers.cloudflare.com/workers/local-development/multi-workers/) · [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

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
