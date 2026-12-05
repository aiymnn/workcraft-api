CREATE TABLE `audit_log` (
	`id` bigint AUTO_INCREMENT NOT NULL,
	`studio_id` int,
	`actor_type` enum('USER','CLIENT','SYSTEM','WEBHOOK') NOT NULL DEFAULT 'USER',
	`actor_user_id` int,
	`actor_label` varchar(255),
	`action` varchar(64) NOT NULL,
	`module` varchar(32) NOT NULL,
	`entity_type` varchar(48),
	`entity_id` varchar(64),
	`entity_label` varchar(255),
	`summary` varchar(500) NOT NULL,
	`changes` json,
	`metadata` json,
	`outcome` enum('SUCCESS','FAILURE') NOT NULL DEFAULT 'SUCCESS',
	`ip_address` varchar(64),
	`user_agent` varchar(512),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `audit_log_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `audit_log` ADD CONSTRAINT `audit_log_studio_id_studios_id_fk` FOREIGN KEY (`studio_id`) REFERENCES `studios`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `audit_log` ADD CONSTRAINT `audit_log_actor_user_id_users_id_fk` FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `audit_log_studio_created_idx` ON `audit_log` (`studio_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `audit_log_entity_idx` ON `audit_log` (`entity_type`,`entity_id`);--> statement-breakpoint
CREATE INDEX `audit_log_actor_created_idx` ON `audit_log` (`actor_user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `audit_log_action_idx` ON `audit_log` (`action`);--> statement-breakpoint
CREATE INDEX `audit_log_created_idx` ON `audit_log` (`created_at`);