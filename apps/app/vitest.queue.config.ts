import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const applicationMigrations = await readD1Migrations(
  fileURLToPath(new URL("../../database/migrations", import.meta.url)),
);
const d1Databases = { DB: "flowops-queue-integration" };

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        d1Databases,
        queueProducers: {
          STEP_QUEUE: "flowops-steps",
          DEAD_LETTER_QUEUE: "flowops-steps-dead-letter",
        },
        workers: [
          {
            name: "flowops-execution",
            scriptPath: fileURLToPath(
              new URL("./dist/flowops_execution/index.js", import.meta.url),
            ),
            modules: true,
            compatibilityDate: "2026-12-04",
            d1Databases,
            queueProducers: { STEP_QUEUE: "flowops-steps" },
            queueConsumers: {
              "flowops-steps": {
                maxBatchSize: 1,
                maxBatchTimeout: 0,
                deadLetterQueue: "flowops-steps-dead-letter",
              },
              "flowops-steps-dead-letter": {
                maxBatchSize: 1,
                maxBatchTimeout: 0,
              },
            },
          },
        ],
      },
    }),
  ],
  test: {
    include: ["worker/testing/queue-flow.integration.ts"],
    provide: { applicationMigrations },
  },
});
