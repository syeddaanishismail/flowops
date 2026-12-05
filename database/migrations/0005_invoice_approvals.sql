CREATE TABLE `approval_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`step_run_id` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`reason_code` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`expires_at_ms` integer NOT NULL,
	`expired_at_ms` integer,
	`decided_at_ms` integer,
	`decided_by_user_id` text,
	`decision_operation_id` text,
	FOREIGN KEY (`workspace_id`,`run_id`,`step_run_id`) REFERENCES `step_runs`(`workspace_id`,`run_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_approvals_status" CHECK("approval_requests"."status" in ('open', 'approved', 'rejected', 'expired')),
	CONSTRAINT "ck_approvals_reason" CHECK("approval_requests"."reason_code" in ('threshold_reached', 'currency_review')),
	CONSTRAINT "ck_approvals_deadline" CHECK("approval_requests"."expires_at_ms" > "approval_requests"."created_at_ms"),
	CONSTRAINT "ck_approvals_decision" CHECK(
    ("approval_requests"."status" in ('approved', 'rejected') and "approval_requests"."decided_at_ms" is not null
      and "approval_requests"."decided_at_ms" >= "approval_requests"."created_at_ms" and "approval_requests"."decided_at_ms" < "approval_requests"."expires_at_ms"
      and "approval_requests"."decided_by_user_id" is not null and "approval_requests"."decision_operation_id" is not null)
    or ("approval_requests"."status" in ('open', 'expired') and "approval_requests"."decided_at_ms" is null
      and "approval_requests"."decided_by_user_id" is null and "approval_requests"."decision_operation_id" is null)
  ),
	CONSTRAINT "ck_approvals_expired" CHECK(
    ("approval_requests"."status" = 'expired' and "approval_requests"."expired_at_ms" is not null and "approval_requests"."expired_at_ms" >= "approval_requests"."expires_at_ms")
    or ("approval_requests"."status" <> 'expired' and "approval_requests"."expired_at_ms" is null)
  )
);
--> statement-breakpoint
CREATE INDEX `ix_approvals_workspace_open` ON `approval_requests` (`workspace_id`,`created_at_ms`,`id`) WHERE "approval_requests"."status" = 'open';--> statement-breakpoint
CREATE INDEX `ix_approvals_open_deadline` ON `approval_requests` (`expires_at_ms`,`id`) WHERE "approval_requests"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX `uq_approvals_origin` ON `approval_requests` (`workspace_id`,`run_id`,`step_run_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_approvals_workspace_decision` ON `approval_requests` (`workspace_id`,`decision_operation_id`);--> statement-breakpoint
CREATE TABLE `invoices` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`step_run_id` text NOT NULL,
	`invoice_number` text NOT NULL,
	`vendor` text NOT NULL,
	`currency_code` text NOT NULL,
	`amount_minor` integer NOT NULL,
	`invoice_date` text,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`run_id`,`step_run_id`) REFERENCES `step_runs`(`workspace_id`,`run_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_invoice_amount" CHECK(typeof("invoices"."amount_minor") = 'integer' and "invoices"."amount_minor" between 0 and 9007199254740991),
	CONSTRAINT "ck_invoice_currency" CHECK("invoices"."currency_code" in ('USD', 'EUR', 'GBP', 'AED')),
	CONSTRAINT "ck_invoice_number" CHECK(length(trim("invoices"."invoice_number")) between 1 and 128),
	CONSTRAINT "ck_invoice_vendor" CHECK(length(trim("invoices"."vendor")) between 1 and 128),
	CONSTRAINT "ck_invoice_date" CHECK("invoices"."invoice_date" is null or (date("invoices"."invoice_date") is not null and date("invoices"."invoice_date") = "invoices"."invoice_date"))
);
--> statement-breakpoint
CREATE INDEX `ix_invoices_workspace_history` ON `invoices` (`workspace_id`,"created_at_ms" desc,"id" desc);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_invoices_origin` ON `invoices` (`workspace_id`,`run_id`,`step_run_id`);