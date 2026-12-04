import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { stepRuns } from "./runs";

export const stepAttempts = sqliteTable(
  "step_attempts",
  {
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    stepRunId: text("step_run_id").notNull(),
    number: integer("attempt_number").notNull(),
    generation: integer("generation").notNull(),
    claimToken: text("claim_token").notNull(),
    status: text("status", {
      enum: [
        "running",
        "succeeded",
        "retryable_failure",
        "terminal_failure",
        "expired",
        "awaiting_approval",
      ],
    })
      .notNull()
      .default("running"),
    startedAt: integer("started_at_ms").notNull(),
    finishedAt: integer("finished_at_ms"),
    errorCode: text("error_code"),
  },
  (table) => [
    primaryKey({
      name: "pk_step_attempts",
      columns: [table.workspaceId, table.runId, table.stepRunId, table.number],
    }),
    unique("uq_step_attempts_generation").on(
      table.workspaceId,
      table.runId,
      table.stepRunId,
      table.generation,
    ),
    foreignKey({
      name: "fk_step_attempts_step",
      columns: [table.workspaceId, table.runId, table.stepRunId],
      foreignColumns: [stepRuns.workspaceId, stepRuns.runId, stepRuns.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "ck_step_attempts_numbers",
      sql`${table.number} >= 1 and ${table.generation} >= 1`,
    ),
    check(
      "ck_step_attempts_status",
      sql`
      ${table.status} in ('running', 'succeeded', 'retryable_failure', 'terminal_failure', 'expired', 'awaiting_approval')
    `,
    ),
    check(
      "ck_step_attempts_finished",
      sql`
      (${table.status} = 'running') = (${table.finishedAt} is null)
      and (${table.finishedAt} is null or ${table.finishedAt} >= ${table.startedAt})
    `,
    ),
    uniqueIndex("ux_attempts_running_step")
      .on(table.workspaceId, table.runId, table.stepRunId)
      .where(sql`${table.status} = 'running'`),
  ],
);
