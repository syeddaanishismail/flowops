import type { RecoveryRepository } from "@flowops/core/recovery";
import { sql } from "drizzle-orm";
import { nowMs } from "./clock";
import { createManualRetry } from "./manual-retry";
import { sweepReason, transitionAfterFailure } from "./recovery-transition";
import {
  activeRun,
  activeStep,
  attemptForStep,
  createStepStatements,
  type D1Binding,
  dispatchForStep,
  executableRun,
  runForStep,
} from "./step-statements";

const approvalDue = sql`exists (
  select 1 from approval_requests a where a.workspace_id = r.workspace_id and a.run_id = r.id
    and a.status = 'open' and a.expires_at_ms <= ${nowMs}
)`;

export function createD1RecoveryRepository(
  binding: D1Binding,
): RecoveryRepository {
  const { prepare, supersedePending, clearMarker } =
    createStepStatements(binding);
  return {
    retryFailedStep: createManualRetry(binding),
    async findDueWork() {
      const [expired, due] = await binding.batch<{
        id: string;
        generation: number;
      }>([
        prepare(sql`select r.id from runs r where ${activeRun}
          and (r.expires_at_ms <= ${nowMs} or (r.status = 'waiting_for_approval' and ${approvalDue}))
          order by r.expires_at_ms, r.id limit 5`),
        prepare(sql`
          select s.id, s.generation from runs r join step_runs s on ${runForStep}
          left join outbox o on ${dispatchForStep} and o.generation = s.generation
          where ${executableRun} and r.expires_at_ms > ${nowMs}
            and ${activeStep} and (${sweepReason}) is not null
          order by r.expires_at_ms, r.id limit 5
        `),
      ]);
      return {
        expiredRuns: expired.results.map((row: { id: string }) => row.id),
        jobs: due.results.map((row: { id: string; generation: number }) => ({
          stepId: row.id,
          generation: row.generation,
        })),
      };
    },

    recoverStep(job, signal) {
      return transitionAfterFailure(binding, job, { kind: signal });
    },

    async expireRun(runId) {
      const marker = crypto.randomUUID();
      const run = sql`r.id = ${runId} and r.write_token = ${marker}`;
      const step = sql`s.run_id = ${runId} and s.write_token = ${marker}`;
      const failure = sql`case when r.expires_at_ms <= r.updated_at_ms then 'run_expired' else 'approval_expired' end`;
      const [expired] = await binding.batch([
        prepare(sql`
          update runs as r set status = 'failed', finished_at_ms = ${nowMs},
            updated_at_ms = ${nowMs}, next_event_seq = r.next_event_seq + 1, write_token = ${marker}
          where r.id = ${runId} and ${activeRun}
            and (r.expires_at_ms <= ${nowMs} or (r.status = 'waiting_for_approval' and ${approvalDue}))
          returning id
        `),
        prepare(sql`
          update step_runs as s set status = 'failed', failure_code = ${failure},
            finished_at_ms = r.updated_at_ms, updated_at_ms = r.updated_at_ms,
            claim_token = null, lease_expires_at_ms = null, delivery_deadline_at_ms = null, write_token = ${marker}
          from runs r where ${runForStep} and ${run} and ${activeStep}
        `),
        prepare(sql`
          update step_attempts as a set status = 'expired', finished_at_ms = s.updated_at_ms, error_code = s.failure_code
          from step_runs s where ${attemptForStep} and a.status = 'running' and ${step}
        `),
        prepare(sql`
          update approval_requests as a set status = 'expired', expired_at_ms = r.updated_at_ms
          from runs r where ${run} and a.workspace_id = r.workspace_id and a.run_id = r.id and a.status = 'open'
        `),
        supersedePending(step),
        prepare(sql`
          insert into run_events (workspace_id, run_id, seq, step_run_id, kind, operation_id, detail_json, occurred_at_ms)
          select r.workspace_id, r.id, r.next_event_seq - 1, s.id, ${failure}, ${crypto.randomUUID()},
            json_object('failureCode', ${failure}), r.updated_at_ms
          from runs r left join step_runs s on ${runForStep} and ${step} where ${run}
        `),
        clearMarker(step),
        prepare(sql`update runs as r set write_token = null where ${run}`),
      ]);
      return expired.results.length === 1;
    },
  };
}
