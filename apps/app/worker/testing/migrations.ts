import { applyD1Migrations } from "cloudflare:test";
import { inject } from "vitest";

type D1Migrations = Parameters<typeof applyD1Migrations>[1];

declare module "vitest" {
  interface ProvidedContext {
    applicationMigrations: D1Migrations;
    fixtureMigrations: D1Migrations;
  }
}

export async function applyApplicationMigrations(database: D1Database) {
  await applyD1Migrations(database, inject("applicationMigrations"));
}
