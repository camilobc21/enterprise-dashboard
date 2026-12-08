CREATE TABLE `revoked_sessions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`jti` varchar(64) NOT NULL,
	`userId` int NOT NULL,
	`expiresAt` timestamp NOT NULL,
	`revokedAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `revoked_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `revoked_sessions_jti_unique` UNIQUE(`jti`)
);
--> statement-breakpoint
CREATE INDEX `revoked_sessions_expiresAt_idx` ON `revoked_sessions` (`expiresAt`);
--> statement-breakpoint
ALTER TABLE `revoked_sessions` ADD CONSTRAINT `revoked_sessions_userId_users_id_fk` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
