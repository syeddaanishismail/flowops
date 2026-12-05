import type { StorageHealth } from "@flowops/core/storage-health";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type WebhookAccess, webhookRoutes } from "./webhook-routes";
import type { WorkspaceAccess } from "./workspace-context";
import { workspaceRoutes } from "./workspace-routes";

type AppRoutes = {
  Bindings: {
    storageHealth: StorageHealth;
    workspaceAccess?: WorkspaceAccess;
    webhookAccess?: WebhookAccess;
  };
};
export const app = new OpenAPIHono<AppRoutes>();

const health = createRoute({
  method: "get",
  path: "/api/health",
  summary: "Check database readiness",
  responses: {
    200: {
      description: "Database is reachable",
      content: {
        "application/json": { schema: z.object({ status: z.literal("ok") }) },
      },
    },
    503: {
      description: "Database is unavailable",
      content: {
        "application/json": {
          schema: z.object({ status: z.literal("unavailable") }),
        },
      },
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

function handleAuth(context: Context<AppRoutes>) {
  const access = context.env.workspaceAccess;
  if (access) return access.identity.handle(context.req.raw);
  context.header("Cache-Control", "no-store");
  return context.json({ error: "GitHub sign-in is unavailable" }, 503);
}

app.get("/api/auth/get-session", handleAuth);
app.get("/api/auth/callback/github", handleAuth);
app.post("/api/auth/sign-in/social", handleAuth);
app.post("/api/auth/sign-out", handleAuth);
app.route("/api/workspaces", workspaceRoutes);
app.route("/hooks", webhookRoutes);

app.doc("/api/openapi.json", {
  openapi: "3.0.3",
  info: { title: "FlowOps API", version: "0.1.0" },
});

app.notFound((context) => context.json({ error: "Not found" }, 404));
