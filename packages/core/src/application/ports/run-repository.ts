import type { WorkflowGraph } from "../../domain/workflow-graph";
import type { WorkspaceActor } from "../workspace-actor";

export interface RunAdmission {
  id: string;
  workflowVersionId: string;
  acceptedAt: number;
  expiresAt: number;
}

export type AcceptRunResult =
  | { kind: "accepted"; run: RunAdmission }
  | { kind: "replayed"; run: RunAdmission }
  | {
      kind:
        | "not_found"
        | "not_published"
        | "workflow_archived"
        | "version_conflict"
        | "idempotency_conflict"
        | "storage_paused"
        | "quota_exceeded";
    };

export interface AcceptRun {
  workflowId: string;
  runId: string;
  stepId: string;
  triggerKey: string;
  requestFingerprint: string;
  inputJson: string;
  source: {
    versionId: string;
    entry: { id: string; type: string };
  } | null;
}

export type RunTrigger =
  | (WorkspaceActor & { kind: "manual" })
  | {
      kind: "webhook";
      workspaceId: string;
      endpointId: string;
      revision: number;
    }
  | {
      kind: "schedule";
      workspaceId: string;
      scheduleId: string;
      revision: number;
      dueAt: number;
      nextDueAt: number;
    };

export interface RunRepository {
  getAdmissionSource(
    trigger: RunTrigger,
    workflowId: string,
  ): Promise<{ versionId: string; graph: WorkflowGraph } | null>;
  /** Authorize and resolve a receipt before checking any new run guards. */
  acceptRun(trigger: RunTrigger, command: AcceptRun): Promise<AcceptRunResult>;
}
