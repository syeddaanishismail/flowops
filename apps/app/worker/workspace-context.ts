import type { createApprovalService } from "@flowops/core/approvals";
import type { RecoveryRepository } from "@flowops/core/recovery";
import type { RunQueries } from "@flowops/core/run-queries";
import type { createRunService } from "@flowops/core/runs";
import type { createTriggerSettings } from "@flowops/core/triggers";
import type { createWorkflowService } from "@flowops/core/workflows";
import type { WorkspaceService } from "@flowops/core/workspaces";
import { z } from "@hono/zod-openapi";
import type { IdentityAccess } from "./auth";

export interface WorkspaceAccess {
  identity: IdentityAccess;
  service: WorkspaceService;
  workflows: ReturnType<typeof createWorkflowService>;
  runs: ReturnType<typeof createRunService>;
  triggers: ReturnType<typeof createTriggerSettings>;
  runQueries: RunQueries;
  approvals: ReturnType<typeof createApprovalService>;
  retryFailedStep: RecoveryRepository["retryFailedStep"];
  dispatchOutbox(): void;
}

export type WorkspaceRoutes = {
  Bindings: { workspaceAccess?: WorkspaceAccess };
  Variables: { userId: string; access: WorkspaceAccess };
};

export function jsonResponse<S extends z.ZodType>(
  description: string,
  schema: S,
) {
  return { description, content: { "application/json": { schema } } };
}

export function jsonBody<S extends z.ZodType>(schema: S) {
  return {
    required: true,
    content: { "application/json": { schema } },
  } as const;
}

export const error = z.object({ error: z.string() });

export const authResponses = {
  401: jsonResponse("Sign-in required", error),
  503: jsonResponse("Sign-in configuration unavailable", error),
};

export const readResponses = {
  ...authResponses,
  400: jsonResponse("Invalid request", error),
  404: jsonResponse("Resource is unavailable to this user", error),
};

export const writeResponses = {
  ...readResponses,
  403: jsonResponse("Request origin is not allowed", error),
  413: jsonResponse("Request body is too large", error),
};

export const storagePaused = {
  error: "Storage maintenance is pausing new runs and workflow changes",
};
export const intakeWriteResponses = {
  ...writeResponses,
  503: jsonResponse("Sign-in or storage intake is unavailable", error),
};
