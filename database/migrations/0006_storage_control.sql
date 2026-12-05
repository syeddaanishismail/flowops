CREATE TABLE `storage_control` (
	`id` integer PRIMARY KEY NOT NULL,
	`intake_paused` integer NOT NULL,
	CONSTRAINT "ck_storage_control_singleton" CHECK("storage_control"."id" = 1),
	CONSTRAINT "ck_storage_control_paused" CHECK("storage_control"."intake_paused" in (0, 1))
);
--> statement-breakpoint
INSERT INTO `storage_control` (`id`, `intake_paused`) VALUES (1, 0);
