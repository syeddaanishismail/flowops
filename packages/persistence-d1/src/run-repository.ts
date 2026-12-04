import { type RunRepository, runAdmissionPolicy } from "@flowops/core/runs";
import type { WorkspaceActor } from "@flowops/core/workflows";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { workflows, workflowVersions } from "./schema";
import {
  activeStatus,
  outbox,
  runEvents,
  runs,
  stepRuns,
  triggerReceipts,
} from "./schema/runs";
import { canEditWorkspace } from "./workspace-access";

function workflowScope(actor: WorkspaceActor, workflowId: string) {
  return and(
    eq(workflows.workspaceId, actor.workspaceId),
    eq(workflows.id, workflowId),
    canEditWorkspace(actor),
  );
}

// SQLite's 'now' is constant throughout the guarded insert statement.
const nowMs = sql`cast(round(unixepoch('now', 'subsec') * 1000) as integer)`;
const utcDayStart = sql`unixepoch('now', 'start of day') * 1000`;
const utcDayEnd = sql`unixepoch('now', 'start of day', '+1 day') * 1000`;

function hasRunCapacity(workspaceId: string) {
  const workspace = eq(runs.workspaceId, workspaceId);
  const admittedToday = sql`${runs.acceptedAt} >= ${utcDayStart} and ${runs.acceptedAt} < ${utcDayEnd}`;
  const active = activeStatus(runs.status);
  return sql`
    (select count(*) from ${runs} where ${admittedToday} and ${workspace}) < ${runAdmissionPolicy.maxDailyPerWorkspace}
    and (select count(*) from ${runs} where ${admittedToday}) < ${runAdmissionPolicy.maxDailyAcrossDemo}
    and (select count(*) from ${runs} where ${active} and ${workspace}) < ${runAdmissionPolicy.maxActivePerWorkspace}
    and (select count(*) from ${runs} where ${active}) < ${runAdmissionPolicy.maxActiveAcrossDemo}
  `;
}

