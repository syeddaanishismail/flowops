import type { TriggerRepository } from "@flowops/core/triggers";
import type { WorkspaceActor } from "@flowops/core/workflows";
import { and, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { nowMs } from "./clock";
import { hasRunCapacity } from "./run-capacity";
import { auditEvents, workflows } from "./schema";
import { schedules, webhookEndpoints } from "./schema/triggers";
import { canOwnWorkspace } from "./workspace-access";

export function createD1TriggerRepository(
  binding: Parameters<typeof drizzle>[0],
): TriggerRepository {
  const db = drizzle(binding);

  function settingsQueries(actor: WorkspaceActor, workflowId: string) {
    const owner = canOwnWorkspace(actor);
    const ownedWorkflow = and(
      eq(workflows.workspaceId, actor.workspaceId),
      eq(workflows.id, workflowId),
      isNull(workflows.archivedAt),
      isNotNull(workflows.publishedVersionId),
      owner,
    );
    return [
      db.select({ id: workflows.id }).from(workflows).where(ownedWorkflow),
      db
        .select({
          id: webhookEndpoints.id,
          revision: webhookEndpoints.revision,
          revokedAt: webhookEndpoints.revokedAt,
        })
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.workspaceId, actor.workspaceId),
            eq(webhookEndpoints.workflowId, workflowId),
            owner,
          ),
        ),
      db
        .select({
          id: schedules.id,
          revision: schedules.revision,
          expression: schedules.expression,
          enabled: schedules.enabled,
          nextDueAt: schedules.nextDueAt,
          input: schedules.input,
        })
        .from(schedules)
        .where(
          and(
            eq(schedules.workspaceId, actor.workspaceId),
            eq(schedules.workflowId, workflowId),
            owner,
          ),
        ),
    ] as const;
  }

  return {
    async getSettings(actor, workflowId) {
      const [[workflow], [webhook], [schedule]] = await db.batch([
        ...settingsQueries(actor, workflowId),
      ]);
      return workflow
        ? { webhook: webhook ?? null, schedule: schedule ?? null }
        : null;
    },

    async changeSettings(actor, workflowId, change) {
      const workspaceId = actor.workspaceId;
      const marker = crypto.randomUUID();
      const rowId = crypto.randomUUID();
      const nextRevision = change.expectedRevision + 1;
      const webhook = and(
        eq(webhookEndpoints.workspaceId, workspaceId),
        eq(webhookEndpoints.workflowId, workflowId),
      );
      const schedule = and(
        eq(schedules.workspaceId, workspaceId),
        eq(schedules.workflowId, workflowId),
      );
      const revision =
        change.kind === "save_schedule"
          ? sql`select ${schedules.revision} from ${schedules} where ${schedule}`
          : sql`select ${webhookEndpoints.revision} from ${webhookEndpoints} where ${webhook}`;
      const workflow = and(
        eq(workflows.workspaceId, workspaceId),
        eq(workflows.id, workflowId),
      );
      const winner = and(workflow, eq(workflows.writeToken, marker));
      const winningWorkflow = sql`exists (select 1 from ${workflows} where ${winner})`;
      const claim = db
        .update(workflows)
        .set({ writeToken: marker })
        .where(
          and(
            workflow,
            canOwnWorkspace(actor),
            isNotNull(workflows.publishedVersionId),
            isNull(workflows.archivedAt),
            sql`coalesce((${revision}), 0) = ${change.expectedRevision}`,
            change.kind === "revoke_webhook"
              ? sql`exists (select 1 from ${webhookEndpoints} where ${webhook} and ${webhookEndpoints.revokedAt} is null)`
              : undefined,
          ),
        );
      const write = (() => {
        switch (change.kind) {
          case "issue_webhook":
            return db
              .insert(webhookEndpoints)
              .select(
                db
                  .select({
                    id: sql`${rowId}`.as("id"),
                    workspaceId: workflows.workspaceId,
                    workflowId: workflows.id,
                    secretEnvelope: sql`${change.secretEnvelope}`.as(
                      "secretEnvelope",
                    ),
                    secretKeyVersion: sql`1`.as("secretKeyVersion"),
                    revision: sql`${nextRevision}`.as("revision"),
                    createdAt: nowMs.as("createdAt"),
                    updatedAt: nowMs.as("updatedAt"),
                    revokedAt: sql`null`.as("revokedAt"),
                  })
                  .from(workflows)
                  .where(winner),
              )
              .onConflictDoUpdate({
                target: [
                  webhookEndpoints.workspaceId,
                  webhookEndpoints.workflowId,
                ],
                set: {
                  secretEnvelope: change.secretEnvelope,
                  secretKeyVersion: 1,
                  revokedAt: null,
                  revision: nextRevision,
                  updatedAt: nowMs,
                },
              });
          case "revoke_webhook":
            return db
              .update(webhookEndpoints)
              .set({
                revokedAt: nowMs,
                updatedAt: nowMs,
                revision: nextRevision,
                secretEnvelope: "",
              })
              .where(and(webhook, winningWorkflow));
          case "save_schedule": {
            const enabled = change.nextDueAt !== null;
            return db
              .insert(schedules)
              .select(
                db
                  .select({
                    id: sql`${rowId}`.as("id"),
                    workspaceId: workflows.workspaceId,
                    workflowId: workflows.id,
                    expression: sql`${change.expression}`.as("expression"),
                    enabled: sql`${Number(enabled)}`.as("enabled"),
                    nextDueAt: sql`${change.nextDueAt}`.as("nextDueAt"),
                    input: sql`${change.inputJson}`.as("input"),
                    revision: sql`${nextRevision}`.as("revision"),
                    createdAt: nowMs.as("createdAt"),
                    updatedAt: nowMs.as("updatedAt"),
                  })
                  .from(workflows)
                  .where(winner),
              )
              .onConflictDoUpdate({
                target: [schedules.workspaceId, schedules.workflowId],
                set: {
                  expression: change.expression,
                  enabled,
                  nextDueAt: change.nextDueAt,
                  input: sql`${change.inputJson}`,
                  revision: nextRevision,
                  updatedAt: nowMs,
                },
              });
          }
        }
      })();
      const audit = db.insert(auditEvents).select(
        db
          .select({
            id: sql`${crypto.randomUUID()}`.as("id"),
            workspaceId: workflows.workspaceId,
            actorKind: sql`'user'`.as("actorKind"),
            actorId: sql`${actor.userId}`.as("actorId"),
            action: sql`${`trigger.${change.kind}`}`.as("action"),
            resourceKind: sql`'workflow'`.as("resourceKind"),
            resourceId: workflows.id,
            operationId: sql`${marker}`.as("operationId"),
            detail: sql`json_object('revision', ${nextRevision})`.as("detail"),
            occurredAt: nowMs.as("occurredAt"),
          })
          .from(workflows)
          .where(winner),
      );
      const [claimed, , , , [visible], [savedWebhook], [savedSchedule]] =
        await db.batch([
          claim,
          write,
          audit,
          db.update(workflows).set({ writeToken: null }).where(winner),
          ...settingsQueries(actor, workflowId),
        ]);
      if (!visible) return { kind: "not_found" };
      if (!claimed.meta.changes) return { kind: "stale" };
      return {
        kind: "saved",
        settings: {
          webhook: savedWebhook ?? null,
          schedule: savedSchedule ?? null,
        },
      };
    },

    async getWebhookCredential(endpointId) {
      const [endpoint] = await db
        .select({
          workspaceId: webhookEndpoints.workspaceId,
          workflowId: webhookEndpoints.workflowId,
          revision: webhookEndpoints.revision,
          secretEnvelope: webhookEndpoints.secretEnvelope,
          secretKeyVersion: webhookEndpoints.secretKeyVersion,
        })
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.id, endpointId),
            isNull(webhookEndpoints.revokedAt),
          ),
        );
      return endpoint ?? null;
    },

    listDueSchedules(now) {
      return db
        .select({
          id: schedules.id,
          workspaceId: schedules.workspaceId,
          workflowId: schedules.workflowId,
          revision: schedules.revision,
          expression: schedules.expression,
          dueAt: sql<number>`${schedules.nextDueAt}`,
          input: schedules.input,
        })
        .from(schedules)
        .innerJoin(
          workflows,
          and(
            eq(workflows.workspaceId, schedules.workspaceId),
            eq(workflows.id, schedules.workflowId),
          ),
        )
        .where(
          and(
            sql`${schedules.enabled} = 1`,
            lte(schedules.nextDueAt, now),
            isNull(workflows.archivedAt),
            isNotNull(workflows.publishedVersionId),
            hasRunCapacity(sql<string>`${schedules.workspaceId}`),
          ),
        )
        .orderBy(schedules.nextDueAt, schedules.id)
        .limit(5);
    },
  };
}
