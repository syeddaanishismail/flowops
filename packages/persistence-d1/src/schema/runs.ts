import type { JsonValue } from "@flowops/core/execution";
import { sql, type SQLWrapper } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { workflowVersions } from "./index";

const executionStatuses = [
  "queued",
  "running",
  "waiting_for_approval",
  "succeeded",
  "failed",
  "rejected",
] as const;

export function activeStatus(status: SQLWrapper) {
  return sql`${status} in ('queued', 'running', 'waiting_for_approval')`;
}

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    workflowVersionId: text("workflow_version_id").notNull(),
    triggerKind: text("trigger_kind", {
      enum: ["manual", "api", "webhook", "schedule"],
    }).notNull(),
    status: text("status", { enum: executionStatuses })
      .notNull()
      .default("queued"),
    input: text("input_json", { mode: "json" }).$type<JsonValue>().notNull(),
    acceptedAt: integer("accepted_at_ms").notNull(),
    expiresAt: integer("expires_at_ms").notNull(),
    firstStartedAt: integer("first_started_at_ms"),
    finishedAt: integer("finished_at_ms"),
    updatedAt: integer("updated_at_ms").notNull(),
    nextEventSeq: integer("next_event_seq").notNull().default(1),
    manualRetryUsed: integer("manual_retry_used", { mode: "boolean" })
      .notNull()
      .default(false),
    writeToken: text("write_token"),
  },
  (table) => [
    unique("uq_runs_workspace_id").on(table.workspaceId, table.id),
    unique("uq_runs_workspace_workflow_id").on(
      table.workspaceId,
      table.workflowId,
      table.id,
    ),
    foreignKey({
      name: "fk_runs_version",
      columns: [table.workspaceId, table.workflowId, table.workflowVersionId],
      foreignColumns: [
        workflowVersions.workspaceId,
        workflowVersions.workflowId,
        workflowVersions.id,
      ],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "ck_runs_trigger_kind",
      sql`${table.triggerKind} in ('manual', 'api', 'webhook', 'schedule')`,
    ),
    check(
      "ck_runs_status",
      sql`${activeStatus(table.status)} or ${table.status} in ('succeeded', 'failed', 'rejected')`,
    ),
    check("ck_runs_input", sql`json_valid(${table.input})`),
    check("ck_runs_expiry", sql`${table.expiresAt} > ${table.acceptedAt}`),
    check(
      "ck_runs_started",
      sql`${table.firstStartedAt} is null or ${table.firstStartedAt} >= ${table.acceptedAt}`,
    ),
    check(
      "ck_runs_finished",
      sql`
      (${activeStatus(table.status)}) = (${table.finishedAt} is null)
      and (${table.finishedAt} is null or ${table.finishedAt} >= coalesce(${table.firstStartedAt}, ${table.acceptedAt}))
    `,
    ),
    check("ck_runs_event_seq", sql`${table.nextEventSeq} >= 1`),
    check("ck_runs_manual_retry_used", sql`${table.manualRetryUsed} in (0, 1)`),
    index("ix_runs_workspace_history").on(
      table.workspaceId,
      sql`${table.acceptedAt} desc`,
      sql`${table.id} desc`,
    ),
    index("ix_runs_workflow_history").on(
      table.workspaceId,
      table.workflowId,
      sql`${table.acceptedAt} desc`,
      sql`${table.id} desc`,
    ),
    index("ix_runs_workflow_version").on(
      table.workspaceId,
      table.workflowId,
      table.workflowVersionId,
    ),
    index("ix_runs_finished")
      .on(table.finishedAt, table.id)
      .where(sql`${table.finishedAt} is not null`),
    index("ix_runs_admitted").on(table.acceptedAt, table.id),
    index("ix_runs_active_deadline")
      .on(table.expiresAt, table.id)
      .where(activeStatus(table.status)),
    index("ix_runs_workspace_active")
      .on(table.workspaceId, table.id)
      .where(activeStatus(table.status)),
  ],
);

