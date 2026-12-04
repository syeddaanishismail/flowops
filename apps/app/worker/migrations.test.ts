import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, inject, it } from "vitest";
import { applyApplicationMigrations } from "./testing/migrations";

it("applies migrations to isolated local D1 and records each fixture once", async () => {
  await applyApplicationMigrations(env.DB);
  const fixture = inject("fixtureMigrations");
  await applyD1Migrations(env.DB, fixture, "test_fixture_migrations");
  await applyD1Migrations(env.DB, fixture, "test_fixture_migrations");

  await env.DB.prepare("INSERT INTO phase_2a_migration_probe (id) VALUES (1)").run();
  await expect(
    env.DB.prepare("SELECT ready FROM phase_2a_migration_probe WHERE id = 1").first(),
  ).resolves.toEqual({ ready: 1 });
  await expect(env.DB.prepare("SELECT count(*) AS total FROM test_fixture_migrations").first())
    .resolves.toEqual({ total: 1 });
});
