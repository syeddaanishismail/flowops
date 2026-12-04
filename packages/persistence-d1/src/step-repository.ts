import { executionPolicy } from "@flowops/core/dispatch";
import type { ClaimedStep, StepRepository } from "@flowops/core/execution";
import { type SQL, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import { nowMs } from "./clock";

interface ClaimRow {
  node_id: string;
  graph_json: string;
  input_json: string;
  claim_token: string | null;
  lease_valid: 0 | 1 | null;
  can_retry: 0 | 1;
}

const runForStep = sql`r.workspace_id = s.workspace_id and r.id = s.run_id`;
const attemptForStep = sql`
  a.workspace_id = s.workspace_id and a.run_id = s.run_id and a.step_run_id = s.id
  and a.generation = s.generation and a.attempt_number = s.attempt_count
`;
const dispatchForStep = sql`
  o.workspace_id = s.workspace_id and o.run_id = s.run_id and o.step_run_id = s.id and o.generation = s.generation
`;
const executableRun = sql`r.status in ('queued', 'running')`;
const dialect = new SQLiteAsyncDialect();

export function createD1StepRepository(
  binding: Parameters<typeof drizzle>[0],
): StepRepository {
  // Compile with Drizzle and bind each statement before passing it to the D1 batch.
  function prepare(statement: SQL) {
    const query = dialect.sqlToQuery(statement);
    return binding.prepare(query.sql).bind(...query.params);
  }

  function appendEvent(
    winner: SQL,
    kind: string,
    operationId: string,
    detail: SQL,
  ) {
    return prepare(sql`
      insert into run_events (workspace_id, run_id, seq, step_run_id, kind, operation_id, detail_json, occurred_at_ms)
      select s.workspace_id, s.run_id, r.next_event_seq - 1, s.id, ${kind}, ${operationId}, ${detail}, s.updated_at_ms
      from step_runs s join runs r on ${runForStep} where ${winner}
    `);
  }

  function clearMarker(winner: SQL) {
    return prepare(
      sql`update step_runs as s set write_token = null where ${winner}`,
    );
  }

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
              where e.workspace_id = s.workspace_id and e.run_id = s.run_id and e.kind = 'step_succeeded'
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
      const marker = crypto.randomUUID();
      const target = sql`s.id = ${job.stepId} and s.generation = ${job.generation}`;
      const winner = sql`${target} and s.write_token = ${marker}`;
      const next = effect.kind === "succeeded" ? effect.next : null;
      const output =
        effect.kind === "succeeded" ? JSON.stringify(effect.output) : null;
      const error = effect.kind === "failed" ? effect.code : null;
      const successor = next
        ? [
            prepare(sql`
          insert into step_runs (id, workspace_id, run_id, node_id, node_type, ready_at_ms, created_at_ms, updated_at_ms)
          select ${next.stepId}, s.workspace_id, s.run_id, ${next.nodeId}, ${next.nodeType},
            s.updated_at_ms, s.updated_at_ms, s.updated_at_ms from step_runs s where ${winner}
        `),
            prepare(sql`
          insert into outbox (workspace_id, run_id, step_run_id, generation, available_at_ms, created_at_ms)
          select s.workspace_id, s.run_id, ${next.stepId}, 1, s.updated_at_ms, s.updated_at_ms
          from step_runs s where ${winner}
        `),
          ]
        : [];
      const [settled] = await binding.batch<{ id: string }>([
        prepare(sql`
          update step_runs as s set status = ${effect.kind}, output_json = ${output}, failure_code = ${error},
            finished_at_ms = ${nowMs}, updated_at_ms = ${nowMs},
            claim_token = null, lease_expires_at_ms = null, write_token = ${marker}
          where ${target} and s.status = 'running' and s.claim_token = ${token} and s.lease_expires_at_ms > ${nowMs}
            and exists (select 1 from runs r where ${runForStep} and r.status = 'running' and r.expires_at_ms > ${nowMs})
            and exists (select 1 from step_attempts a where ${attemptForStep} and a.claim_token = ${token} and a.status = 'running')
          returning id
        `),
        prepare(sql`
          update step_attempts as a set status = ${error ? "terminal_failure" : "succeeded"},
            finished_at_ms = s.updated_at_ms, error_code = ${error}
          from step_runs s where ${attemptForStep} and ${winner}
        `),
        prepare(sql`
          update runs as r set status = ${next ? "running" : effect.kind}, updated_at_ms = s.updated_at_ms,
            finished_at_ms = ${next ? sql`null` : sql`s.updated_at_ms`}, next_event_seq = r.next_event_seq + 1
          from step_runs s where ${runForStep} and ${winner}
        `),
        appendEvent(
          winner,
          effect.kind === "succeeded" ? "step_succeeded" : "step_failed",
          crypto.randomUUID(),
          sql`json_object('generation', s.generation, 'attempt', s.attempt_count, 'failureCode', s.failure_code)`,
        ),
        prepare(sql`
          update outbox as o set superseded_at_ms = s.updated_at_ms, dispatch_token = null
          from step_runs s where ${dispatchForStep} and ${winner} and o.published_at_ms is null and o.superseded_at_ms is null
        `),
        ...successor,
        clearMarker(winner),
      ]);
      return settled.results.length ? "settled" : "stale";
    },
  };
}
