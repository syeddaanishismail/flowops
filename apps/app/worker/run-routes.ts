import { invoiceSchema } from "@flowops/core/invoices";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  error,
  intakeWriteResponses,
  jsonBody,
  jsonResponse,
  readResponses,
  storagePaused,
  type WorkspaceRoutes,
  writeResponses,
} from "./workspace-context";

export const runRoutes = new OpenAPIHono<WorkspaceRoutes>({
  defaultHook: (result, context) => {
    if (!result.success) return context.json({ error: "Invalid request" }, 400);
  },
});

const historyPath = "/{workspaceId}/runs";
const runPath = `${historyPath}/{runId}` as const;
const params = z.object({ workspaceId: z.uuid(), runId: z.uuid() });
export const runAdmissionSchema = z.object({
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
const details = runAdmissionSchema.extend({
  workflowId: z.uuid(),
  status,
  firstStartedAt: z.int().nullable(),
  finishedAt: z.int().nullable(),
  retryEligible: z.boolean(),
  invoices: z.array(
    invoiceSchema.extend({
      id: z.uuid(),
      stepRunId: z.uuid(),
      createdAt: z.int(),
    }),
  ),
  approvals: z.array(
    z.object({
      id: z.uuid(),
      stepRunId: z.uuid(),
      status: z.enum(["open", "approved", "rejected", "expired"]),
      reason: z.enum(["threshold_reached", "currency_review"]),
      expiresAt: z.int(),
      decidedAt: z.int().nullable(),
    }),
  ),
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
const cursor = z.object({ acceptedAt: z.int().nonnegative(), id: z.uuid() });
const approvalDecision = z.enum(["approved", "rejected"]);

runRoutes.openapi(
  createRoute({
    method: "post",
    path: `${runPath}/approvals/{approvalId}/decision`,
    summary: "Decide an open invoice approval",
    request: {
      params: params.extend({ approvalId: z.uuid() }),
      body: jsonBody(
        z.strictObject({ decision: approvalDecision, operationId: z.uuid() }),
      ),
    },
    responses: {
      ...writeResponses,
      200: jsonResponse(
        "Approval decided",
        z.object({ status: approvalDecision }),
      ),
      409: jsonResponse(
        "Approval closed or operation ID already in use",
        error,
      ),
    },
  }),
  async (context) => {
    const { workspaceId, runId, approvalId } = context.req.valid("param");
    const { decision, operationId } = context.req.valid("json");
    const { access, userId } = context.var;
    const result = await access.approvals.decide(
      { workspaceId, userId },
      {
        runId,
        approvalId,
        decision,
        operationId,
      },
    );
    switch (result) {
      case "decided":
        if (decision === "approved") access.dispatchOutbox();
        return context.json({ status: decision }, 200);
      case "replayed":
        return context.json({ status: decision }, 200);
      case "not_found":
        return context.json({ error: "Approval not found" }, 404);
      case "closed":
        return context.json({ error: "Approval is closed or expired" }, 409);
      case "operation_conflict":
        return context.json({ error: "Operation ID is already in use" }, 409);
    }
  },
);

runRoutes.openapi(
  createRoute({
    method: "get",
    path: historyPath,
    summary: "List runs in newest-first order for the workspace",
    request: {
      params: params.pick({ workspaceId: true }),
      query: z.object({
        before: z
          .string()
          .regex(/^\d+:[\da-f-]+$/i)
          .optional(),
        limit: queryInteger.pipe(z.int().min(1).max(50)).optional(),
      }),
    },
    responses: {
      ...readResponses,
      200: jsonResponse(
        "Run history page",
        z.object({
          runs: z.array(
            z.object({
              id: z.uuid(),
              workflowId: z.uuid(),
              workflowName: z.string(),
              versionNumber: z.int().positive(),
              triggerKind: z.enum(["manual", "api", "webhook", "schedule"]),
              status,
              acceptedAt: z.int(),
            }),
          ),
          nextCursor: cursor.nullable(),
        }),
      ),
    },
  }),
  async (context) => {
    const { workspaceId } = context.req.valid("param");
    const { before, limit = 20 } = context.req.valid("query");
    const { access, userId } = context.var;
    const [acceptedAt, id] = before?.split(":") ?? [];
    const parsed = cursor.safeParse({ acceptedAt: Number(acceptedAt), id });
    if (before && !parsed.success)
      return context.json({ error: "Invalid run history cursor" }, 400);
    const page = await access.runQueries.listRuns(
      { workspaceId, userId },
      { before: parsed.data, limit },
    );
    return page
      ? context.json(page, 200)
      : context.json({ error: "Workspace not found" }, 404);
  },
);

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
      ...intakeWriteResponses,
      202: jsonResponse(
        "Run accepted or existing receipt returned",
        runAdmissionSchema,
      ),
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
        access.dispatchOutbox();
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
      case "storage_paused":
        return context.json(storagePaused, 503);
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
    method: "post",
    path: `${runPath}/retry`,
    summary: "Retry an eligible failed step on its original run",
    request: {
      params,
      body: jsonBody(z.strictObject({ operationId: z.uuid() })),
    },
    responses: {
      ...writeResponses,
      202: jsonResponse(
        "Retry accepted or existing operation replayed",
        z.object({ runId: z.uuid() }),
      ),
      409: jsonResponse(
        "Run cannot be retried or operation ID is already in use",
        error,
      ),
      429: jsonResponse("Active run quota reached", error),
    },
  }),
  async (context) => {
    const { workspaceId, runId } = context.req.valid("param");
    const { operationId } = context.req.valid("json");
    const { access, userId } = context.var;
    const result = await access.retryFailedStep(
      { workspaceId, userId },
      { runId, operationId },
    );
    switch (result) {
      case "retried":
        access.dispatchOutbox();
        return context.json({ runId }, 202);
      case "replayed":
        return context.json({ runId }, 202);
      case "not_found":
        return context.json({ error: "Run not found" }, 404);
      case "not_eligible":
        return context.json(
          { error: "Run is no longer eligible for a retry" },
          409,
        );
      case "retry_used":
        return context.json(
          { error: "This run has already used its manual retry" },
          409,
        );
      case "operation_conflict":
        return context.json(
          { error: "Retry operation ID is already in use" },
          409,
        );
      case "quota_exceeded":
        return context.json(
          { error: "Active run quota reached. Try again when a run finishes." },
          429,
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
