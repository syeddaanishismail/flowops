import { executionPolicy } from "@flowops/core/execution-policy";
import {
  manualRetryFailureCodes,
  type RecoveryRepository,
} from "@flowops/core/recovery";
import { sql } from "drizzle-orm";
import { nowMs } from "./clock";
import { hasActiveRunCapacity } from "./run-capacity";
import {
  createStepStatements,
  type D1Binding,
  runForStep,
} from "./step-statements";
import { canEditWorkspace } from "./workspace-access";

const retryCodes = sql.join(
  manualRetryFailureCodes.map((code) => sql`${code}`),
  sql`, `,
);
const eligibleStep = sql`s.status = 'failed' and s.failure_code in (${retryCodes})`;
const eligibleRun = sql`r.status = 'failed' and r.expires_at_ms >= ${nowMs} + ${executionPolicy.minRunTimeRemainingMs}`;

export function createManualRetry(
  binding: D1Binding,
): RecoveryRepository["retryFailedStep"] {
  const { prepare, appendEvent, enqueueCurrent, clearMarker } =
    createStepStatements(binding);
  return async (actor, { runId, operationId }) => {
    const { workspaceId, userId } = actor;
    const marker = crypto.randomUUID();
    const scope = sql`r.id = ${runId} and r.workspace_id = ${workspaceId} and ${canEditWorkspace(actor)}`;
    const operation = sql`a.workspace_id = ${workspaceId} and a.operation_id = ${operationId}`;
    const eventOperation = sql`exists (select 1 from run_events e
      where e.workspace_id = ${workspaceId} and e.run_id = ${runId} and e.operation_id = ${operationId})`;
    const winner = sql`s.workspace_id = ${workspaceId} and s.run_id = ${runId} and s.write_token = ${marker}`;
    const [reopened, , , , , , snapshot] = await binding.batch<{
      outcome:
        | "replayed"
        | "operation_conflict"
        | "retry_used"
        | "not_eligible"
        | "quota_exceeded";
    }>([
      prepare(sql`
        update step_runs as s set status = 'queued', generation = s.generation + 1,
          ready_at_ms = ${nowMs}, updated_at_ms = ${nowMs}, finished_at_ms = null,
          failure_code = null, retry_cycle_base = s.attempt_count, unclaimed_recovery_count = 0, write_token = ${marker}
        from runs r where ${runForStep} and ${scope} and ${eligibleRun} and ${eligibleStep}
          and r.manual_retry_used = 0 and ${hasActiveRunCapacity(workspaceId)}
          and not exists (select 1 from audit_events a where ${operation})
          and not ${eventOperation}
        returning id
      `),
      prepare(sql`
        update runs as r set status = case when r.first_started_at_ms is null then 'queued' else 'running' end,
          updated_at_ms = s.updated_at_ms, finished_at_ms = null, manual_retry_used = 1, next_event_seq = r.next_event_seq + 1
        from step_runs s where ${runForStep} and ${winner}
      `),
      enqueueCurrent(winner),
      appendEvent(
        winner,
        "step_manually_retried",
        operationId,
        sql`json_object('generation', s.generation, 'attemptsBeforeRetry', s.retry_cycle_base)`,
      ),
      prepare(sql`
        insert into audit_events (
          id, workspace_id, actor_kind, actor_id, action, resource_kind, resource_id, operation_id, detail_json, occurred_at_ms
        )
        select ${crypto.randomUUID()}, s.workspace_id, 'user', ${userId}, 'run.retried', 'run', s.run_id,
          ${operationId}, json_object('stepId', s.id, 'generation', s.generation), s.updated_at_ms
        from step_runs s where ${winner}
      `),
      clearMarker(winner),
      prepare(sql`
        select case
          when a.id is not null then case
            when a.resource_id = r.id and a.action = 'run.retried' and a.actor_kind = 'user' and a.actor_id = ${userId}
              then 'replayed' else 'operation_conflict' end
          when ${eventOperation} then 'operation_conflict'
          when r.manual_retry_used = 1 then 'retry_used'
          when ${eligibleRun} and exists (select 1 from step_runs s where ${runForStep} and ${eligibleStep})
            then 'quota_exceeded'
          else 'not_eligible' end as outcome
        from runs r left join audit_events a on ${operation} where ${scope}
      `),
    ]);
    if (reopened.results.length) return "retried";
    return snapshot.results[0]?.outcome ?? "not_found";
  };
}
