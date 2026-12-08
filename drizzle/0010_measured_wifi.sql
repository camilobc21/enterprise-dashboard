-- Migración 0010 — mediciones reales del firmware en wifi_scans (2026-12-08, valores reales).
-- Añade columnas NULLABLE para las medidas del ESP32 (ver docs/mediciones-reales.md):
-- latencia y pérdida medidas con ping, ocupación del canal medida en escucha
-- promiscua, y throughput de subida. NULL = sin medida en ese ciclo
-- (firmware antiguo o medida no disponible), distinto de 0, que es válido.
-- Generada con drizzle-kit a partir de drizzle/schema.ts.
ALTER TABLE `wifi_scans` ADD `latenciaMs` decimal(8,2);--> statement-breakpoint
ALTER TABLE `wifi_scans` ADD `perdidaPaquetesMedida` decimal(5,2);--> statement-breakpoint
ALTER TABLE `wifi_scans` ADD `ocupacionCanalPct` decimal(5,2);--> statement-breakpoint
ALTER TABLE `wifi_scans` ADD `canalMedido` int;--> statement-breakpoint
ALTER TABLE `wifi_scans` ADD `throughputSubidaKbps` decimal(10,2);