export const triggerReceipts = sqliteTable(
  "trigger_receipts",
  {
    workspaceId: text("workspace_id").notNull(),
    workflowId: text("workflow_id").notNull(),
    triggerNamespace: text("trigger_namespace").notNull(),
    triggerKey: text("trigger_key").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    runId: text("run_id").notNull(),
    acceptedAt: integer("accepted_at_ms").notNull(),
  },
  (table) => [
    primaryKey({
      name: "pk_trigger_receipts",
      columns: [
        table.workspaceId,
        table.workflowId,
        table.triggerNamespace,
        table.triggerKey,
      ],
    }),
    unique("uq_trigger_receipts_run").on(
      table.workspaceId,
      table.workflowId,
      table.runId,
    ),
    foreignKey({
      name: "fk_trigger_receipts_run",
      columns: [table.workspaceId, table.workflowId, table.runId],
      foreignColumns: [runs.workspaceId, runs.workflowId, runs.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
  ],
);

export const stepRuns = sqliteTable(
  "step_runs",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    nodeId: text("node_id").notNull(),
    nodeType: text("node_type").notNull(),
    status: text("status", { enum: executionStatuses })
      .notNull()
      .default("queued"),
    generation: integer("generation").notNull().default(1),
    readyAt: integer("ready_at_ms").notNull(),
    deliveryDeadline: integer("delivery_deadline_at_ms"),
    claimToken: text("claim_token"),
    leaseExpiresAt: integer("lease_expires_at_ms"),
    attemptCount: integer("attempt_count").notNull().default(0),
    retryCycleBase: integer("retry_cycle_base").notNull().default(0),
    unclaimedRecoveryCount: integer("unclaimed_recovery_count")
      .notNull()
      .default(0),
    output: text("output_json", { mode: "json" }).$type<JsonValue>(),
    failureCode: text("failure_code"),
    createdAt: integer("created_at_ms").notNull(),
    updatedAt: integer("updated_at_ms").notNull(),
    finishedAt: integer("finished_at_ms"),
    writeToken: text("write_token"),
  },
  (table) => [
    unique("uq_step_runs_run_id").on(table.workspaceId, table.runId, table.id),
    unique("uq_step_runs_node").on(
      table.workspaceId,
      table.runId,
      table.nodeId,
    ),
    foreignKey({
      name: "fk_step_runs_run",
      columns: [table.workspaceId, table.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "ck_step_runs_status",
      sql`${activeStatus(table.status)} or ${table.status} in ('succeeded', 'failed', 'rejected')`,
    ),
    check("ck_step_runs_generation", sql`${table.generation} >= 1`),
    check(
      "ck_step_runs_counts",
      sql`${table.retryCycleBase} >= 0 and ${table.attemptCount} >= ${table.retryCycleBase} and ${table.unclaimedRecoveryCount} >= 0`,
    ),
    check(
      "ck_step_runs_claim",
      sql`
      (${table.status} = 'running') = (${table.claimToken} is not null)
      and (${table.status} = 'running') = (${table.leaseExpiresAt} is not null)
    `,
    ),
    check(
      "ck_step_runs_delivery",
      sql`${table.status} = 'queued' or ${table.deliveryDeadline} is null`,
    ),
    check(
      "ck_step_runs_finished",
      sql`
      (${activeStatus(table.status)}) = (${table.finishedAt} is null)
      and (${table.finishedAt} is null or ${table.finishedAt} >= ${table.createdAt})
    `,
    ),
    check(
      "ck_step_runs_failure",
      sql`${table.status} <> 'failed' or ${table.failureCode} is not null`,
    ),
    check(
      "ck_step_runs_output",
      sql`${table.output} is null or json_valid(${table.output})`,
    ),
    uniqueIndex("ux_steps_active_run")
      .on(table.workspaceId, table.runId)
      .where(activeStatus(table.status)),
    index("ix_steps_expired_leases")
      .on(table.leaseExpiresAt, table.id)
      .where(sql`${table.status} = 'running'`),
    index("ix_steps_delivery_deadline")
      .on(table.deliveryDeadline, table.id)
      .where(
        sql`${table.status} = 'queued' and ${table.deliveryDeadline} is not null`,
      ),
  ],
);

export const runEvents = sqliteTable(
  "run_events",
  {
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    seq: integer("seq").notNull(),
    stepRunId: text("step_run_id"),
    kind: text("kind").notNull(),
    operationId: text("operation_id"),
    detail: text("detail_json", { mode: "json" }).$type<JsonValue>().notNull(),
    occurredAt: integer("occurred_at_ms").notNull(),
  },
  (table) => [
    primaryKey({
      name: "pk_run_events",
      columns: [table.workspaceId, table.runId, table.seq],
    }),
    unique("uq_run_events_operation").on(
      table.workspaceId,
      table.runId,
      table.operationId,
    ),
    foreignKey({
      name: "fk_run_events_run",
      columns: [table.workspaceId, table.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    foreignKey({
      name: "fk_run_events_step",
      columns: [table.workspaceId, table.runId, table.stepRunId],
      foreignColumns: [stepRuns.workspaceId, stepRuns.runId, stepRuns.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("ck_run_events_seq", sql`${table.seq} >= 1`),
    check("ck_run_events_detail", sql`json_valid(${table.detail})`),
    index("ix_run_events_step").on(
      table.workspaceId,
      table.runId,
      table.stepRunId,
      table.seq,
    ),
  ],
);

export const outbox = sqliteTable(
  "outbox",
  {
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    stepRunId: text("step_run_id").notNull(),
    generation: integer("generation").notNull(),
    availableAt: integer("available_at_ms").notNull(),
    dispatchToken: text("dispatch_token"),
    sendAttemptCount: integer("send_attempt_count").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    createdAt: integer("created_at_ms").notNull(),
    publishedAt: integer("published_at_ms"),
    supersededAt: integer("superseded_at_ms"),
  },
  (table) => [
    primaryKey({
      name: "pk_outbox",
      columns: [
        table.workspaceId,
        table.runId,
        table.stepRunId,
        table.generation,
      ],
    }),
    foreignKey({
      name: "fk_outbox_step",
      columns: [table.workspaceId, table.runId, table.stepRunId],
      foreignColumns: [stepRuns.workspaceId, stepRuns.runId, stepRuns.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check("ck_outbox_generation", sql`${table.generation} >= 1`),
    check("ck_outbox_send_count", sql`${table.sendAttemptCount} >= 0`),
    check(
      "ck_outbox_dispatch",
      sql`
      (${table.publishedAt} is null and ${table.supersededAt} is null) or ${table.dispatchToken} is null
    `,
    ),
    index("ix_outbox_due")
      .on(table.availableAt, table.stepRunId, table.generation)
      .where(
        sql`${table.publishedAt} is null and ${table.supersededAt} is null`,
      ),
  ],
);
