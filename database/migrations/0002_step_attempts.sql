CREATE TABLE `step_attempts` (
	`workspace_id` text NOT NULL,
	`run_id` text NOT NULL,
	`step_run_id` text NOT NULL,
	`attempt_number` integer NOT NULL,
	`generation` integer NOT NULL,
	`claim_token` text NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`started_at_ms` integer NOT NULL,
	`finished_at_ms` integer,
	`error_code` text,
	PRIMARY KEY(`workspace_id`, `run_id`, `step_run_id`, `attempt_number`),
	FOREIGN KEY (`workspace_id`,`run_id`,`step_run_id`) REFERENCES `step_runs`(`workspace_id`,`run_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_step_attempts_numbers" CHECK("step_attempts"."attempt_number" >= 1 and "step_attempts"."generation" >= 1),
	CONSTRAINT "ck_step_attempts_status" CHECK(
      "step_attempts"."status" in ('running', 'succeeded', 'retryable_failure', 'terminal_failure', 'expired', 'awaiting_approval')
    ),
	CONSTRAINT "ck_step_attempts_finished" CHECK(
      ("step_attempts"."status" = 'running') = ("step_attempts"."finished_at_ms" is null)
      and ("step_attempts"."finished_at_ms" is null or "step_attempts"."finished_at_ms" >= "step_attempts"."started_at_ms")
    )
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_attempts_running_step` ON `step_attempts` (`workspace_id`,`run_id`,`step_run_id`) WHERE "step_attempts"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX `uq_step_attempts_generation` ON `step_attempts` (`workspace_id`,`run_id`,`step_run_id`,`generation`);