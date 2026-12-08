-- Migración 0009 — base multi-tenant (renumerada en la integración: la 0008 es la de Ley 1581) (2026-12-07, auditoría final P2-4).
--
-- Qué hace, en orden seguro para una base con datos:
--   1. Crea `plans` (catálogo mínimo de planes) y `organizations` (tenants).
--   2. Siembra los dos planes (Personal gratis, Pro sin precio definido) y el
--      tenant por defecto ("Personal", slug "default", id 1).
--   3. Añade `tenantId` como NULLABLE a las 9 tablas con datos de usuario.
--   4. Backfill: todos los datos existentes pasan al tenant por defecto
--      (vía el `tenantId` del usuario dueño).
--   5. Dedup de `network_devices`: la unicidad de MAC pasa de (ownerId, MAC)
--      a (tenantId, MAC); si dos dueños del mismo tenant tenían la misma MAC,
--      se conserva solo el registro visto más recientemente.
--   6. Convierte `tenantId` a NOT NULL, añade las FK y los índices.
--
-- NOTA: la línea `ALTER TABLE revoked_sessions ADD PRIMARY KEY(id)` que
-- generó drizzle-kit se eliminó a mano: el snapshot 0007 no registraba la
-- PK, pero el SQL 0007 sí la crea, así que en una base real ya existe y
-- añadirla otra vez fallaría. El snapshot 0009 ya la registra bien.
CREATE TABLE `plans` (
	`id` int AUTO_INCREMENT NOT NULL,
	`slug` varchar(64) NOT NULL,
	`name` varchar(120) NOT NULL,
	`priceMonthlyCents` int,
	`currency` varchar(3) NOT NULL DEFAULT 'COP',
	`limits` json,
	`isActive` boolean NOT NULL DEFAULT true,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `plans_id` PRIMARY KEY(`id`),
	CONSTRAINT `plans_slug_unique` UNIQUE(`slug`)
);
--> statement-breakpoint
CREATE TABLE `organizations` (
	`id` int AUTO_INCREMENT NOT NULL,
	`name` varchar(160) NOT NULL,
	`slug` varchar(64) NOT NULL,
	`planSlug` varchar(64) NOT NULL DEFAULT 'personal',
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `organizations_id` PRIMARY KEY(`id`),
	CONSTRAINT `organizations_slug_unique` UNIQUE(`slug`)
);
--> statement-breakpoint
INSERT INTO `plans` (`slug`, `name`, `priceMonthlyCents`, `currency`, `limits`, `isActive`) VALUES
	('personal', 'Personal', 0, 'COP', '{"maxUsers": 1, "maxDevices": 20}', true),
	('pro', 'Pro', NULL, 'COP', '{"maxUsers": 10, "maxDevices": 200}', true)
	ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);
--> statement-breakpoint
INSERT INTO `organizations` (`id`, `name`, `slug`, `planSlug`) VALUES
	(1, 'Personal', 'default', 'personal')
	ON DUPLICATE KEY UPDATE `name` = VALUES(`name`);
--> statement-breakpoint
ALTER TABLE `crud_records` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `dashboard_metrics` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `documents` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `network_devices` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `notifications` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `users` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `wifi_alerts` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `wifi_predictions` ADD `tenantId` int;
--> statement-breakpoint
ALTER TABLE `wifi_scans` ADD `tenantId` int;
--> statement-breakpoint
UPDATE `users` SET `tenantId` = 1 WHERE `tenantId` IS NULL;
--> statement-breakpoint
UPDATE `crud_records` `r` JOIN `users` `u` ON `u`.`id` = `r`.`userId` SET `r`.`tenantId` = `u`.`tenantId` WHERE `r`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `dashboard_metrics` `m` JOIN `users` `u` ON `u`.`id` = `m`.`userId` SET `m`.`tenantId` = `u`.`tenantId` WHERE `m`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `documents` `d` JOIN `users` `u` ON `u`.`id` = `d`.`userId` SET `d`.`tenantId` = `u`.`tenantId` WHERE `d`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `network_devices` `n` JOIN `users` `u` ON `u`.`id` = `n`.`ownerId` SET `n`.`tenantId` = `u`.`tenantId` WHERE `n`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `notifications` `n` JOIN `users` `u` ON `u`.`id` = `n`.`userId` SET `n`.`tenantId` = `u`.`tenantId` WHERE `n`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `wifi_alerts` `a` JOIN `users` `u` ON `u`.`id` = `a`.`userId` SET `a`.`tenantId` = `u`.`tenantId` WHERE `a`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `wifi_predictions` `p` JOIN `users` `u` ON `u`.`id` = `p`.`userId` SET `p`.`tenantId` = `u`.`tenantId` WHERE `p`.`tenantId` IS NULL;
--> statement-breakpoint
UPDATE `wifi_scans` `s` JOIN `users` `u` ON `u`.`id` = `s`.`userId` SET `s`.`tenantId` = `u`.`tenantId` WHERE `s`.`tenantId` IS NULL;
--> statement-breakpoint
DELETE `n1` FROM `network_devices` `n1` JOIN `network_devices` `n2`
	ON `n2`.`tenantId` = `n1`.`tenantId`
	AND `n2`.`macAddress` = `n1`.`macAddress`
	AND (`n2`.`lastSeen` > `n1`.`lastSeen` OR (`n2`.`lastSeen` = `n1`.`lastSeen` AND `n2`.`id` > `n1`.`id`));
--> statement-breakpoint
ALTER TABLE `network_devices` DROP INDEX `network_devices_owner_mac_unique`;
--> statement-breakpoint
ALTER TABLE `crud_records` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `dashboard_metrics` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `documents` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `network_devices` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `notifications` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `users` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `wifi_alerts` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `wifi_predictions` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `wifi_scans` MODIFY `tenantId` int NOT NULL;
--> statement-breakpoint
ALTER TABLE `network_devices` ADD CONSTRAINT `network_devices_tenant_mac_unique` UNIQUE(`tenantId`,`macAddress`);
--> statement-breakpoint
ALTER TABLE `organizations` ADD CONSTRAINT `organizations_planSlug_plans_slug_fk` FOREIGN KEY (`planSlug`) REFERENCES `plans`(`slug`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `crud_records` ADD CONSTRAINT `crud_records_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `dashboard_metrics` ADD CONSTRAINT `dashboard_metrics_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `documents` ADD CONSTRAINT `documents_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `network_devices` ADD CONSTRAINT `network_devices_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `notifications` ADD CONSTRAINT `notifications_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `wifi_alerts` ADD CONSTRAINT `wifi_alerts_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `wifi_predictions` ADD CONSTRAINT `wifi_predictions_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `wifi_scans` ADD CONSTRAINT `wifi_scans_tenantId_organizations_id_fk` FOREIGN KEY (`tenantId`) REFERENCES `organizations`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `crud_records_tenantId_idx` ON `crud_records` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `dashboard_metrics_tenantId_idx` ON `dashboard_metrics` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `documents_tenantId_idx` ON `documents` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `network_devices_tenantId_idx` ON `network_devices` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `notifications_tenantId_idx` ON `notifications` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `users_tenantId_idx` ON `users` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `wifi_alerts_tenantId_idx` ON `wifi_alerts` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `wifi_predictions_tenantId_idx` ON `wifi_predictions` (`tenantId`);
--> statement-breakpoint
CREATE INDEX `wifi_scans_tenantId_idx` ON `wifi_scans` (`tenantId`);
