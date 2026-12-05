import {
  type DraftRevision,
  type WorkflowRepository,
  type WorkspaceActor,
  workflowLimit,
  workflowVersionLimit,
} from "@flowops/core/workflows";
import { and, eq, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { auditEvents, workflows, workflowVersions, workspaces } from "./schema";
import { intakeOpen } from "./storage-intake";
import { canEditWorkspace, canReadWorkspace } from "./workspace-access";

const summaryColumns = {
  id: workflows.id,
  name: workflows.name,
  publishedVersionId: workflows.publishedVersionId,
};
const draftColumns = {
  ...summaryColumns,
  graph: workflows.graph,
  revision: workflows.revision,
};

const versionColumns = {
  id: workflowVersions.id,
  workflowId: workflowVersions.workflowId,
  number: workflowVersions.number,
  sourceRevision: workflowVersions.sourceRevision,
  graph: workflowVersions.graph,
  publishedAt: workflowVersions.publishedAt,
};

function editableDraft(actor: WorkspaceActor, workflowId: string) {
  return and(
    eq(workflows.id, workflowId),
    eq(workflows.workspaceId, actor.workspaceId),
    isNull(workflows.archivedAt),
    canEditWorkspace(actor),
  );
}

export function createD1WorkflowRepository(
  binding: Parameters<typeof drizzle>[0],
): WorkflowRepository {
  const db = drizzle(binding);

  function selectDraft(actor: WorkspaceActor, workflowId: string) {
    return db
      .select(draftColumns)
      .from(workflows)
      .where(editableDraft(actor, workflowId));
  }

  function selectPublication(actor: WorkspaceActor, command: DraftRevision) {
    return db
      .select({
        // D1 batches return rows by column name, so the two IDs need distinct names.
        draft: {
          ...draftColumns,
          id: sql<string>`${workflows.id}`.as("draft_id"),
        },
        version: versionColumns,
        intakeOpen: intakeOpen.as("intake_open"),
      })
      .from(workflows)
      .leftJoin(
        workflowVersions,
        and(
          eq(workflowVersions.workspaceId, workflows.workspaceId),
          eq(workflowVersions.workflowId, workflows.id),
          eq(workflowVersions.sourceRevision, command.expectedRevision),
        ),
      )
      .where(editableDraft(actor, command.workflowId));
  }

  function recordAudit(
    actor: WorkspaceActor,
    action: "workflow.created" | "workflow.published",
    workflowId: string,
    operationId: string,
    detail: string,
    now: number,
    guard: SQL | undefined,
  ) {
    return db.insert(auditEvents).select(
      db
        .select({
          id: sql`${crypto.randomUUID()}`.as("id"),
          workspaceId: workspaces.id,
          actorKind: sql`'user'`.as("actorKind"),
          actorId: sql`${actor.userId}`.as("actorId"),
          action: sql`${action}`.as("action"),
          resourceKind: sql`'workflow'`.as("resourceKind"),
          resourceId: sql`${workflowId}`.as("resourceId"),
          operationId: sql`${operationId}`.as("operationId"),
          detail: sql`${detail}`.as("detail"),
          occurredAt: sql`${now}`.as("occurredAt"),
        })
        .from(workspaces)
        .where(and(eq(workspaces.id, actor.workspaceId), guard)),
    );
  }

  return {
    async list(actor) {
      const member = canReadWorkspace(actor);
      const [[workspace], rows] = await db.batch([
        db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(and(eq(workspaces.id, actor.workspaceId), member)),
        db
          .select(summaryColumns)
          .from(workflows)
          .where(
            and(
              eq(workflows.workspaceId, actor.workspaceId),
              isNull(workflows.archivedAt),
              member,
              or(
                canEditWorkspace(actor),
                isNotNull(workflows.publishedVersionId),
              ),
            ),
          )
          .orderBy(workflows.name, workflows.id)
          .limit(workflowLimit),
      ]);
      return workspace ? rows : null;
    },
    async getPublished(actor, workflowId) {
      const [published] = await db
        .select(versionColumns)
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
          and(
            eq(workflows.id, workflowId),
            eq(workflows.workspaceId, actor.workspaceId),
            isNull(workflows.archivedAt),
            canReadWorkspace(actor),
          ),
        );
      return published ?? null;
    },
    async getDraft(actor, workflowId) {
      const [draft] = await selectDraft(actor, workflowId);
      return draft ?? null;
    },

    async createDraft(actor, command) {
      const token = crypto.randomUUID();
      const { id, name, graph, now } = command;
      const guardedWorkspace = and(
        eq(workspaces.id, actor.workspaceId),
        eq(workspaces.writeToken, token),
      );
      const [, , , , [draft], [workspace]] = await db.batch([
        db
          .update(workspaces)
          .set({ writeToken: token })
          .where(
            and(
              eq(workspaces.id, actor.workspaceId),
              canEditWorkspace(actor),
              intakeOpen,
              sql`(select count(*) from workflows where workspace_id = ${actor.workspaceId}) < ${workflowLimit}`,
            ),
          ),
        db.insert(workflows).select(
          db
            .select({
              id: sql`${id}`.as("id"),
              workspaceId: workspaces.id,
              name: sql`${name}`.as("name"),
              graph: sql`${JSON.stringify(graph)}`.as("graph"),
              revision: sql`1`.as("revision"),
              publishedVersionId: sql`null`.as("publishedVersionId"),
              createdAt: sql`${now}`.as("createdAt"),
              updatedAt: sql`${now}`.as("updatedAt"),
              archivedAt: sql`null`.as("archivedAt"),
              writeToken: sql`null`.as("writeToken"),
            })
            .from(workspaces)
            .where(guardedWorkspace),
        ),
        recordAudit(
          actor,
          "workflow.created",
          id,
          id,
          "{}",
          now,
          guardedWorkspace,
        ),
        db.update(workspaces).set({ writeToken: null }).where(guardedWorkspace),
        selectDraft(actor, id),
        db
          .select({ intakeOpen: intakeOpen.as("intake_open") })
          .from(workspaces)
          .where(
            and(eq(workspaces.id, actor.workspaceId), canEditWorkspace(actor)),
          ),
      ]);

      if (draft) return { kind: "created", draft };
      if (!workspace) return { kind: "not_found" };
      return workspace.intakeOpen
        ? { kind: "workflow_limit" }
        : { kind: "storage_paused" };
    },

    async saveDraft(actor, command) {
      const [[saved], [current]] = await db.batch([
        db
          .update(workflows)
          .set({
            graph: command.graph,
            revision: sql`${workflows.revision} + 1`,
            updatedAt: command.now,
          })
          .where(
            and(
              editableDraft(actor, command.workflowId),
              eq(workflows.revision, command.expectedRevision),
              intakeOpen,
            ),
          )
          .returning(draftColumns),
        db
          .select({ revision: workflows.revision })
          .from(workflows)
          .where(editableDraft(actor, command.workflowId)),
      ]);

      if (saved) return { kind: "saved", draft: saved };
      if (!current) return { kind: "not_found" };
      if (current.revision !== command.expectedRevision)
        return { kind: "stale_draft", currentRevision: current.revision };
      return { kind: "storage_paused" };
    },

    async getPublicationSource(actor, command) {
      const [source] = await selectPublication(actor, command);
      return source ?? null;
    },

    async publish(actor, command) {
      const { workspaceId, userId } = actor;
      const { workflowId, expectedRevision, versionId, now } = command;
      const token = crypto.randomUUID();
      const guardedWorkflow = and(
        eq(workflows.workspaceId, workspaceId),
        eq(workflows.id, workflowId),
        eq(workflows.writeToken, token),
      );

      // A zero-row claim is valid SQL. Each dependent write checks the winning token.
      const [, , , , , [source]] = await db.batch([
        db
          .update(workflows)
          .set({ writeToken: token })
          .where(
            and(
              editableDraft(actor, workflowId),
              eq(workflows.revision, expectedRevision),
              intakeOpen,
              sql`not exists (
              select 1 from workflow_versions where workspace_id = ${workspaceId}
                and workflow_id = ${workflowId} and source_draft_revision = ${expectedRevision}
            )`,
              sql`(select count(*) from workflow_versions where workspace_id = ${workspaceId}) < ${workflowVersionLimit}`,
            ),
          ),
        db.insert(workflowVersions).select(
          db
            .select({
              id: sql`${versionId}`.as("id"),
              workspaceId: workflows.workspaceId,
              workflowId: workflows.id,
              number:
                sql`coalesce((select version_number from workflow_versions where id = workflows.published_version_id), 0) + 1`.as(
                  "number",
                ),
              sourceRevision: workflows.revision,
              graph: workflows.graph,
              publishedBy: sql`${userId}`.as("publishedBy"),
              publishedAt: sql`${now}`.as("publishedAt"),
            })
            .from(workflows)
            .where(guardedWorkflow),
        ),
        db
          .update(workflows)
          .set({ publishedVersionId: versionId, updatedAt: now })
          .where(guardedWorkflow),
        recordAudit(
          actor,
          "workflow.published",
          workflowId,
          versionId,
          JSON.stringify({ versionId, sourceRevision: expectedRevision }),
          now,
          sql`exists (select 1 from workflows where ${guardedWorkflow})`,
        ),
        db.update(workflows).set({ writeToken: null }).where(guardedWorkflow),
        selectPublication(actor, command),
      ]);

      if (!source) return { kind: "not_found" };
      if (source.version) {
        return {
          kind: source.version.id === versionId ? "published" : "replayed",
          version: source.version,
        };
      }
      if (source.draft.revision !== expectedRevision) {
        return { kind: "stale_draft", currentRevision: source.draft.revision };
      }
      if (!source.intakeOpen) return { kind: "storage_paused" };
      return { kind: "version_limit" };
    },
  };
}
