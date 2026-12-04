import type { StorageHealth } from "@flowops/core/storage-health";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

export const app = new OpenAPIHono<{ Bindings: { storageHealth: StorageHealth } }>();

const health = createRoute({
  method: "get",
  path: "/api/health",
  summary: "Check database readiness",
  responses: {
    200: {
      description: "Database is reachable",
      content: { "application/json": { schema: z.object({ status: z.literal("ok") }) } },
    },
    503: {
      description: "Database is unavailable",
      content: { "application/json": { schema: z.object({ status: z.literal("unavailable") }) } },
    },
  },
});

app.openapi(health, async (context) => {
  context.header("Cache-Control", "no-store");

  try {
    await context.env.storageHealth.check();
    return context.json({ status: "ok" }, 200);
  } catch (error) {
    console.error("Database readiness check failed", error);
    return context.json({ status: "unavailable" }, 503);
  }
});

app.doc("/api/openapi.json", {
  openapi: "3.0.3",
  info: { title: "FlowOps API", version: "0.1.0" },
});

app.notFound((context) => context.json({ error: "Not found" }, 404));
