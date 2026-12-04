CREATE TABLE `audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`actor_kind` text NOT NULL,
	`actor_id` text,
	`action` text NOT NULL,
	`resource_kind` text NOT NULL,
	`resource_id` text NOT NULL,
	`operation_id` text,
	`detail_json` text NOT NULL,
	`occurred_at_ms` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_audit_events_actor" CHECK(("audit_events"."actor_kind" in ('user', 'api_key') and "audit_events"."actor_id" is not null) or ("audit_events"."actor_kind" = 'system' and "audit_events"."actor_id" is null)),
	CONSTRAINT "ck_audit_events_detail" CHECK(json_valid("audit_events"."detail_json"))
);
--> statement-breakpoint
CREATE INDEX `ix_audit_workspace_history` ON `audit_events` (`workspace_id`,"occurred_at_ms" desc,"id" desc);--> statement-breakpoint
CREATE INDEX `ix_audit_retention` ON `audit_events` (`occurred_at_ms`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_audit_events_operation` ON `audit_events` (`workspace_id`,`operation_id`);--> statement-breakpoint
CREATE TABLE `memberships` (
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `user_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE restrict ON DELETE restrict,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_memberships_role" CHECK("memberships"."role" in ('owner', 'editor', 'viewer'))
);
--> statement-breakpoint
CREATE INDEX `ix_memberships_user_workspace` ON `memberships` (`user_id`,`workspace_id`);--> statement-breakpoint
CREATE INDEX `ix_memberships_workspace_role` ON `memberships` (`workspace_id`,`role`);--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_user_email` ON `user` (`email`);--> statement-breakpoint
CREATE TABLE `workflow_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`workflow_id` text NOT NULL,
	`version_number` integer NOT NULL,
	`source_draft_revision` integer NOT NULL,
	`graph_json` text NOT NULL,
	`published_by_user_id` text NOT NULL,
	`published_at_ms` integer NOT NULL,
	FOREIGN KEY (`workspace_id`,`workflow_id`) REFERENCES `workflows`(`workspace_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_workflow_versions_number" CHECK("workflow_versions"."version_number" >= 1),
	CONSTRAINT "ck_workflow_versions_revision" CHECK("workflow_versions"."source_draft_revision" >= 1),
	CONSTRAINT "ck_workflow_versions_graph" CHECK(json_valid("workflow_versions"."graph_json"))
);
--> statement-breakpoint
CREATE INDEX `ix_versions_prune_candidates` ON `workflow_versions` (`published_at_ms`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_workflow_versions_workspace_workflow_id` ON `workflow_versions` (`workspace_id`,`workflow_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_workflow_versions_number` ON `workflow_versions` (`workspace_id`,`workflow_id`,`version_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_workflow_versions_revision` ON `workflow_versions` (`workspace_id`,`workflow_id`,`source_draft_revision`);--> statement-breakpoint
CREATE TABLE `workflows` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`draft_graph_json` text NOT NULL,
	`draft_revision` integer DEFAULT 1 NOT NULL,
	`published_version_id` text,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`archived_at_ms` integer,
	`write_token` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE restrict ON DELETE restrict,
	FOREIGN KEY (`workspace_id`,`id`,`published_version_id`) REFERENCES `workflow_versions`(`workspace_id`,`workflow_id`,`id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "ck_workflows_name" CHECK(length(trim("workflows"."name")) > 0),
	CONSTRAINT "ck_workflows_draft_revision" CHECK("workflows"."draft_revision" >= 1),
	CONSTRAINT "ck_workflows_draft_graph" CHECK(json_valid("workflows"."draft_graph_json"))
);
--> statement-breakpoint
CREATE INDEX `ix_workflows_workspace_updated` ON `workflows` (`workspace_id`,"updated_at_ms" desc,"id" desc) WHERE "workflows"."archived_at_ms" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_workflows_workspace_id` ON `workflows` (`workspace_id`,`id`);--> statement-breakpoint
CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`updated_at_ms` integer NOT NULL,
	`write_token` text,
	CONSTRAINT "ck_workspaces_name" CHECK(length(trim("workspaces"."name")) > 0)
);
