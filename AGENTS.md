# Working on FlowOps

- **Architecture** — Read [the architecture report](docs/flowops-architecture.md) before changing Worker responsibilities, the published graph, tenant data, scheduling, or run recovery.
- **Infrastructure** — Read [the development guide](docs/development.md) before changing bindings, migrations, runtime versions, or deploy configuration. Keep hosted resources within Cloudflare Workers Free.
- **Verification** — Run `pnpm check` for source changes. Run `pnpm deploy:dry-run` after building when Worker configuration changes. Run `pnpm test:e2e` after building when app or API routing changes.
