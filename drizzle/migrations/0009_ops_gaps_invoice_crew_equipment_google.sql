CREATE TABLE `equipment_bookings` (
	`id` int AUTO_INCREMENT NOT NULL,
	`studio_id` int NOT NULL,
	`equipment_asset_id` int NOT NULL,
	`job_id` int NOT NULL,
	`session_id` int,
	`starts_at` timestamp NOT NULL,
	`ends_at` timestamp NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `equipment_bookings_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `job_sessions` ADD `google_event_id` varchar(256);--> statement-breakpoint
ALTER TABLE `session_crew` ADD `fee_amount` decimal(12,2);--> statement-breakpoint
ALTER TABLE `session_crew` ADD `paid_at` timestamp;--> statement-breakpoint
ALTER TABLE `session_crew` ADD `expense_id` int;--> statement-breakpoint
ALTER TABLE `invoices` ADD `quotation_id` int;--> statement-breakpoint
ALTER TABLE `equipment_bookings` ADD CONSTRAINT `equipment_bookings_studio_id_studios_id_fk` FOREIGN KEY (`studio_id`) REFERENCES `studios`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `equipment_bookings` ADD CONSTRAINT `equipment_bookings_equipment_asset_id_equipment_assets_id_fk` FOREIGN KEY (`equipment_asset_id`) REFERENCES `equipment_assets`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `equipment_bookings` ADD CONSTRAINT `equipment_bookings_job_id_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `equipment_bookings` ADD CONSTRAINT `equipment_bookings_session_id_job_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `job_sessions`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invoices` ADD CONSTRAINT `invoices_quotation_id_quotations_id_fk` FOREIGN KEY (`quotation_id`) REFERENCES `quotations`(`id`) ON DELETE set null ON UPDATE no action;