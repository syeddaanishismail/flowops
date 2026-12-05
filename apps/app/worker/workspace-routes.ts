import { workspaceNameLimit, workspaceRoles } from "@flowops/core/workspaces";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { runRoutes } from "./run-routes";
import { triggerRoutes } from "./trigger-routes";
import { workflowRoutes } from "./workflow-routes";
import {
  authResponses,
  error,
  type WorkspaceRoutes,
  writeResponses,
} from "./workspace-context";

const workspace = z.object({
  id: z.uuid(),
  name: z.string(),
  role: z.enum(workspaceRoles),
});
export const workspaceRoutes = new OpenAPIHono<WorkspaceRoutes>();
const limitWriteBody = bodyLimit({
  maxSize: 256 * 1024,
  onError: (context) =>
    context.json({ error: "Request body is too large" }, 413),
});

workspaceRoutes.use("*", async (context, next) => {
  context.header("Cache-Control", "no-store");
  const access = context.env.workspaceAccess;
  if (!access) return context.json({ error: "Sign-in is unavailable" }, 503);
  const userId = await access.identity.userId(context.req.raw.headers);
  if (!userId) return context.json({ error: "Sign-in required" }, 401);
  const writes = ["POST", "PUT"].includes(context.req.method);
  if (writes && context.req.header("Origin") !== access.identity.origin) {
    return context.json({ error: "Request origin is not allowed" }, 403);
  }
  context.set("userId", userId);
  context.set("access", access);
  return writes ? limitWriteBody(context, next) : await next();
});

workspaceRoutes.openapi(
  createRoute({
    method: "get",
    path: "/",
    summary: "List workspaces for the signed-in user",
    responses: {
      ...authResponses,
      200: {
        description: "Workspaces and current roles",
        content: {
          "application/json": {
            schema: z.object({ workspaces: z.array(workspace) }),
          },
        },
      },
    },
  }),
  async (context) => {
    const workspaces = await context.var.access.service.list(
      context.var.userId,
    );
    return context.json({ workspaces }, 200);
  },
);

workspaceRoutes.openapi(
  createRoute({
    method: "get",
    path: "/{workspaceId}",
    summary: "Read a workspace membership",
    request: { params: z.object({ workspaceId: z.uuid() }) },
    responses: {
      ...authResponses,
      200: {
        description: "Workspace and current role",
        content: { "application/json": { schema: workspace } },
      },
      400: { description: "Invalid workspace ID" },
      404: {
        description: "Workspace is unavailable to this user",
        content: { "application/json": { schema: error } },
      },
    },
  }),
  async (context) => {
    const { workspaceId } = context.req.valid("param");
    const record = await context.var.access.service.get(
      context.var.userId,
      workspaceId,
    );
    if (!record) return context.json({ error: "Workspace not found" }, 404);
    return context.json(record, 200);
  },
);

workspaceRoutes.openapi(
  createRoute({
    method: "post",
    path: "/",
    summary: "Create the signed-in user's first workspace",
    request: {
      body: {
        required: true,
        content: {
          "application/json": {
            schema: z.strictObject({
              name: z.string().trim().min(1).max(workspaceNameLimit),
            }),
          },
        },
      },
    },
    responses: {
      ...authResponses,
      403: writeResponses[403],
      413: writeResponses[413],
      200: {
        description: "Existing workspace",
        content: { "application/json": { schema: workspace } },
      },
      201: {
        description: "Workspace created with the user as owner",
        content: { "application/json": { schema: workspace } },
      },
      400: { description: "Invalid workspace name" },
    },
  }),
  async (context) => {
    const { name } = context.req.valid("json");
    const result = await context.var.access.service.createFirst(
      context.var.userId,
      name,
    );
    switch (result.kind) {
      case "created":
        return context.json(result.workspace, 201);
      case "existing":
        return context.json(result.workspace, 200);
      case "identity_missing":
        return context.json({ error: "Sign-in required" }, 401);
      case "invalid_name":
        return context.json({ error: "Invalid workspace name" }, 400);
    }
  },
);

workspaceRoutes.route("/", workflowRoutes);
workspaceRoutes.route("/", runRoutes);
workspaceRoutes.route("/", triggerRoutes);
