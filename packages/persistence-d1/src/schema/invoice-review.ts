import type { ApprovalReason, ApprovalStatus } from "@flowops/core/approvals";
import type { Invoice } from "@flowops/core/invoices";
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
import { stepRuns } from "./runs";

export const invoices = sqliteTable(
  "invoices",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    stepRunId: text("step_run_id").notNull(),
    invoiceNumber: text("invoice_number").notNull(),
    vendor: text("vendor").notNull(),
    currencyCode: text("currency_code")
      .$type<Invoice["currencyCode"]>()
      .notNull(),
    amountMinor: integer("amount_minor").notNull(),
    invoiceDate: text("invoice_date"),
    createdAt: integer("created_at_ms").notNull(),
  },
  (table) => [
    unique("uq_invoices_origin").on(
      table.workspaceId,
      table.runId,
      table.stepRunId,
    ),
    foreignKey({
      name: "fk_invoices_step",
      columns: [table.workspaceId, table.runId, table.stepRunId],
      foreignColumns: [stepRuns.workspaceId, stepRuns.runId, stepRuns.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "ck_invoice_amount",
      sql`typeof(${table.amountMinor}) = 'integer' and ${table.amountMinor} between 0 and 9007199254740991`,
    ),
    check(
      "ck_invoice_currency",
      sql`${table.currencyCode} in ('USD', 'EUR', 'GBP', 'AED')`,
    ),
    check(
      "ck_invoice_number",
      sql`length(trim(${table.invoiceNumber})) between 1 and 128`,
    ),
    check(
      "ck_invoice_vendor",
      sql`length(trim(${table.vendor})) between 1 and 128`,
    ),
    check(
      "ck_invoice_date",
      sql`${table.invoiceDate} is null or (date(${table.invoiceDate}) is not null and date(${table.invoiceDate}) = ${table.invoiceDate})`,
    ),
    index("ix_invoices_workspace_history").on(
      table.workspaceId,
      sql`${table.createdAt} desc`,
      sql`${table.id} desc`,
    ),
  ],
);

export const approvalRequests = sqliteTable(
  "approval_requests",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull(),
    runId: text("run_id").notNull(),
    stepRunId: text("step_run_id").notNull(),
    status: text("status").$type<ApprovalStatus>().notNull().default("open"),
    reason: text("reason_code").$type<ApprovalReason>().notNull(),
    createdAt: integer("created_at_ms").notNull(),
    expiresAt: integer("expires_at_ms").notNull(),
    expiredAt: integer("expired_at_ms"),
    decidedAt: integer("decided_at_ms"),
    decidedBy: text("decided_by_user_id"),
    decisionOperationId: text("decision_operation_id"),
  },
  (table) => [
    unique("uq_approvals_origin").on(
      table.workspaceId,
      table.runId,
      table.stepRunId,
    ),
    unique("uq_approvals_workspace_decision").on(
      table.workspaceId,
      table.decisionOperationId,
    ),
    foreignKey({
      name: "fk_approvals_step",
      columns: [table.workspaceId, table.runId, table.stepRunId],
      foreignColumns: [stepRuns.workspaceId, stepRuns.runId, stepRuns.id],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "ck_approvals_status",
      sql`${table.status} in ('open', 'approved', 'rejected', 'expired')`,
    ),
    check(
      "ck_approvals_reason",
      sql`${table.reason} in ('threshold_reached', 'currency_review')`,
    ),
    check(
      "ck_approvals_deadline",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
    check(
      "ck_approvals_decision",
      sql`
    (${table.status} in ('approved', 'rejected') and ${table.decidedAt} is not null
      and ${table.decidedAt} >= ${table.createdAt} and ${table.decidedAt} < ${table.expiresAt}
      and ${table.decidedBy} is not null and ${table.decisionOperationId} is not null)
    or (${table.status} in ('open', 'expired') and ${table.decidedAt} is null
      and ${table.decidedBy} is null and ${table.decisionOperationId} is null)
  `,
    ),
    check(
      "ck_approvals_expired",
      sql`
    (${table.status} = 'expired' and ${table.expiredAt} is not null and ${table.expiredAt} >= ${table.expiresAt})
    or (${table.status} <> 'expired' and ${table.expiredAt} is null)
  `,
    ),
    index("ix_approvals_workspace_open")
      .on(table.workspaceId, table.createdAt, table.id)
      .where(sql`${table.status} = 'open'`),
    index("ix_approvals_open_deadline")
      .on(table.expiresAt, table.id)
      .where(sql`${table.status} = 'open'`),
  ],
);
