import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const applicationMigrations = await readD1Migrations(
  fileURLToPath(new URL("../../database/migrations", import.meta.url)),
);
const fixtureMigrations = await readD1Migrations(
  fileURLToPath(new URL("../../database/test-fixtures/phase-2a", import.meta.url)),
);

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: { provide: { applicationMigrations, fixtureMigrations } },
});
