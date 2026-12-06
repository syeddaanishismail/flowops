import { draftGraph } from "@flowops/core/workflows";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  error,
  intakeWriteResponses,
  jsonBody,
  jsonResponse,
  readResponses,
  storagePaused,
  type WorkspaceRoutes,
} from "./workspace-context";

export const workflowRoutes = new OpenAPIHono<WorkspaceRoutes>({
  defaultHook: (result, context) => {
    if (!result.success) return context.json({ error: "Invalid request" }, 400);
  },
});

const workflowsPath = "/{workspaceId}/workflows";
const workflowPath = `${workflowsPath}/{workflowId}` as const;
const params = z.object({ workspaceId: z.uuid(), workflowId: z.uuid() });
const revision = z.int().positive();
const graph = draftGraph.meta({
  id: "WorkflowGraph",
  description:
    "Versioned workflow graph. Draft saves limit it to 32 KiB of UTF-8 JSON.",
});
// The workflow service validates graphs and returns the existing 422 error.
const graphInput = z.unknown().meta({
  type: "object",
  allOf: [{ $ref: "#/components/schemas/WorkflowGraph" }],
});
const saveDraftRequest = z
  .strictObject({ expectedRevision: revision, graph: graphInput })
  .meta({ required: ["expectedRevision", "graph"] });
const workflow = z.object({
  id: z.uuid(),
  name: z.string(),
  publishedVersionId: z.uuid().nullable(),
});
const draft = workflow.extend({
  graph,
  revision,
});
const version = z.object({
  id: z.uuid(),
  workflowId: z.uuid(),
  number: z.int().positive(),
  sourceRevision: revision,
  graph,
  publishedAt: z.int(),
});
const stale = z.object({ error: z.string(), currentRevision: revision });

workflowRoutes.openapi(
  createRoute({
    method: "get",
    path: workflowsPath,
    summary: "List workflows visible to this workspace member",
    request: { params: params.pick({ workspaceId: true }) },
    responses: {
      ...readResponses,
      200: jsonResponse(
        "Visible workflows",
        z.object({ workflows: z.array(workflow) }),
      ),
    },
  }),
  async (context) => {
    const { workspaceId } = context.req.valid("param");
    const { access, userId } = context.var;
    const workflows = await access.workflows.list({ workspaceId, userId });
    return workflows
      ? context.json({ workflows }, 200)
      : context.json({ error: "Workspace not found" }, 404);
  },
);

workflowRoutes.openapi(
  createRoute({
    method: "get",
    path: `${workflowPath}/published`,
    summary: "Read the current published workflow version",
    request: { params },
    responses: {
      ...readResponses,
      200: jsonResponse("Published workflow version", version),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const published = await access.workflows.getPublished(
      { workspaceId, userId },
      workflowId,
    );
    return published
      ? context.json(published, 200)
      : context.json({ error: "Published workflow not found" }, 404);
  },
);

workflowRoutes.openapi(
  createRoute({
    method: "post",
    path: workflowsPath,
    summary: "Create an empty workflow draft",
    request: {
      params: params.pick({ workspaceId: true }),
      body: jsonBody(
        z.strictObject({ name: z.string().trim().min(1).max(128) }),
      ),
    },
    responses: {
      ...intakeWriteResponses,
      201: jsonResponse("Workflow draft created", draft),
      409: jsonResponse("Workspace workflow limit reached", error),
    },
  }),
  async (context) => {
    const { workspaceId } = context.req.valid("param");
    const { access, userId } = context.var;
    const result = await access.workflows.createDraft(
      { workspaceId, userId },
      context.req.valid("json"),
    );
    switch (result.kind) {
      case "created":
        return context.json(result.draft, 201);
      case "workflow_limit":
        return context.json({ error: "Workspace workflow limit reached" }, 409);
      case "storage_paused":
        return context.json(storagePaused, 503);
      case "invalid_name":
        return context.json({ error: "Invalid workflow name" }, 400);
      case "not_found":
        return context.json({ error: "Workspace not found" }, 404);
    }
  },
);

workflowRoutes.openapi(
  createRoute({
    method: "get",
    path: `${workflowPath}/draft`,
    summary: "Read the current workflow draft",
    request: { params },
    responses: { ...readResponses, 200: jsonResponse("Workflow draft", draft) },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const result = await access.workflows.getDraft(
      { workspaceId, userId },
      workflowId,
    );
    return result
      ? context.json(result, 200)
      : context.json({ error: "Workflow not found" }, 404);
  },
);

workflowRoutes.openapi(
  createRoute({
    method: "put",
    path: `${workflowPath}/draft`,
    summary: "Save a workflow draft against its expected revision",
    request: {
      params,
      body: jsonBody(saveDraftRequest),
    },
    responses: {
      ...intakeWriteResponses,
      200: jsonResponse("Workflow draft saved", draft),
      409: jsonResponse("Draft revision is stale", stale),
      422: jsonResponse("Draft graph rejected", error),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const result = await access.workflows.saveDraft(
      { workspaceId, userId },
      { workflowId, ...context.req.valid("json") },
    );
    switch (result.kind) {
      case "saved":
        return context.json(result.draft, 200);
      case "storage_paused":
        return context.json(storagePaused, 503);
      case "stale_draft":
        return context.json(
          {
            error: "Draft revision is stale",
            currentRevision: result.currentRevision,
          },
          409,
        );
      case "invalid_graph":
        return context.json({ error: result.reason }, 422);
      case "not_found":
        return context.json({ error: "Workflow not found" }, 404);
    }
  },
);

workflowRoutes.openapi(
  createRoute({
    method: "post",
    path: `${workflowPath}/publish`,
    summary: "Publish an immutable version of a workflow draft",
    request: {
      params,
      body: jsonBody(z.strictObject({ expectedRevision: revision })),
    },
    responses: {
      ...intakeWriteResponses,
      200: jsonResponse("Version already published for this revision", version),
      201: jsonResponse("Workflow version published", version),
      409: jsonResponse(
        "Draft revision is stale or version limit reached",
        z.union([stale, error]),
      ),
      422: jsonResponse("Graph cannot be published", error),
    },
  }),
  async (context) => {
    const { workspaceId, workflowId } = context.req.valid("param");
    const { access, userId } = context.var;
    const result = await access.workflows.publish(
      { workspaceId, userId },
      { workflowId, ...context.req.valid("json") },
    );
    switch (result.kind) {
      case "published":
        return context.json(result.version, 201);
      case "replayed":
        return context.json(result.version, 200);
      case "stale_draft":
        return context.json(
          {
            error: "Draft revision is stale",
            currentRevision: result.currentRevision,
          },
          409,
        );
      case "version_limit":
        return context.json({ error: "Workflow version limit reached" }, 409);
      case "storage_paused":
        return context.json(storagePaused, 503);
      case "invalid_graph":
        return context.json({ error: result.reason }, 422);
      case "not_found":
        return context.json({ error: "Workflow not found" }, 404);
    }
  },
);
