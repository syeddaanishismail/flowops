CREATE TABLE `outbox` (
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`step_run_id` text NOT NULL,
	`generation` integer NOT NULL,
	`available_at_ms` integer NOT NULL,
	`dispatch_token` text,
	`send_attempt_count` integer DEFAULT 0 NOT NULL,
	`last_error_code` text,
	`created_at_ms` integer NOT NULL,
	`published_at_ms` integer,
	`superseded_at_ms` integer,
	PRIMARY KEY(`workspace_id`, `run_id`, `step_run_id`, `generation`),
	FOREIGN KEY (`workspace_id`,`run_id`,`step_run_id`) REFERENCES `step_runs`(`workspace_id`,`run_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_outbox_generation" CHECK("outbox"."generation" >= 1),
	CONSTRAINT "ck_outbox_send_count" CHECK("outbox"."send_attempt_count" >= 0),
	CONSTRAINT "ck_outbox_dispatch" CHECK(
      ("outbox"."published_at_ms" is null and "outbox"."superseded_at_ms" is null) or "outbox"."dispatch_token" is null
    )
);
--> statement-breakpoint
CREATE INDEX `ix_outbox_due` ON `outbox` (`available_at_ms`,`step_run_id`,`generation`) WHERE "outbox"."published_at_ms" is null and "outbox"."superseded_at_ms" is null;--> statement-breakpoint
CREATE TABLE `run_events` (
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`seq` integer NOT NULL,
	`step_run_id` text,
	`kind` text NOT NULL,
	`operation_id` text,
	`detail_json` text NOT NULL,
	`occurred_at_ms` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `run_id`, `seq`),
	FOREIGN KEY (`workspace_id`,`run_id`) REFERENCES `runs`(`workspace_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	FOREIGN KEY (`workspace_id`,`run_id`,`step_run_id`) REFERENCES `step_runs`(`workspace_id`,`run_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_run_events_seq" CHECK("run_events"."seq" >= 1),
	CONSTRAINT "ck_run_events_detail" CHECK(json_valid("run_events"."detail_json"))
);
--> statement-breakpoint
CREATE INDEX `ix_run_events_step` ON `run_events` (`workspace_id`,`run_id`,`step_run_id`,`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_run_events_operation` ON `run_events` (`workspace_id`,`run_id`,`operation_id`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`workflow_version_id` text NOT NULL,
	`trigger_kind` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`input_json` text NOT NULL,
	`accepted_at_ms` integer NOT NULL,
	`expires_at_ms` integer NOT NULL,
	`first_started_at_ms` integer,
	`finished_at_ms` integer,
	`updated_at_ms` integer NOT NULL,
	`next_event_seq` integer DEFAULT 1 NOT NULL,
	`manual_retry_used` integer DEFAULT false NOT NULL,
	`write_token` text,
	FOREIGN KEY (`workspace_id`,`workflow_id`,`workflow_version_id`) REFERENCES `workflow_versions`(`workspace_id`,`workflow_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_runs_trigger_kind" CHECK("runs"."trigger_kind" in ('manual', 'api', 'webhook', 'schedule')),
	CONSTRAINT "ck_runs_status" CHECK("runs"."status" in ('queued', 'running', 'waiting_for_approval') or "runs"."status" in ('succeeded', 'failed', 'rejected')),
	CONSTRAINT "ck_runs_input" CHECK(json_valid("runs"."input_json")),
	CONSTRAINT "ck_runs_expiry" CHECK("runs"."expires_at_ms" > "runs"."accepted_at_ms"),
	CONSTRAINT "ck_runs_started" CHECK("runs"."first_started_at_ms" is null or "runs"."first_started_at_ms" >= "runs"."accepted_at_ms"),
	CONSTRAINT "ck_runs_finished" CHECK(
      ("runs"."status" in ('queued', 'running', 'waiting_for_approval')) = ("runs"."finished_at_ms" is null)
      and ("runs"."finished_at_ms" is null or "runs"."finished_at_ms" >= coalesce("runs"."first_started_at_ms", "runs"."accepted_at_ms"))
    ),
	CONSTRAINT "ck_runs_event_seq" CHECK("runs"."next_event_seq" >= 1),
	CONSTRAINT "ck_runs_manual_retry_used" CHECK("runs"."manual_retry_used" in (0, 1))
);
--> statement-breakpoint
CREATE INDEX `ix_runs_workspace_history` ON `runs` (`workspace_id`,"accepted_at_ms" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `ix_runs_workflow_history` ON `runs` (`workspace_id`,`workflow_id`,"accepted_at_ms" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `ix_runs_workflow_version` ON `runs` (`workspace_id`,`workflow_id`,`workflow_version_id`);--> statement-breakpoint
CREATE INDEX `ix_runs_finished` ON `runs` (`finished_at_ms`,`id`) WHERE "runs"."finished_at_ms" is not null;--> statement-breakpoint
CREATE INDEX `ix_runs_admitted` ON `runs` (`accepted_at_ms`,`id`);--> statement-breakpoint
CREATE INDEX `ix_runs_active_deadline` ON `runs` (`expires_at_ms`,`id`) WHERE "runs"."status" in ('queued', 'running', 'waiting_for_approval');--> statement-breakpoint
CREATE INDEX `ix_runs_workspace_active` ON `runs` (`workspace_id`,`id`) WHERE "runs"."status" in ('queued', 'running', 'waiting_for_approval');--> statement-breakpoint
CREATE UNIQUE INDEX `uq_runs_workspace_id` ON `runs` (`workspace_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_runs_workspace_workflow_id` ON `runs` (`workspace_id`,`workflow_id`,`id`);--> statement-breakpoint
CREATE TABLE `step_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`node_id` text NOT NULL,
	`node_type` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`generation` integer DEFAULT 1 NOT NULL,
	`ready_at_ms` integer NOT NULL,
	`delivery_deadline_at_ms` integer,
	`claim_token` text,
	`lease_expires_at_ms` integer,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`retry_cycle_base` integer DEFAULT 0 NOT NULL,
	`unclaimed_recovery_count` integer DEFAULT 0 NOT NULL,
	`output_json` text,
	`failure_code` text,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`finished_at_ms` integer,
	`write_token` text,
	FOREIGN KEY (`workspace_id`,`run_id`) REFERENCES `runs`(`workspace_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_step_runs_status" CHECK("step_runs"."status" in ('queued', 'running', 'waiting_for_approval') or "step_runs"."status" in ('succeeded', 'failed', 'rejected')),
	CONSTRAINT "ck_step_runs_generation" CHECK("step_runs"."generation" >= 1),
	CONSTRAINT "ck_step_runs_counts" CHECK("step_runs"."retry_cycle_base" >= 0 and "step_runs"."attempt_count" >= "step_runs"."retry_cycle_base" and "step_runs"."unclaimed_recovery_count" >= 0),
	CONSTRAINT "ck_step_runs_claim" CHECK(
      ("step_runs"."status" = 'running') = ("step_runs"."claim_token" is not null)
      and ("step_runs"."status" = 'running') = ("step_runs"."lease_expires_at_ms" is not null)
    ),
	CONSTRAINT "ck_step_runs_delivery" CHECK("step_runs"."status" = 'queued' or "step_runs"."delivery_deadline_at_ms" is null),
	CONSTRAINT "ck_step_runs_finished" CHECK(
      ("step_runs"."status" in ('queued', 'running', 'waiting_for_approval')) = ("step_runs"."finished_at_ms" is null)
      and ("step_runs"."finished_at_ms" is null or "step_runs"."finished_at_ms" >= "step_runs"."created_at_ms")
    ),
	CONSTRAINT "ck_step_runs_failure" CHECK("step_runs"."status" <> 'failed' or "step_runs"."failure_code" is not null),
	CONSTRAINT "ck_step_runs_output" CHECK("step_runs"."output_json" is null or json_valid("step_runs"."output_json"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_steps_active_run` ON `step_runs` (`workspace_id`,`run_id`) WHERE "step_runs"."status" in ('queued', 'running', 'waiting_for_approval');--> statement-breakpoint
CREATE INDEX `ix_steps_expired_leases` ON `step_runs` (`lease_expires_at_ms`,`id`) WHERE "step_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX `ix_steps_delivery_deadline` ON `step_runs` (`delivery_deadline_at_ms`,`id`) WHERE "step_runs"."status" = 'queued' and "step_runs"."delivery_deadline_at_ms" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_step_runs_run_id` ON `step_runs` (`workspace_id`,`run_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_step_runs_node` ON `step_runs` (`workspace_id`,`run_id`,`node_id`);--> statement-breakpoint
CREATE TABLE `trigger_receipts` (
	`workspace_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`trigger_namespace` text NOT NULL,
	`trigger_key` text NOT NULL,
	`request_fingerprint` text NOT NULL,
	`run_id` text NOT NULL,
	`accepted_at_ms` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `workflow_id`, `trigger_namespace`, `trigger_key`),
	FOREIGN KEY (`workspace_id`,`workflow_id`,`run_id`) REFERENCES `runs`(`workspace_id`,`workflow_id`,`id`) ON UPDATE restrict ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_trigger_receipts_run` ON `trigger_receipts` (`workspace_id`,`workflow_id`,`run_id`);