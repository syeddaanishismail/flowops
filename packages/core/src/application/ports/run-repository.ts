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

export interface RunRepository {
  getAdmissionSource(
    actor: WorkspaceActor,
    workflowId: string,
  ): Promise<{ versionId: string; graph: WorkflowGraph } | null>;
  /** Authorize and resolve a receipt before checking any new run guards. */
  acceptRun(
    actor: WorkspaceActor,
    command: AcceptRun,
  ): Promise<AcceptRunResult>;
}
