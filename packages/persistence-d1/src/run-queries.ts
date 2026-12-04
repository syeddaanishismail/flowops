import type { RunQueries } from "@flowops/core/run-queries";
import type { WorkspaceActor } from "@flowops/core/workflows";
import { and, eq, gt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { runEvents, runs, stepRuns } from "./schema/runs";
import { canReadWorkspace } from "./workspace-access";

function visibleRun(actor: WorkspaceActor, runId: string) {
  return and(
    eq(runs.workspaceId, actor.workspaceId),
    eq(runs.id, runId),
    canReadWorkspace(actor),
  );
}

export function createD1RunQueries(
  binding: Parameters<typeof drizzle>[0],
): RunQueries {
  const db = drizzle(binding);
  return {
    async getRun(actor, runId) {
      const scope = visibleRun(actor, runId);
      const [[run], steps] = await db.batch([
        db
          .select({
            id: runs.id,
            workflowId: runs.workflowId,
            workflowVersionId: runs.workflowVersionId,
            status: runs.status,
            acceptedAt: runs.acceptedAt,
            expiresAt: runs.expiresAt,
            firstStartedAt: runs.firstStartedAt,
            finishedAt: runs.finishedAt,
          })
          .from(runs)
          .where(scope),
        db
          .select({
            id: stepRuns.id,
            nodeId: stepRuns.nodeId,
            nodeType: stepRuns.nodeType,
            status: stepRuns.status,
            output: stepRuns.output,
            failureCode: stepRuns.failureCode,
            finishedAt: stepRuns.finishedAt,
          })
          .from(stepRuns)
          .innerJoin(
            runs,
            and(
              eq(runs.workspaceId, stepRuns.workspaceId),
              eq(runs.id, stepRuns.runId),
            ),
          )
          .where(scope)
          .orderBy(
            sql`coalesce((
            select min(e.seq) from run_events e
            where e.workspace_id = step_runs.workspace_id and e.run_id = step_runs.run_id
              and e.step_run_id = step_runs.id and e.kind = 'step_claimed'
          ), runs.next_event_seq)`,
            stepRuns.id,
          ),
      ]);
      return run ? { ...run, steps } : null;
    },

    async listEvents(actor, { runId, after = 0, limit = 50 }) {
      if (
        !Number.isSafeInteger(after) ||
        after < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100
      ) {
        throw new RangeError("Invalid run event cursor or page size");
      }
      const scope = visibleRun(actor, runId);
      const [[run], rows] = await db.batch([
        db.select({ id: runs.id }).from(runs).where(scope),
        db
          .select({
            seq: runEvents.seq,
            kind: runEvents.kind,
            stepRunId: runEvents.stepRunId,
            detail: runEvents.detail,
            occurredAt: runEvents.occurredAt,
          })
          .from(runEvents)
          .innerJoin(
            runs,
            and(
              eq(runs.workspaceId, runEvents.workspaceId),
              eq(runs.id, runEvents.runId),
            ),
          )
          .where(and(scope, gt(runEvents.seq, after)))
          .orderBy(runEvents.seq)
          .limit(limit + 1),
      ]);
      if (!run) return null;
      const events = rows.slice(0, limit);
      return {
        events,
        nextCursor: events.at(-1)?.seq ?? after,
        hasMore: rows.length > limit,
      };
    },
  };
}
