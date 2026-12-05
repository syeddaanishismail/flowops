import { type SQL, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";

export type D1Binding = Parameters<typeof drizzle>[0];

export const runForStep = sql`r.workspace_id = s.workspace_id and r.id = s.run_id`;
export const attemptForStep = sql`
  a.workspace_id = s.workspace_id and a.run_id = s.run_id and a.step_run_id = s.id
  and a.attempt_number = s.attempt_count
`;
export const dispatchForStep = sql`
  o.workspace_id = s.workspace_id and o.run_id = s.run_id and o.step_run_id = s.id
`;
export const executableRun = sql`r.status in ('queued', 'running')`;
export const activeRun = sql`r.status in ('queued', 'running', 'waiting_for_approval')`;
export const activeStep = sql`s.status in ('queued', 'running', 'waiting_for_approval')`;

const dialect = new SQLiteAsyncDialect();

export function createStepStatements(binding: D1Binding) {
  // Compile with Drizzle and bind each statement before passing it to D1.
  function prepare(statement: SQL) {
    const query = dialect.sqlToQuery(statement);
    return binding.prepare(query.sql).bind(...query.params);
  }

  return {
    prepare,
    enqueueSuccessor(
      winner: SQL,
      next: { stepId: string; nodeId: string; nodeType: string },
    ) {
      return [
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
      ];
    },
    appendEvent(
      winner: SQL,
      kind: string | SQL,
      operationId: string,
      detail: SQL,
    ) {
      return prepare(sql`
        insert into run_events (workspace_id, run_id, seq, step_run_id, kind, operation_id, detail_json, occurred_at_ms)
        select s.workspace_id, s.run_id, r.next_event_seq - 1, s.id, ${kind}, ${operationId}, ${detail}, s.updated_at_ms
        from step_runs s join runs r on ${runForStep} where ${winner}
      `);
    },
    supersedePending(winner: SQL) {
      return prepare(sql`
        update outbox as o set superseded_at_ms = s.updated_at_ms, dispatch_token = null
        from step_runs s where ${dispatchForStep} and ${winner}
          and o.published_at_ms is null and o.superseded_at_ms is null
      `);
    },
    enqueueCurrent(winner: SQL) {
      return prepare(sql`
        insert into outbox (workspace_id, run_id, step_run_id, generation, available_at_ms, created_at_ms)
        select s.workspace_id, s.run_id, s.id, s.generation, s.ready_at_ms, s.updated_at_ms
        from step_runs s where ${winner} and s.status = 'queued'
      `);
    },
    clearMarker(winner: SQL) {
      return prepare(
        sql`update step_runs as s set write_token = null where ${winner}`,
      );
    },
  };
}
