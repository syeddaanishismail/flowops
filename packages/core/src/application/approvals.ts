import { successorFor, type WorkflowGraph } from "../domain/workflow-graph";
import type { WorkspaceActor } from "./workspace-actor";

export type ApprovalDecision = "approved" | "rejected";
export type ApprovalStatus = "open" | ApprovalDecision | "expired";
export type ApprovalReason = "threshold_reached" | "currency_review";

export interface ApprovalView {
  id: string;
  stepRunId: string;
  status: ApprovalStatus;
  reason: ApprovalReason;
  expiresAt: number;
  decidedAt: number | null;
}

export interface DecideApproval {
  runId: string;
  approvalId: string;
  decision: ApprovalDecision;
  operationId: string;
}

export type ApprovalOutcome =
  | "decided"
  | "replayed"
  | "not_found"
  | "closed"
  | "operation_conflict";

export interface ApprovalRepository {
  getDecisionSource(
    actor: WorkspaceActor,
    command: DecideApproval,
  ): Promise<{
    nodeId: string;
    graph: WorkflowGraph;
  } | null>;
  decide(
    actor: WorkspaceActor,
    command: DecideApproval & {
      next: ReturnType<typeof successorFor>;
    },
  ): Promise<ApprovalOutcome>;
}

export function createApprovalService(repository: ApprovalRepository) {
  return {
    async decide(
      actor: WorkspaceActor,
      command: DecideApproval,
    ): Promise<ApprovalOutcome> {
      const source = await repository.getDecisionSource(actor, command);
      if (!source) return "not_found";
      const next =
        command.decision === "approved"
          ? successorFor(source.graph, source.nodeId)
          : null;
      return repository.decide(actor, { ...command, next });
    },
  };
}
