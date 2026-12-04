import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  error,
  jsonBody,
  jsonResponse,
  readResponses,
  type WorkspaceRoutes,
  writeResponses,
} from "./workspace-context";

export const runRoutes = new OpenAPIHono<WorkspaceRoutes>({
  defaultHook: (result, context) => {
    if (!result.success) return context.json({ error: "Invalid request" }, 400);
  },
});

const runPath = "/{workspaceId}/runs/{runId}";
const params = z.object({ workspaceId: z.uuid(), runId: z.uuid() });
const admission = z.object({
  id: z.uuid(),
  workflowVersionId: z.uuid(),
  acceptedAt: z.int(),
  expiresAt: z.int(),
});
const status = z.enum([
  "queued",
  "running",
  "waiting_for_approval",
  "succeeded",
  "failed",
  "rejected",
]);
const details = admission.extend({
  workflowId: z.uuid(),
  status,
  firstStartedAt: z.int().nullable(),
  finishedAt: z.int().nullable(),
  steps: z.array(
    z.object({
      id: z.uuid(),
      nodeId: z.string(),
      nodeType: z.string(),
      status,
      output: z.unknown(),
      failureCode: z.string().nullable(),
      finishedAt: z.int().nullable(),
    }),
  ),
});
const events = z.object({
  events: z.array(
    z.object({
      seq: z.int().positive(),
      kind: z.string(),
      stepRunId: z.uuid().nullable(),
      detail: z.unknown(),
      occurredAt: z.int(),
    }),
  ),
  nextCursor: z.int().nonnegative(),
  hasMore: z.boolean(),
});
const queryInteger = z.string().regex(/^\d+$/).transform(Number);

runRoutes.openapi(
  createRoute({
    method: "post",
    path: "/{workspaceId}/workflows/{workflowId}/runs",
    summary: "Accept an idempotent manual run of the published workflow",
    request: {
      params: z.object({ workspaceId: z.uuid(), workflowId: z.uuid() }),
      headers: z.object({
        "idempotency-key": z.string().min(1).max(128),
      }),
      body: jsonBody(z.strictObject({ input: z.unknown() })),
    },
    responses: {
      ...writeResponses,
      202: jsonResponse("Run accepted or existing receipt returned", admission),
      409: jsonResponse("Workflow or idempotency conflict", error),
      422: jsonResponse("Run input rejected", error),
      429: jsonResponse("Run quota reached", error),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const { input } = context.req.valid("json");
    const idempotencyKey = context.req.valid("header")["idempotency-key"];
    const result = await access.runs.startRun(
      { workspaceId, userId },
      { workflowId, idempotencyKey, input },
    );
    switch (result.kind) {
      case "accepted":
        access.onRunAccepted();
        return context.json(result.run, 202);
      case "replayed":
        return context.json(result.run, 202);
      case "not_found":
        return context.json({ error: "Workflow not found" }, 404);
      case "not_published":
        return context.json(
          { error: "Publish the workflow before running it" },
          409,
        );
      case "workflow_archived":
        return context.json({ error: "Workflow is archived" }, 409);
      case "version_conflict":
        return context.json(
          { error: "Published version changed. Try again." },
          409,
        );
      case "idempotency_conflict":
        return context.json(
          { error: "Idempotency key already used with different input" },
          409,
        );
      case "quota_exceeded":
        return context.json({ error: "Run quota reached" }, 429);
      case "invalid_idempotency_key":
        return context.json({ error: "Invalid idempotency key" }, 400);
      case "invalid_input":
        return context.json(
          { error: "Run input must be JSON and at most 32 KiB" },
          422,
        );
    }
  },
);

runRoutes.openapi(
  createRoute({
    method: "get",
    path: runPath,
    summary: "Read persisted run details and step results",
    request: { params },
    responses: { ...readResponses, 200: jsonResponse("Run details", details) },
  }),
  async (context) => {
    const { workspaceId, runId } = context.req.valid("param");
    const { access, userId } = context.var;
    const run = await access.runQueries.getRun({ workspaceId, userId }, runId);
    return run
      ? context.json(run, 200)
      : context.json({ error: "Run not found" }, 404);
  },
);

runRoutes.openapi(
  createRoute({
    method: "get",
    path: `${runPath}/events`,
    summary: "Read run events in sequence after a cursor",
    request: {
      params,
      query: z.object({
        after: queryInteger.pipe(z.int().nonnegative()).optional(),
        limit: queryInteger.pipe(z.int().min(1).max(100)).optional(),
      }),
    },
    responses: {
      ...readResponses,
      200: jsonResponse("Ordered event page", events),
    },
  }),
  async (context) => {
    const { workspaceId, runId } = context.req.valid("param");
    const { access, userId } = context.var;
    const page = await access.runQueries.listEvents(
      { workspaceId, userId },
      { runId, ...context.req.valid("query") },
    );
    return page
      ? context.json(page, 200)
      : context.json({ error: "Run not found" }, 404);
  },
);
