const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { createTestHarness } = require("wrangler");
const {
  workspaceFixture,
} = require("../../apps/app/worker/testing/workspace.ts");

function createLocalWorkers() {
  const dist = resolve(__dirname, "../../apps/app/dist");
  const appConfig = resolve(dist, "flowops_app/wrangler.json");
  const executionRoot = resolve(dist, "flowops_execution");
  const execution = JSON.parse(
    readFileSync(resolve(executionRoot, "wrangler.json"), "utf8"),
  );
  // Exercise the built Execution Worker offline without starting the AI proxy.
  const localExecution = {
    config: {
      ...execution,
      main: resolve(executionRoot, "index.js"),
      ai: undefined,
      vars: { ...execution.vars, FLOWOPS_INVOICE_AI: "sample" },
    },
  };
  const secret = randomBytes(32).toString("hex");
  const server = createTestHarness({
    workers: [{ configPath: appConfig }, localExecution],
  });

  return {
    server,
    async start() {
      const { url } = await server.listen();
      await server.update({
        workers: [
          {
            configPath: appConfig,
            vars: {
              BETTER_AUTH_URL: url.origin,
              GITHUB_CLIENT_ID: "local-fixture",
            },
            secrets: {
              BETTER_AUTH_SECRET: secret,
              GITHUB_CLIENT_SECRET: "local-fixture",
              FLOWOPS_WEBHOOK_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
            },
          },
          localExecution,
        ],
      });
      await server.getWorker().applyD1Migrations("DB");
      return url.origin;
    },
    async signedInWorkspace() {
      const { DB } = await server.getWorker().getEnv();
      const actor = await workspaceFixture(DB);
      const token = randomUUID();
      const now = Date.now();
      await DB.prepare(
        "INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind(
          randomUUID(),
          token,
          actor.userId,
          now + 60 * 60 * 1_000,
          now,
          now,
        )
        .run();
      const signature = createHmac("sha256", secret)
        .update(token)
        .digest("base64");
      return { ...actor, cookie: encodeURIComponent(`${token}.${signature}`) };
    },
  };
}

module.exports = { createLocalWorkers };
