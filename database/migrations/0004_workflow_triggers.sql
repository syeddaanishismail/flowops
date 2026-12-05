CREATE TABLE `schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`cron_expression` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`next_due_at_ms` integer,
	`input_json` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`workflow_id`) REFERENCES `workflows`(`workspace_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_schedules_revision" CHECK("schedules"."revision" >= 1),
	CONSTRAINT "ck_schedules_input" CHECK(json_valid("schedules"."input_json")),
	CONSTRAINT "ck_schedules_enabled_due" CHECK(("schedules"."enabled" = 1 and "schedules"."next_due_at_ms" is not null)
    or ("schedules"."enabled" = 0 and "schedules"."next_due_at_ms" is null))
);
--> statement-breakpoint
CREATE INDEX `ix_schedules_due` ON `schedules` (`next_due_at_ms`,`id`) WHERE "schedules"."enabled" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_schedules_workflow` ON `schedules` (`workspace_id`,`workflow_id`);--> statement-breakpoint
CREATE TABLE `webhook_endpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`secret_envelope` text NOT NULL,
	`secret_key_version` integer DEFAULT 1 NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`revoked_at_ms` integer,
	FOREIGN KEY (`workspace_id`,`workflow_id`) REFERENCES `workflows`(`workspace_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_webhooks_revision" CHECK("webhook_endpoints"."revision" >= 1),
	CONSTRAINT "ck_webhooks_key_version" CHECK("webhook_endpoints"."secret_key_version" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_webhooks_workflow` ON `webhook_endpoints` (`workspace_id`,`workflow_id`);