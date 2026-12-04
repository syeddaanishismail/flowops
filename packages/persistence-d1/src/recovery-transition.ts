import type { StepJob } from "@flowops/core/dispatch";
import type { StepEffect } from "@flowops/core/execution";
import type { RecoverySignal } from "@flowops/core/recovery";
import {
  executionPolicy,
  retryBackoffMs,
} from "@flowops/core/execution-policy";
import { sql } from "drizzle-orm";
import { nowMs } from "./clock";
import {
  attemptForStep,
  createStepStatements,
  type D1Binding,
  dispatchForStep,
  executableRun,
  runForStep,
} from "./step-statements";

export const sweepReason = sql`case
  when s.status = 'running' and s.lease_expires_at_ms <= ${nowMs} then 'claim_expired'
  when s.status = 'queued' and o.published_at_ms is not null and s.delivery_deadline_at_ms <= ${nowMs}
    then 'delivery_lost'
  when s.status = 'queued' and o.published_at_ms is null and o.superseded_at_ms is null
    and o.send_attempt_count >= ${executionPolicy.maxPublishAttempts} and o.available_at_ms <= ${nowMs}
    then 'publish_exhausted'
end`;

type Evidence =
  | { kind: RecoverySignal }
  | {
      kind: "node_failure";
      token: string;
      code: Extract<StepEffect, { kind: "retryable_failure" }>["code"];
    };

function recoveryReason(evidence: Evidence) {
  if (evidence.kind === "sweep") return sweepReason;
  if (evidence.kind === "node_failure") {
    return sql`case when s.status = 'running' and s.claim_token = ${evidence.token} and s.lease_expires_at_ms > ${nowMs}
      and exists (select 1 from step_attempts a where ${attemptForStep} and a.generation = s.generation
        and a.status = 'running' and a.claim_token = ${evidence.token})
      then 'node_failure'
    end`;
  }
  return sql`case when s.status = 'queued' and o.send_attempt_count > 0 and o.superseded_at_ms is null
    then 'delivery_lost' end`;
}

export async function transitionAfterFailure(
  binding: D1Binding,
  job: StepJob,
  evidence: Evidence,
) {
  const {
    prepare,
    appendEvent,
    enqueueCurrent,
    supersedePending,
    clearMarker,
  } = createStepStatements(binding);
  const marker = crypto.randomUUID();
  const winner = sql`s.id = ${job.stepId} and s.write_token = ${marker}`;
  const maxFailures = Math.max(
    executionPolicy.maxExecutionAttempts,
    executionPolicy.maxUnclaimedRedispatches,
  );
  const delays = Array.from(
    { length: maxFailures },
    (_, index) => sql`when ${index + 1} then ${retryBackoffMs(index + 1)}`,
  );
  const retryDelay = sql`case failure_count ${sql.join(delays, sql` `)} else 0 end`;
  const attemptStatus =
    evidence.kind === "node_failure"
      ? sql`case when s.status = 'queued' then 'retryable_failure' else 'terminal_failure' end`
      : sql`'expired'`;
  const attemptError =
    evidence.kind === "node_failure" ? evidence.code : "claim_expired";
  const scheduledEvent =
    evidence.kind === "node_failure"
      ? "step_retry_scheduled"
      : "step_recovered";
  const [updated] = await binding.batch([
    prepare(sql`
      with candidate as materialized (
        select s.id, r.expires_at_ms, ${nowMs} as now_ms, ${recoveryReason(evidence)} as reason,
          s.status = 'running' as was_running,
          case when s.status = 'running' then s.attempt_count - s.retry_cycle_base
            else s.unclaimed_recovery_count + 1 end as failure_count
        from step_runs s join runs r on ${runForStep}
        left join outbox o on ${dispatchForStep} and o.generation = s.generation
        where s.id = ${job.stepId} and s.generation = ${job.generation}
          and ${executableRun} and r.expires_at_ms > ${nowMs}
      ), due as materialized (
        select *, now_ms + ${retryDelay} as retry_at_ms
        from candidate where reason is not null
      ), decision as materialized (
        select *, case
          when was_running and failure_count >= ${executionPolicy.maxExecutionAttempts} then 'execution_exhausted'
          when not was_running and failure_count > ${executionPolicy.maxUnclaimedRedispatches}
            then case when reason = 'publish_exhausted' then 'publish_exhausted' else 'delivery_exhausted' end
          when retry_at_ms + ${executionPolicy.minRunTimeRemainingMs} > expires_at_ms then 'retry_window_exhausted'
        end as failure
        from due
      )
      update step_runs as s
      set status = case when d.failure is null then 'queued' else 'failed' end,
        generation = s.generation + (d.failure is null),
        unclaimed_recovery_count = s.unclaimed_recovery_count + (not d.was_running and d.failure is null),
        ready_at_ms = case when d.failure is null then d.retry_at_ms else s.ready_at_ms end,
        finished_at_ms = case when d.failure is not null then d.now_ms end,
        failure_code = d.failure, updated_at_ms = d.now_ms, write_token = ${marker},
        claim_token = null, lease_expires_at_ms = null, delivery_deadline_at_ms = null
      from decision d where s.id = d.id
      returning id
    `),
    prepare(sql`
      update step_attempts as a set status = ${attemptStatus}, finished_at_ms = s.updated_at_ms, error_code = ${attemptError}
      from step_runs s where ${attemptForStep} and a.generation = ${job.generation} and a.status = 'running' and ${winner}
    `),
    prepare(sql`
      update runs as r set status = case when s.status = 'failed' then 'failed' else r.status end,
        finished_at_ms = s.finished_at_ms, updated_at_ms = s.updated_at_ms, next_event_seq = r.next_event_seq + 1
      from step_runs s where ${runForStep} and ${winner}
    `),
    // Only old rows exist at this point. The new generation is appended afterward.
    supersedePending(winner),
    enqueueCurrent(winner),
    appendEvent(
      winner,
      sql`case when s.status = 'queued' then ${scheduledEvent} else 'step_failed' end`,
      crypto.randomUUID(),
      sql`json_object('generation', s.generation, 'attempt', s.attempt_count,
        'failureCode', s.failure_code, 'reason', case
          when ${evidence.kind} = 'node_failure' then ${attemptError}
          when ${evidence.kind} = 'dead_letter' then 'delivery_lost'
          when exists (select 1 from step_attempts a where ${attemptForStep} and a.generation = ${job.generation} and a.status = 'expired')
            then 'claim_expired'
          when exists (select 1 from outbox o where ${dispatchForStep} and o.generation = ${job.generation}
            and o.published_at_ms is null and o.send_attempt_count >= ${executionPolicy.maxPublishAttempts})
            then 'publish_exhausted'
          else 'delivery_lost' end,
        'retryAt', case when s.status = 'queued' then s.ready_at_ms end)`,
    ),
    clearMarker(winner),
  ]);
  return updated.results.length === 1;
}
