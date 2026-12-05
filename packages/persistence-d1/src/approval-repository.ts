import type {
  ApprovalRepository,
  ApprovalStatus,
} from "@flowops/core/approvals";
import type { WorkflowGraph, WorkspaceActor } from "@flowops/core/workflows";
import { sql } from "drizzle-orm";
import { nowMs } from "./clock";
import {
  createStepStatements,
  type D1Binding,
  runForStep,
} from "./step-statements";
import { canEditWorkspace } from "./workspace-access";

const stepForApproval = sql`s.workspace_id = a.workspace_id and s.run_id = a.run_id and s.id = a.step_run_id`;

function scope(
  actor: WorkspaceActor,
  command: { runId: string; approvalId: string },
) {
  return sql`a.workspace_id = ${actor.workspaceId} and a.run_id = ${command.runId}
    and a.id = ${command.approvalId} and ${canEditWorkspace(actor)}`;
}

export function createD1ApprovalRepository(
  binding: D1Binding,
): ApprovalRepository {
  const { prepare, appendEvent, clearMarker, enqueueSuccessor } =
    createStepStatements(binding);

  return {
    async getDecisionSource(actor, command) {
      const row = await prepare(sql`
        select s.node_id, v.graph_json
        from approval_requests a join step_runs s on ${stepForApproval}
        join runs r on ${runForStep}
        join workflow_versions v on v.id = r.workflow_version_id
          and v.workspace_id = r.workspace_id and v.workflow_id = r.workflow_id
        where ${scope(actor, command)}
      `).first<{ node_id: string; graph_json: string }>();
      return row
        ? {
            nodeId: row.node_id,
            graph: JSON.parse(row.graph_json) as WorkflowGraph,
          }
        : null;
    },

    async decide(actor, command) {
      const { runId, approvalId, decision, operationId, next } = command;
      const marker = crypto.randomUUID();
      const approval = scope(actor, command);
      const winner = sql`s.workspace_id = ${actor.workspaceId} and s.run_id = ${runId} and s.write_token = ${marker}`;
      const operationInUse = sql`(
        exists (select 1 from audit_events x where x.workspace_id = ${actor.workspaceId} and x.operation_id = ${operationId})
        or exists (select 1 from run_events e where e.workspace_id = ${actor.workspaceId} and e.run_id = ${runId} and e.operation_id = ${operationId})
      )`;
      const approved = decision === "approved";
      const successor = approved && next ? enqueueSuccessor(winner, next) : [];
      const runStatus = successor.length
        ? "running"
        : approved
          ? "succeeded"
          : "rejected";
      const [changed, ...rest] = await binding.batch<{
        status: ApprovalStatus;
        decided_by_user_id: string | null;
        decision_operation_id: string | null;
        operation_in_use: number;
      }>([
        prepare(sql`
          update step_runs as s set updated_at_ms = ${nowMs}, write_token = ${marker}
          where s.status = 'waiting_for_approval' and exists (
            select 1 from approval_requests a join runs r
              on r.workspace_id = a.workspace_id and r.id = a.run_id
            where ${stepForApproval} and ${approval} and a.status = 'open' and a.expires_at_ms > ${nowMs}
              and r.status = 'waiting_for_approval' and r.expires_at_ms > ${nowMs}
          ) and not ${operationInUse}
          returning id
        `),
        prepare(sql`
          update approval_requests as a set status = ${decision}, decided_at_ms = s.updated_at_ms,
            decided_by_user_id = ${actor.userId}, decision_operation_id = ${operationId}
          from step_runs s where ${stepForApproval} and ${winner} and a.id = ${approvalId}
        `),
        prepare(sql`
          update step_runs as s set status = ${approved ? "succeeded" : "rejected"}, finished_at_ms = s.updated_at_ms
          where ${winner}
        `),
        prepare(sql`
          update runs as r set status = ${runStatus}, updated_at_ms = s.updated_at_ms,
            finished_at_ms = ${successor.length ? sql`null` : sql`s.updated_at_ms`},
            next_event_seq = r.next_event_seq + 1
          from step_runs s where ${runForStep} and ${winner}
        `),
        appendEvent(
          winner,
          approved ? "approval_approved" : "approval_rejected",
          operationId,
          sql`json_object('approvalId', ${approvalId}, 'decision', ${decision})`,
        ),
        prepare(sql`
          insert into audit_events (id, workspace_id, actor_kind, actor_id, action, resource_kind, resource_id, operation_id, detail_json, occurred_at_ms)
          select ${crypto.randomUUID()}, s.workspace_id, 'user', ${actor.userId}, 'approval.decided', 'approval', ${approvalId},
            ${operationId}, json_object('decision', ${decision}, 'runId', s.run_id), s.updated_at_ms
          from step_runs s where ${winner}
        `),
        ...successor,
        clearMarker(winner),
        prepare(sql`
          select a.status, a.decided_by_user_id, a.decision_operation_id, ${operationInUse} as operation_in_use
          from approval_requests a where ${approval}
        `),
      ]);
      if (changed.results.length) return "decided";
      const snapshot = rest.at(-1)?.results[0];
      if (!snapshot) return "not_found";
      if (
        snapshot.decision_operation_id === operationId &&
        snapshot.decided_by_user_id === actor.userId &&
        snapshot.status === decision
      )
        return "replayed";
      return snapshot.operation_in_use ? "operation_conflict" : "closed";
    },
  };
}
