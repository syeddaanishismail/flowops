import type { WorkflowGraph } from "@flowops/core/workflows";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  type SQLiteTableExtraConfigValue,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

export const users = sqliteTable("user", {
  id: text("id").primaryKey().notNull(),
  name: text("name").notNull(),
  email: text("email").notNull().unique("uq_user_email"),
  emailVerified: integer("email_verified", { mode: "boolean" })
    .notNull()
    .default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const workspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey().notNull(),
    name: text("name").notNull(),
    createdAt: integer("created_at_ms").notNull(),
    updatedAt: integer("updated_at_ms").notNull(),
    writeToken: text("write_token"),
  },
  (table) => [
    check("ck_workspaces_name", sql`length(trim(${table.name})) > 0`),
  ],
);

export const memberships = sqliteTable(
  "memberships",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role", { enum: ["owner", "editor", "viewer"] }).notNull(),
    createdAt: integer("created_at_ms").notNull(),
    updatedAt: integer("updated_at_ms").notNull(),
  },
  (table) => [
    primaryKey({
      name: "pk_memberships",
      columns: [table.workspaceId, table.userId],
    }),
    foreignKey({
      name: "fk_memberships_workspace",
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    foreignKey({
      name: "fk_memberships_user",
      columns: [table.userId],
      foreignColumns: [users.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "ck_memberships_role",
      sql`${table.role} in ('owner', 'editor', 'viewer')`,
    ),
    index("ix_memberships_user_workspace").on(table.userId, table.workspaceId),
    index("ix_memberships_workspace_role").on(table.workspaceId, table.role),
  ],
);

export const workflows = sqliteTable(
  "workflows",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    name: text("name").notNull(),
    graph: text("draft_graph_json", { mode: "json" })
      .$type<WorkflowGraph>()
      .notNull(),
    revision: integer("draft_revision").notNull().default(1),
    publishedVersionId: text("published_version_id"),
    createdAt: integer("created_at_ms").notNull(),
    updatedAt: integer("updated_at_ms").notNull(),
    archivedAt: integer("archived_at_ms"),
    writeToken: text("write_token"),
  },
  (table): SQLiteTableExtraConfigValue[] => [
    unique("uq_workflows_workspace_id").on(table.workspaceId, table.id),
    foreignKey({
      name: "fk_workflows_workspace",
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    foreignKey({
      name: "fk_workflows_published_version",
      columns: [table.workspaceId, table.id, table.publishedVersionId],
      foreignColumns: [
        workflowVersions.workspaceId,
        workflowVersions.workflowId,
        workflowVersions.id,
      ],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("ck_workflows_name", sql`length(trim(${table.name})) > 0`),
    check("ck_workflows_draft_revision", sql`${table.revision} >= 1`),
    check("ck_workflows_draft_graph", sql`json_valid(${table.graph})`),
    index("ix_workflows_workspace_updated")
      .on(
        table.workspaceId,
        sql`${table.updatedAt} desc`,
        sql`${table.id} desc`,
      )
      .where(sql`${table.archivedAt} is null`),
  ],
);

export const workflowVersions = sqliteTable(
  "workflow_versions",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    number: integer("version_number").notNull(),
    sourceRevision: integer("source_draft_revision").notNull(),
    graph: text("graph_json", { mode: "json" })
      .$type<WorkflowGraph>()
      .notNull(),
    publishedBy: text("published_by_user_id").notNull(),
    publishedAt: integer("published_at_ms").notNull(),
  },
  (table): SQLiteTableExtraConfigValue[] => [
    unique("uq_workflow_versions_workspace_workflow_id").on(
      table.workspaceId,
      table.workflowId,
      table.id,
    ),
    unique("uq_workflow_versions_number").on(
      table.workspaceId,
      table.workflowId,
      table.number,
    ),
    unique("uq_workflow_versions_revision").on(
      table.workspaceId,
      table.workflowId,
      table.sourceRevision,
    ),
    foreignKey({
      name: "fk_workflow_versions_workflow",
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("ck_workflow_versions_number", sql`${table.number} >= 1`),
    check("ck_workflow_versions_revision", sql`${table.sourceRevision} >= 1`),
    check("ck_workflow_versions_graph", sql`json_valid(${table.graph})`),
    index("ix_versions_prune_candidates").on(table.publishedAt, table.id),
  ],
);

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    actorKind: text("actor_kind", {
      enum: ["user", "api_key", "system"],
    }).notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id").notNull(),
    operationId: text("operation_id"),
    detail: text("detail_json", { mode: "json" }).notNull(),
    occurredAt: integer("occurred_at_ms").notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_audit_events_workspace",
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    unique("uq_audit_events_operation").on(
      table.workspaceId,
      table.operationId,
    ),
    check(
      "ck_audit_events_actor",
      sql`(${table.actorKind} in ('user', 'api_key') and ${table.actorId} is not null) or (${table.actorKind} = 'system' and ${table.actorId} is null)`,
    ),
    check("ck_audit_events_detail", sql`json_valid(${table.detail})`),
    index("ix_audit_workspace_history").on(
      table.workspaceId,
      sql`${table.occurredAt} desc`,
      sql`${table.id} desc`,
    ),
    index("ix_audit_retention").on(table.occurredAt, table.id),
  ],
);
