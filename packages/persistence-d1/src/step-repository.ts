import type { ClaimedStep, StepRepository } from "@flowops/core/execution";
import { executionPolicy } from "@flowops/core/execution-policy";
import { sql } from "drizzle-orm";
import { nowMs } from "./clock";
import { transitionAfterFailure } from "./recovery-transition";
import {
  attemptForStep,
  createStepStatements,
  type D1Binding,
  executableRun,
  runForStep,
} from "./step-statements";

interface ClaimRow {
  node_id: string;
  graph_json: string;
  input_json: string;
  claim_token: string | null;
  lease_valid: 0 | 1 | null;
  can_retry: 0 | 1;
}

export function createD1StepRepository(binding: D1Binding): StepRepository {
  const {
    prepare,
    appendEvent,
    clearMarker,
    supersedePending,
    enqueueSuccessor,
  } = createStepStatements(binding);
  return {
    async claimStep(job, token) {
      const marker = crypto.randomUUID();
      const target = sql`s.id = ${job.stepId} and s.generation = ${job.generation}`;
      const winner = sql`${target} and s.write_token = ${marker}`;
      // Every dependent write checks the marker set by this invocation.
      const [, , , , , snapshot] = await binding.batch<ClaimRow>([
        prepare(sql`
          update step_runs as s
          set status = 'running', claim_token = ${token},
              lease_expires_at_ms = min(${nowMs} + ${executionPolicy.claimLeaseMs},
                (select r.expires_at_ms from runs r where ${runForStep})),
              updated_at_ms = ${nowMs}, delivery_deadline_at_ms = null,
              attempt_count = attempt_count + 1, unclaimed_recovery_count = 0,
              write_token = ${marker}
          where ${target} and s.status = 'queued' and s.ready_at_ms <= ${nowMs}
            and exists (select 1 from runs r where ${runForStep} and ${executableRun}
              and r.expires_at_ms >= ${nowMs} + ${executionPolicy.minRunTimeRemainingMs})
        `),
        prepare(sql`
          insert into step_attempts (workspace_id, run_id, step_run_id, attempt_number, generation, claim_token, started_at_ms)
          select s.workspace_id, s.run_id, s.id, s.attempt_count, s.generation, s.claim_token, s.updated_at_ms
          from step_runs s where ${winner}
        `),
        prepare(sql`
          update runs as r set status = 'running', first_started_at_ms = coalesce(r.first_started_at_ms, s.updated_at_ms),
            updated_at_ms = s.updated_at_ms, next_event_seq = r.next_event_seq + 1
          from step_runs s where ${runForStep} and ${winner}
        `),
        appendEvent(
          winner,
          "step_claimed",
          token,
          sql`json_object('generation', s.generation, 'attempt', s.attempt_count)`,
        ),
        clearMarker(winner),
        prepare(sql`
          select s.node_id, v.graph_json, s.claim_token, s.lease_expires_at_ms > ${nowMs} as lease_valid,
            s.status in ('queued', 'running') and ${executableRun} and r.expires_at_ms > ${nowMs} as can_retry,
            coalesce((
              select previous.output_json
              from run_events e join step_runs previous on previous.id = e.step_run_id
                and previous.workspace_id = e.workspace_id and previous.run_id = e.run_id
              where e.workspace_id = s.workspace_id and e.run_id = s.run_id
                and e.kind in ('step_succeeded', 'approval_approved')
              order by e.seq desc limit 1
            ), r.input_json) as input_json
          from step_runs s join runs r on ${runForStep}
          join workflow_versions v on v.workspace_id = r.workspace_id and v.workflow_id = r.workflow_id
            and v.id = r.workflow_version_id
          where ${target}
        `),
      ]);
      const step = snapshot.results[0];
      if (!step?.can_retry) return { kind: "obsolete" };
      if (step.claim_token !== token || !step.lease_valid)
        return { kind: "busy" };
      return {
        kind: "claimed",
        step: {
          nodeId: step.node_id,
          graph: JSON.parse(step.graph_json) as ClaimedStep["graph"],
          input: JSON.parse(step.input_json) as ClaimedStep["input"],
        },
      };
    },

    async settleStep(job, token, effect) {
      if (effect.kind === "retryable_failure") {
        const committed = await transitionAfterFailure(binding, job, {
          kind: "node_failure",
          token,
          code: effect.code,
        });
        return committed ? "settled" : "stale";
      }
      const marker = crypto.randomUUID();
      const target = sql`s.id = ${job.stepId} and s.generation = ${job.generation}`;
      const winner = sql`${target} and s.write_token = ${marker}`;
      const next = effect.kind === "succeeded" ? effect.next : null;
      const output =
        effect.kind === "failed" ? null : JSON.stringify(effect.output);
      const error = effect.kind === "failed" ? effect.code : null;
      const waiting = effect.kind === "waiting_for_approval";
      const finished = waiting ? sql`null` : nowMs;
      const approvalId = waiting ? crypto.randomUUID() : null;
      const invoice = effect.kind === "succeeded" ? effect.invoice : undefined;
      const dependent = next ? enqueueSuccessor(winner, next) : [];
      if (invoice) {
        dependent.push(
          prepare(sql`
          insert into invoices (id, workspace_id, run_id, step_run_id, invoice_number, vendor, currency_code, amount_minor, invoice_date, created_at_ms)
          select ${crypto.randomUUID()}, s.workspace_id, s.run_id, s.id, ${invoice.invoiceNumber}, ${invoice.vendor},
            ${invoice.currencyCode}, ${invoice.amountMinor}, ${invoice.invoiceDate}, s.updated_at_ms
          from step_runs s where ${winner}
        `),
        );
      }
      if (waiting) {
        dependent.push(
          prepare(sql`
          insert into approval_requests (id, workspace_id, run_id, step_run_id, reason_code, created_at_ms, expires_at_ms)
          select ${approvalId}, s.workspace_id, s.run_id, s.id, ${effect.reason}, s.updated_at_ms,
            min(s.updated_at_ms + ${executionPolicy.approvalLifetimeMs}, r.expires_at_ms)
          from step_runs s join runs r on ${runForStep} where ${winner}
        `),
        );
      }
      const event = waiting
        ? "approval_requested"
        : effect.kind === "succeeded"
          ? "step_succeeded"
          : "step_failed";
      const eventDetail = waiting
        ? sql`json_object('approvalId', ${approvalId}, 'reason', ${effect.reason})`
        : sql`json_object('generation', s.generation, 'attempt', s.attempt_count, 'failureCode', s.failure_code)`;
      const [settled] = await binding.batch<{ id: string }>([
        prepare(sql`
          update step_runs as s set status = ${effect.kind}, output_json = ${output}, failure_code = ${error},
            finished_at_ms = ${finished}, updated_at_ms = ${nowMs},
            claim_token = null, lease_expires_at_ms = null, write_token = ${marker}
          where ${target} and s.status = 'running' and s.claim_token = ${token} and s.lease_expires_at_ms > ${nowMs}
            and exists (select 1 from runs r where ${runForStep} and r.status = 'running' and r.expires_at_ms > ${nowMs})
            and exists (select 1 from step_attempts a where ${attemptForStep} and a.generation = s.generation and a.claim_token = ${token} and a.status = 'running')
          returning id
        `),
        prepare(sql`
          update step_attempts as a set status = ${waiting ? "awaiting_approval" : error ? "terminal_failure" : "succeeded"},
            finished_at_ms = s.updated_at_ms, error_code = ${error}
          from step_runs s where ${attemptForStep} and a.generation = s.generation and ${winner}
        `),
        prepare(sql`
          update runs as r set status = ${next ? "running" : effect.kind}, updated_at_ms = s.updated_at_ms,
            finished_at_ms = ${next || waiting ? sql`null` : sql`s.updated_at_ms`}, next_event_seq = r.next_event_seq + 1
          from step_runs s where ${runForStep} and ${winner}
        `),
        appendEvent(winner, event, crypto.randomUUID(), eventDetail),
        supersedePending(winner),
        ...dependent,
        clearMarker(winner),
      ]);
      return settled.results.length ? "settled" : "stale";
    },
  };
}
