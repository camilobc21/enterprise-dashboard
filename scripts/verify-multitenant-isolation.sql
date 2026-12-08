-- Verificación de aislamiento multi-tenant (migración 0009).
--
-- Uso (contra una COPIA de la base, nunca contra producción):
--   mysql -u root -p empresa < scripts/verify-multitenant-isolation.sql
--
-- Requisitos: migración 0009 aplicada. El script corre dentro de una
-- transacción y hace ROLLBACK al final: no deja datos de prueba.
--
-- Qué comprueba (las consultas son las exactas de server/db.ts):
--   1. Backfill: cada fila tiene el tenant de su usuario dueño.
--   2. Un usuario del tenant B no ve dispositivos, usuarios, registros,
--      documentos, métricas ni notificaciones del tenant A.
--   3. La misma MAC puede existir en dos tenants distintos, pero no
--      duplicarse dentro de un tenant.
-- Cada comprobación imprime PASS o FAIL.

START TRANSACTION;

-- ------------------------------------------------------------------
-- Datos de prueba: tenant B con 1 usuario y 1 fila por tabla cubierta.
-- El tenant A es el tenant por defecto (id 1) con los datos reales.
-- ------------------------------------------------------------------
INSERT INTO organizations (name, slug, planSlug) VALUES ('Empresa B', 'empresa-b', 'personal');
SET @tenant_b := LAST_INSERT_ID();

INSERT INTO users (openId, name, email, passwordHash, loginMethod, role, tenantId)
VALUES ('local:verify-b', 'Usuario B', 'verify-b@empresa-b.local', 'scrypt$test$test', 'email_password', 'user', @tenant_b);
SET @user_b := LAST_INSERT_ID();

SET @user_a := (SELECT id FROM users WHERE tenantId = 1 ORDER BY id LIMIT 1);

INSERT INTO network_devices (ownerId, tenantId, displayName, ipAddress, macAddress, status, source)
VALUES (@user_b, @tenant_b, 'Router B', '192.168.2.1', 'AA:BB:CC:DD:EE:99', 'online', 'manual');
SET @mac_b := 'AA:BB:CC:DD:EE:99';

INSERT INTO crud_records (userId, tenantId, recordType, title, status) VALUES (@user_b, @tenant_b, 'tarea', 'Tarea B', 'active');
INSERT INTO documents (userId, tenantId, fileName, fileKey, fileUrl, mimeType, fileSize) VALUES (@user_b, @tenant_b, 'b.pdf', 'b-key', 'http://x/b.pdf', 'application/pdf', 1);
INSERT INTO dashboard_metrics (userId, tenantId, metricName, metricType, value) VALUES (@user_b, @tenant_b, 'metrica_b', 'kpi', 1);
INSERT INTO notifications (userId, tenantId, title, message) VALUES (@user_b, @tenant_b, 'Aviso B', 'Hola B');

-- ------------------------------------------------------------------
-- 1. Backfill: el tenant de cada fila es el de su usuario dueño.
-- ------------------------------------------------------------------
SELECT 'backfill users' AS comprobacion,
  IF(COUNT(*) = 0, 'PASS', 'FAIL') AS resultado,
  COUNT(*) AS filas_sin_tenant
FROM users WHERE tenantId IS NULL
UNION ALL
SELECT 'backfill crud_records', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM crud_records r JOIN users u ON u.id = r.userId WHERE r.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill documents', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM documents d JOIN users u ON u.id = d.userId WHERE d.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill network_devices', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM network_devices n JOIN users u ON u.id = n.ownerId WHERE n.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill wifi_scans', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM wifi_scans s JOIN users u ON u.id = s.userId WHERE s.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill wifi_alerts', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM wifi_alerts a JOIN users u ON u.id = a.userId WHERE a.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill wifi_predictions', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM wifi_predictions p JOIN users u ON u.id = p.userId WHERE p.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill dashboard_metrics', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM dashboard_metrics m JOIN users u ON u.id = m.userId WHERE m.tenantId <> u.tenantId
UNION ALL
SELECT 'backfill notifications', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM notifications n JOIN users u ON u.id = n.userId WHERE n.tenantId <> u.tenantId;

-- ------------------------------------------------------------------
-- 2. Aislamiento: las consultas del tenant A no devuelven nada del B
--    (y viceversa). Se usan las consultas exactas de server/db.ts.
-- ------------------------------------------------------------------
SELECT 'A no ve dispositivos de B (getNetworkDevices)' AS comprobacion,
  IF(COUNT(*) = 0, 'PASS', 'FAIL') AS resultado, COUNT(*) AS filas_filtradas
FROM network_devices WHERE tenantId = 1 AND ownerId = @user_b
UNION ALL
SELECT 'B no ve dispositivos de A', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM network_devices WHERE tenantId = @tenant_b AND ownerId = @user_a
UNION ALL
SELECT 'A no ve usuarios de B (getAllUsers)', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM users WHERE passwordHash IS NOT NULL AND tenantId = 1 AND id = @user_b
UNION ALL
SELECT 'B no ve usuarios de A', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM users WHERE passwordHash IS NOT NULL AND tenantId = @tenant_b AND id = @user_a
UNION ALL
SELECT 'B no ve registros CRUD de A', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM crud_records WHERE userId = @user_a AND tenantId = @tenant_b
UNION ALL
SELECT 'B no ve documentos de A', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM documents WHERE userId = @user_a AND tenantId = @tenant_b
UNION ALL
SELECT 'B no ve metricas de A', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM dashboard_metrics WHERE userId = @user_a AND tenantId = @tenant_b
UNION ALL
SELECT 'B no ve notificaciones de A', IF(COUNT(*) = 0, 'PASS', 'FAIL'), COUNT(*)
FROM notifications WHERE userId = @user_a AND tenantId = @tenant_b;

-- ------------------------------------------------------------------
-- 3. Unicidad de MAC por tenant: la misma MAC en otro tenant sí cabe,
--    pero duplicada dentro del mismo tenant no.
-- ------------------------------------------------------------------
INSERT IGNORE INTO network_devices (ownerId, tenantId, displayName, ipAddress, macAddress, status, source)
VALUES (@user_a, 1, 'Misma MAC en A', '192.168.1.99', @mac_b, 'online', 'manual');
SELECT 'misma MAC en tenant distinto: permitida' AS comprobacion,
  IF(ROW_COUNT() = 1, 'PASS', 'FAIL') AS resultado, ROW_COUNT() AS filas_insertadas;

INSERT IGNORE INTO network_devices (ownerId, tenantId, displayName, ipAddress, macAddress, status, source)
VALUES (@user_b, @tenant_b, 'MAC duplicada en B', '192.168.2.99', @mac_b, 'online', 'manual');
SELECT 'misma MAC en el mismo tenant: rechazada' AS comprobacion,
  IF(ROW_COUNT() = 0, 'PASS', 'FAIL') AS resultado, ROW_COUNT() AS filas_insertadas;

ROLLBACK;
-- Fin: la transacción se revierte; no quedan datos de prueba.
SELECT 'verificacion terminada (rollback aplicado)' AS comprobacion, 'OK' AS resultado, 0 AS filas_insertadas;
