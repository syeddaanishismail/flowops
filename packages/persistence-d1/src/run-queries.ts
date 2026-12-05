import { executionPolicy } from "@flowops/core/execution-policy";
import { manualRetryFailureCodes } from "@flowops/core/recovery";
import type { RunQueries } from "@flowops/core/run-queries";
import type { WorkspaceActor } from "@flowops/core/workflows";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { workflows, workflowVersions, workspaces } from "./schema";
import { approvalRequests, invoices } from "./schema/invoice-review";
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
    async listRuns(actor, { before, limit }) {
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50 ||
        (before &&
          (!Number.isSafeInteger(before.acceptedAt) || before.acceptedAt < 0))
      ) {
        throw new RangeError("Invalid run history cursor or page size");
      }
      const member = canReadWorkspace(actor);
      const [[workspace], rows] = await db.batch([
        db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(and(eq(workspaces.id, actor.workspaceId), member)),
        db
          .select({
            id: runs.id,
            workflowId: runs.workflowId,
            workflowName: workflows.name,
            versionNumber: workflowVersions.number,
            triggerKind: runs.triggerKind,
            status: runs.status,
            acceptedAt: runs.acceptedAt,
          })
          .from(runs)
          .innerJoin(
            workflows,
            and(
              eq(workflows.workspaceId, runs.workspaceId),
              eq(workflows.id, runs.workflowId),
            ),
          )
          .innerJoin(
            workflowVersions,
            and(
              eq(workflowVersions.workspaceId, runs.workspaceId),
              eq(workflowVersions.workflowId, runs.workflowId),
              eq(workflowVersions.id, runs.workflowVersionId),
            ),
          )
          .where(
            and(
              eq(runs.workspaceId, actor.workspaceId),
              member,
              before &&
                sql`(${runs.acceptedAt}, ${runs.id}) < (${before.acceptedAt}, ${before.id})`,
            ),
          )
          .orderBy(desc(runs.acceptedAt), desc(runs.id))
          .limit(limit + 1),
      ]);
      if (!workspace) return null;
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        runs: page,
        nextCursor:
          rows.length > limit && last
            ? { acceptedAt: last.acceptedAt, id: last.id }
            : null,
      };
    },
    async getRun(actor, runId) {
      const scope = visibleRun(actor, runId);
      const [[run], steps, storedInvoices, approvals] = await db.batch([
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
            manualRetryUsed: runs.manualRetryUsed,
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
        db
          .select({
            id: invoices.id,
            stepRunId: invoices.stepRunId,
            invoiceNumber: invoices.invoiceNumber,
            vendor: invoices.vendor,
            currencyCode: invoices.currencyCode,
            amountMinor: invoices.amountMinor,
            invoiceDate: invoices.invoiceDate,
            createdAt: invoices.createdAt,
          })
          .from(invoices)
          .innerJoin(
            runs,
            and(
              eq(runs.workspaceId, invoices.workspaceId),
              eq(runs.id, invoices.runId),
            ),
          )
          .where(scope)
          .orderBy(invoices.createdAt, invoices.id),
        db
          .select({
            id: approvalRequests.id,
            stepRunId: approvalRequests.stepRunId,
            status: approvalRequests.status,
            reason: approvalRequests.reason,
            expiresAt: approvalRequests.expiresAt,
            decidedAt: approvalRequests.decidedAt,
          })
          .from(approvalRequests)
          .innerJoin(
            runs,
            and(
              eq(runs.workspaceId, approvalRequests.workspaceId),
              eq(runs.id, approvalRequests.runId),
            ),
          )
          .where(scope)
          .orderBy(approvalRequests.createdAt, approvalRequests.id),
      ]);
      if (!run) return null;
      const { manualRetryUsed, ...details } = run;
      const retryEligible =
        run.status === "failed" &&
        !manualRetryUsed &&
        run.expiresAt >= Date.now() + executionPolicy.minRunTimeRemainingMs &&
        steps.some(
          (step) =>
            step.status === "failed" &&
            manualRetryFailureCodes.some((code) => code === step.failureCode),
        );
      return {
        ...details,
        steps,
        retryEligible,
        invoices: storedInvoices,
        approvals,
      };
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
