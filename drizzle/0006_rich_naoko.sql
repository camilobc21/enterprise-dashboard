ALTER TABLE `ai_provider_configs` ADD `isActive` boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `ai_provider_configs` SET `isActive` = true WHERE `configKey` = 'global';--> statement-breakpoint
CREATE INDEX `ai_provider_configs_isActive_idx` ON `ai_provider_configs` (`isActive`);
