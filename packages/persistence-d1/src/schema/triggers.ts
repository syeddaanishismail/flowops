import type { JsonValue } from "@flowops/core/execution";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";
import { workflows } from "./index";

export const webhookEndpoints = sqliteTable(
  "webhook_endpoints",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    secretEnvelope: text("secret_envelope").notNull(),
    secretKeyVersion: integer("secret_key_version").notNull().default(1),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at_ms").notNull(),
    updatedAt: integer("updated_at_ms").notNull(),
    revokedAt: integer("revoked_at_ms"),
  },
  (table) => [
    unique("uq_webhooks_workflow").on(table.workspaceId, table.workflowId),
    foreignKey({
      name: "fk_webhooks_workflow",
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("ck_webhooks_revision", sql`${table.revision} >= 1`),
    check("ck_webhooks_key_version", sql`${table.secretKeyVersion} >= 1`),
  ],
);

export const schedules = sqliteTable(
  "schedules",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    expression: text("cron_expression").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    nextDueAt: integer("next_due_at_ms"),
    input: text("input_json", { mode: "json" }).$type<JsonValue>().notNull(),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at_ms").notNull(),
    updatedAt: integer("updated_at_ms").notNull(),
  },
  (table) => [
    unique("uq_schedules_workflow").on(table.workspaceId, table.workflowId),
    foreignKey({
      name: "fk_schedules_workflow",
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("ck_schedules_revision", sql`${table.revision} >= 1`),
    check("ck_schedules_input", sql`json_valid(${table.input})`),
    check(
      "ck_schedules_enabled_due",
      sql`(${table.enabled} = 1 and ${table.nextDueAt} is not null)
    or (${table.enabled} = 0 and ${table.nextDueAt} is null)`,
    ),
    index("ix_schedules_due")
      .on(table.nextDueAt, table.id)
      .where(sql`${table.enabled} = 1`),
  ],
);