export function createD1RunRepository(
  binding: Parameters<typeof drizzle>[0],
): RunRepository {
  const db = drizzle(binding);

  return {
    async getAdmissionSource(actor, workflowId) {
      const [source] = await db
        .select({
          versionId: workflowVersions.id,
          graph: workflowVersions.graph,
        })
        .from(workflows)
        .innerJoin(
          workflowVersions,
          and(
            eq(workflowVersions.workspaceId, workflows.workspaceId),
            eq(workflowVersions.workflowId, workflows.id),
            eq(workflowVersions.id, workflows.publishedVersionId),
          ),
        )
        .where(
          and(workflowScope(actor, workflowId), isNull(workflows.archivedAt)),
        );
      return source ?? null;
    },

    async acceptRun(actor, command) {
      const { workspaceId, userId } = actor;
      const {
        workflowId,
        runId,
        stepId,
        inputJson,
        source,
        triggerKey,
        requestFingerprint,
      } = command;
      const namespace = `manual:${userId}`;
      const receiptKey = and(
        eq(triggerReceipts.workspaceId, workspaceId),
        eq(triggerReceipts.workflowId, workflowId),
        eq(triggerReceipts.triggerNamespace, namespace),
        eq(triggerReceipts.triggerKey, triggerKey),
      );
      const token = crypto.randomUUID();
      const winningRun = and(
        eq(runs.workspaceId, workspaceId),
        eq(runs.id, runId),
        eq(runs.writeToken, token),
      );

      // A zero-row insert can mean replay or denial. Only the winning run authorizes dependent writes.
      const [, , , , , , [outcome]] = await db.batch([
        db.insert(runs).select(
          db
            .select({
              id: sql`${runId}`.as("id"),
              workspaceId: workflows.workspaceId,
              workflowId: workflows.id,
              workflowVersionId: workflows.publishedVersionId,
              triggerKind: sql`'manual'`.as("triggerKind"),
              status: sql`'queued'`.as("status"),
              input: sql`${inputJson}`.as("input"),
              acceptedAt: nowMs.as("acceptedAt"),
              expiresAt: sql`${nowMs} + ${runAdmissionPolicy.lifetimeMs}`.as(
                "expiresAt",
              ),
              firstStartedAt: sql`null`.as("firstStartedAt"),
              finishedAt: sql`null`.as("finishedAt"),
              updatedAt: nowMs.as("updatedAt"),
              nextEventSeq: sql`2`.as("nextEventSeq"),
              manualRetryUsed: sql`0`.as("manualRetryUsed"),
              writeToken: sql`${token}`.as("writeToken"),
            })
            .from(workflows)
            .where(
              and(
                workflowScope(actor, workflowId),
                isNull(workflows.archivedAt),
                source
                  ? eq(workflows.publishedVersionId, source.versionId)
                  : sql`0`,
                sql`not exists (select 1 from ${triggerReceipts} where ${receiptKey})`,
                hasRunCapacity(workspaceId),
              ),
            ),
        ),
        db.insert(triggerReceipts).select(
          db
            .select({
              workspaceId: runs.workspaceId,
              workflowId: runs.workflowId,
              triggerNamespace: sql`${namespace}`.as("triggerNamespace"),
              triggerKey: sql`${triggerKey}`.as("triggerKey"),
              requestFingerprint: sql`${requestFingerprint}`.as(
                "requestFingerprint",
              ),
              runId: runs.id,
              acceptedAt: runs.acceptedAt,
            })
            .from(runs)
            .where(winningRun),
        ),
        db.insert(stepRuns).select(
          db
            .select({
              id: sql`${stepId}`.as("id"),
              workspaceId: runs.workspaceId,
              runId: runs.id,
              nodeId: sql`${source?.entry.id ?? null}`.as("nodeId"),
              nodeType: sql`${source?.entry.type ?? null}`.as("nodeType"),
              status: sql`'queued'`.as("status"),
              generation: sql`1`.as("generation"),
              readyAt: runs.acceptedAt,
              deliveryDeadline: sql`null`.as("deliveryDeadline"),
              claimToken: sql`null`.as("claimToken"),
              leaseExpiresAt: sql`null`.as("leaseExpiresAt"),
              attemptCount: sql`0`.as("attemptCount"),
              retryCycleBase: sql`0`.as("retryCycleBase"),
              unclaimedRecoveryCount: sql`0`.as("unclaimedRecoveryCount"),
              output: sql`null`.as("output"),
              failureCode: sql`null`.as("failureCode"),
              createdAt: runs.acceptedAt,
              updatedAt: runs.acceptedAt,
              finishedAt: sql`null`.as("finishedAt"),
              writeToken: sql`null`.as("writeToken"),
            })
            .from(runs)
            .where(winningRun),
        ),
        db.insert(runEvents).select(
          db
            .select({
              workspaceId: runs.workspaceId,
              runId: runs.id,
              seq: sql`${runs.nextEventSeq} - 1`.as("seq"),
              stepRunId: sql`${stepId}`.as("stepRunId"),
              kind: sql`'run_accepted'`.as("kind"),
              operationId: runs.id,
              detail: sql`'{}'`.as("detail"),
              occurredAt: runs.acceptedAt,
            })
            .from(runs)
            .where(winningRun),
        ),
        db.insert(outbox).select(
          db
            .select({
              workspaceId: runs.workspaceId,
              runId: runs.id,
              stepRunId: sql`${stepId}`.as("stepRunId"),
              generation: sql`1`.as("generation"),
              availableAt: runs.acceptedAt,
              dispatchToken: sql`null`.as("dispatchToken"),
              sendAttemptCount: sql`0`.as("sendAttemptCount"),
              lastErrorCode: sql`null`.as("lastErrorCode"),
              createdAt: runs.acceptedAt,
              publishedAt: sql`null`.as("publishedAt"),
              supersededAt: sql`null`.as("supersededAt"),
            })
            .from(runs)
            .where(winningRun),
        ),
        db.update(runs).set({ writeToken: null }).where(winningRun),
        db
          .select({
            archivedAt: workflows.archivedAt,
            publishedVersionId: workflows.publishedVersionId,
            requestFingerprint: triggerReceipts.requestFingerprint,
            run: {
              id: runs.id,
              workflowVersionId: runs.workflowVersionId,
              acceptedAt: runs.acceptedAt,
              expiresAt: runs.expiresAt,
            },
          })
          .from(workflows)
          .leftJoin(triggerReceipts, receiptKey)
          .leftJoin(
            runs,
            and(
              eq(runs.workspaceId, triggerReceipts.workspaceId),
              eq(runs.workflowId, triggerReceipts.workflowId),
              eq(runs.id, triggerReceipts.runId),
            ),
          )
          .where(workflowScope(actor, workflowId)),
      ]);

      if (!outcome) return { kind: "not_found" };
      if (outcome.run) {
        if (outcome.requestFingerprint !== requestFingerprint)
          return { kind: "idempotency_conflict" };
        return {
          kind: outcome.run.id === runId ? "accepted" : "replayed",
          run: outcome.run,
        };
      }
      if (outcome.archivedAt !== null) return { kind: "workflow_archived" };
      if (!outcome.publishedVersionId) return { kind: "not_published" };
      if (outcome.publishedVersionId !== source?.versionId)
        return { kind: "version_conflict" };
      return { kind: "quota_exceeded" };
    },
  };
}
