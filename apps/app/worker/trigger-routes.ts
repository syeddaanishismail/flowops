import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import {
  error,
  jsonBody,
  jsonResponse,
  readResponses,
  type WorkspaceRoutes,
  writeResponses,
} from "./workspace-context";

export const triggerRoutes = new OpenAPIHono<WorkspaceRoutes>({
  defaultHook: (result, context) => {
    if (!result.success)
      return context.json({ error: "Invalid trigger configuration" }, 400);
  },
});
triggerRoutes.onError((failure, context) => {
  if (failure instanceof HTTPException && failure.status === 400)
    return context.json({ error: "Invalid trigger configuration" }, 400);
  console.error("FlowOps trigger settings request failed");
  return context.json({ error: "Trigger settings are unavailable" }, 503);
});

const path = "/{workspaceId}/workflows/{workflowId}/triggers";
const params = z.object({ workspaceId: z.uuid(), workflowId: z.uuid() });
const revision = z
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER - 1);
const expected = z.strictObject({ expectedRevision: revision });
const webhook = z.object({
  id: z.uuid(),
  revision,
  revokedAt: z.int().nullable(),
});
const schedule = z.object({
  id: z.uuid(),
  revision,
  expression: z.string(),
  enabled: z.boolean(),
  nextDueAt: z.int().nullable(),
  input: z.unknown(),
});
const settings = z.object({
  webhook: webhook.nullable(),
  schedule: schedule.nullable(),
});
const writeSettingsResponses = {
  ...writeResponses,
  409: jsonResponse("Trigger revision has changed", error),
};
const updateConflict = {
  error: "Trigger settings changed. Reload the settings and try again.",
};
const notFound = { error: "Published workflow not found" };

triggerRoutes.openapi(
  createRoute({
    method: "get",
    path,
    summary: "Read workflow trigger settings as a workspace owner",
    request: { params },
    responses: {
      ...readResponses,
      200: jsonResponse("Trigger settings", settings),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const result = await access.triggers.get(
      { workspaceId, userId },
      workflowId,
    );
    return result ? context.json(result, 200) : context.json(notFound, 404);
  },
);

triggerRoutes.openapi(
  createRoute({
    method: "put",
    path: `${path}/webhook`,
    summary: "Issue or rotate a webhook secret",
    request: { params, body: jsonBody(expected) },
    responses: {
      ...writeSettingsResponses,
      200: jsonResponse(
        "Webhook settings with the one-time secret",
        webhook.extend({ secret: z.string() }),
      ),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { expectedRevision } = context.req.valid("json");
    const { access, userId } = context.var;
    const result = await access.triggers.issueWebhook(
      { workspaceId, userId },
      workflowId,
      expectedRevision,
    );
    switch (result.kind) {
      case "issued":
        return context.json({ ...result.webhook, secret: result.secret }, 200);
      case "unavailable":
        return context.json(
          { error: "Webhook encryption is unavailable" },
          503,
        );
      case "stale":
        return context.json(updateConflict, 409);
      case "not_found":
        return context.json(notFound, 404);
    }
  },
);

triggerRoutes.openapi(
  createRoute({
    method: "post",
    path: `${path}/webhook/revoke`,
    summary: "Revoke the workflow webhook secret",
    request: { params, body: jsonBody(expected) },
    responses: {
      ...writeSettingsResponses,
      200: jsonResponse("Trigger settings", settings),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { expectedRevision } = context.req.valid("json");
    const { access, userId } = context.var;
    const result = await access.triggers.revokeWebhook(
      { workspaceId, userId },
      workflowId,
      expectedRevision,
    );
    switch (result.kind) {
      case "saved":
        return context.json(result.settings, 200);
      case "stale":
        return context.json(updateConflict, 409);
      case "not_found":
        return context.json(notFound, 404);
    }
  },
);

triggerRoutes.openapi(
  createRoute({
    method: "put",
    path: `${path}/schedule`,
    summary: "Save the workflow's UTC schedule",
    request: {
      params,
      body: jsonBody(
        expected.extend({
          expression: z.string().max(128),
          enabled: z.boolean(),
          input: z.unknown(),
        }),
      ),
    },
    responses: {
      ...writeSettingsResponses,
      200: jsonResponse("Trigger settings", settings),
      422: jsonResponse("Invalid schedule or input", error),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const result = await access.triggers.saveSchedule(
      { workspaceId, userId },
      workflowId,
      context.req.valid("json"),
    );
    switch (result.kind) {
      case "saved":
        return context.json(result.settings, 200);
      case "invalid_expression":
        return context.json(
          { error: "Enter a valid five-field UTC cron expression" },
          422,
        );
      case "invalid_input":
        return context.json(
          { error: "Run input must be JSON and at most 32 KiB" },
          422,
        );
      case "stale":
        return context.json(updateConflict, 409);
      case "not_found":
        return context.json(notFound, 404);
    }
  },
);
