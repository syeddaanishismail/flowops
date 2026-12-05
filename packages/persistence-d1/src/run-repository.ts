import {
  type RunRepository,
  runAdmissionPolicy,
  type RunTrigger,
} from "@flowops/core/runs";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { nowMs } from "./clock";
import { hasRunCapacity } from "./run-capacity";
import { workflows, workflowVersions } from "./schema";
import {
  outbox,
  runEvents,
  runs,
  stepRuns,
  triggerReceipts,
} from "./schema/runs";
import { schedules, webhookEndpoints } from "./schema/triggers";
import { intakeOpen } from "./storage-intake";
import { canEditWorkspace } from "./workspace-access";

function scheduleScope(
  trigger: Extract<RunTrigger, { kind: "schedule" }>,
  workflowId: string,
) {
  return and(
    eq(schedules.workspaceId, trigger.workspaceId),
    eq(schedules.workflowId, workflowId),
    eq(schedules.id, trigger.scheduleId),
    eq(schedules.revision, trigger.revision),
    sql`${schedules.enabled} = 1`,
  );
}

function authorizedTrigger(trigger: RunTrigger, workflowId: string) {
  switch (trigger.kind) {
    case "manual":
      return canEditWorkspace(trigger);
    case "webhook": {
      const endpoint = and(
        eq(webhookEndpoints.workspaceId, trigger.workspaceId),
        eq(webhookEndpoints.workflowId, workflowId),
        eq(webhookEndpoints.id, trigger.endpointId),
        eq(webhookEndpoints.revision, trigger.revision),
        isNull(webhookEndpoints.revokedAt),
      );
      return sql`exists (select 1 from ${webhookEndpoints} where ${endpoint})`;
    }
    case "schedule":
      return sql`exists (select 1 from ${schedules} where ${scheduleScope(trigger, workflowId)})`;
  }
}

function workflowScope(trigger: RunTrigger, workflowId: string) {
  return and(
    eq(workflows.workspaceId, trigger.workspaceId),
    eq(workflows.id, workflowId),
    authorizedTrigger(trigger, workflowId),
  );
}

function triggerNamespace(trigger: RunTrigger) {
  switch (trigger.kind) {
    case "manual":
      return `manual:${trigger.userId}`;
    case "webhook":
      return `webhook:${trigger.endpointId}`;
    case "schedule":
      return `schedule:${trigger.scheduleId}`;
  }
}

export function createD1RunRepository(
  binding: Parameters<typeof drizzle>[0],
): RunRepository {
  const db = drizzle(binding);

  return {
    async getAdmissionSource(trigger, workflowId) {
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
          and(workflowScope(trigger, workflowId), isNull(workflows.archivedAt)),
        );
      return source ?? null;
    },

    async acceptRun(trigger, command) {
      const { workspaceId } = trigger;
      const {
        workflowId,
        runId,
        stepId,
        inputJson,
        source,
        triggerKey,
        requestFingerprint,
      } = command;
      const namespace = triggerNamespace(trigger);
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
      const occurrence =
        trigger.kind === "schedule"
          ? and(
              scheduleScope(trigger, workflowId),
              eq(schedules.nextDueAt, trigger.dueAt),
            )
          : undefined;
      const isCurrentOccurrence =
        trigger.kind === "schedule"
          ? sql<number>`exists (select 1 from ${schedules} where ${occurrence})`
          : sql<number>`1`;

      // A zero-row insert can mean replay or denial. Only the winning run authorizes dependent writes.
      const writes = [
        db.insert(runs).select(
          db
            .select({
              id: sql`${runId}`.as("id"),
              workspaceId: workflows.workspaceId,
              workflowId: workflows.id,
              workflowVersionId: workflows.publishedVersionId,
              triggerKind: sql`${trigger.kind}`.as("triggerKind"),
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
                workflowScope(trigger, workflowId),
                isCurrentOccurrence,
                isNull(workflows.archivedAt),
                source
                  ? eq(workflows.publishedVersionId, source.versionId)
                  : sql`0`,
                sql`not exists (select 1 from ${triggerReceipts} where ${receiptKey})`,
                intakeOpen,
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
      ] as const;
      const clear = db.update(runs).set({ writeToken: null }).where(winningRun);
      const readOutcome = db
        .select({
          archivedAt: workflows.archivedAt,
          publishedVersionId: workflows.publishedVersionId,
          requestFingerprint: triggerReceipts.requestFingerprint,
          isCurrentOccurrence: isCurrentOccurrence.as("is_current_occurrence"),
          intakeOpen: intakeOpen.as("intake_open"),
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
        .where(workflowScope(trigger, workflowId));
      const [outcome] =
        trigger.kind === "schedule"
          ? (
              await db.batch([
                ...writes,
                db
                  .update(schedules)
                  .set({ nextDueAt: trigger.nextDueAt, updatedAt: nowMs })
                  .where(
                    and(
                      occurrence,
                      sql`exists (select 1 from ${runs} where ${winningRun})`,
                    ),
                  ),
                clear,
                readOutcome,
              ])
            )[7]
          : (await db.batch([...writes, clear, readOutcome]))[6];

      if (!outcome) return { kind: "not_found" };
      if (outcome.run) {
        if (outcome.requestFingerprint !== requestFingerprint)
          return { kind: "idempotency_conflict" };
        return {
          kind: outcome.run.id === runId ? "accepted" : "replayed",
          run: outcome.run,
        };
      }
      if (!outcome.isCurrentOccurrence) return { kind: "not_found" };
      if (outcome.archivedAt !== null) return { kind: "workflow_archived" };
      if (!outcome.publishedVersionId) return { kind: "not_published" };
      if (outcome.publishedVersionId !== source?.versionId)
        return { kind: "version_conflict" };
      if (!outcome.intakeOpen) return { kind: "storage_paused" };
      return { kind: "quota_exceeded" };
    },
  };
}
