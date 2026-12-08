# Enterprise Dashboard — TODO

Estado real a 2026-12-07 (rama `fix/auditoria-criticos`). Las cifras antiguas
("8 tablas", "7 routers", "Exportación Excel") eran falsas y se corrigen aquí.

## Estado real

- **15 tablas** MySQL (`drizzle/schema.ts`): `users`, `dashboard_metrics`,
  `audit_logs`, `notifications`, `documents`, `network_devices`,
  `ai_conversations`, `ai_messages`, `ai_provider_configs`, `crud_records`,
  `wifi_scans`, `wifi_channels`, `wifi_alerts`, `wifi_predictions`,
  `organizations`, `plans` (las dos últimas: base multi-tenant y catálogo
  de planes, migración 0009, 2026-12-07; ver `docs/multitenant.md`).
- **13 routers tRPC** (`server/routers.ts`): `system`, `auth`, `dashboard`,
  `notifications`, `documents`, `ai`, `crud`, `audit`, `users`, `wifi`,
  `export`, `alerts`, `networkDevices`.
- **Exportación: solo PDF y CSV** (`server/routers/export.ts`). No existe
  exportación Excel ni dependencia `xlsx`.
- **Auth: JWT local** (scrypt + sal). No hay OAuth ni auth de Manus.
- **WiFi: estimaciones, no IA.** Flask calcula el canal óptimo y la
  confianza con fórmulas sobre la densidad de redes (`tipo: "estimacion"`).
- **14 rutas** en el cliente (`client/src/App.tsx`).

## Hecho

- [x] Backend Express + tRPC 11 con Zod en el borde
- [x] MySQL + Drizzle ORM, 10 migraciones (0000–0009; la 0008 es Ley 1581 y la 0009 es la base multi-tenant)
- [x] Autenticación JWT local + roles (admin/usuario)
- [x] Dashboard, CRUD genérico, documentos, notificaciones, admin
- [x] Chat con IA con proveedor configurable y clave propia (BYOK, claves cifradas AES-256-GCM)
- [x] Notificaciones en tiempo real (Socket.IO)
- [x] Inventario de dispositivos de red por ARP
- [x] Módulo WiFi: ESP32 → Flask `/api/scan` → MySQL → páginas de análisis, redes y tendencias
- [x] Exportación de reportes WiFi en PDF y de histórico en CSV
- [x] Corrección auditoría WiFi (rama `fix/auditoria-criticos`): token `X-ESP32-Key`
      en `/api/scan` y `/api/dashboard` de Flask, CORS restringido a `DASHBOARD_ORIGINS`,
      confianza calculada por tamaño de muestra con `tipo: "estimacion"`
- [x] Honestidad de datos (2026-12-07): Dashboard sin datos inventados (usa
      `dashboard.getMetrics`, estado vacío "Sin datos todavía"); rótulos "IA Pro" /
      "predicciones de IA" corregidos a "estimación" en WiFiAnalysis, WiFiTrends
      y WiFiNetworks; ruta `/crud` duplicada eliminada; código muerto Manus
      eliminado (`server/_core/heartbeat.ts`, `map.ts`, `llm.ts`,
      `voiceTranscription.ts`, `imageGeneration.ts`, `dataApi.ts`,
      `client/public/__manus__/debug-collector.js` y su plugin en `vite.config.ts`)
- [x] README reescrito como documentación del producto real
- [x] CI en GitHub Actions (`.github/workflows/ci.yml`: tsc, ESLint, vitest, build, tests Flask, `pnpm audit` en continue-on-error) + Husky + lint-staged (pre-commit: `eslint --fix` + `prettier --write`). OJO: el workflow existe en el repo pero GitHub devolvió 403 al subirlo con la App (no tiene permiso `workflows`); hay que subirlo a mano por la web (ver auditoría final §5).
- [x] Tests reales contra MySQL 8.0 (17 de integración en `server/integration/`: auth, aislamiento CRUD, revocación de sesión, escaneo WiFi) + 2 E2E HTTP (login → dashboard → logout) + cobertura v8 medida (`pnpm test:coverage`, `pnpm test:integration:coverage`). Corrección incluida: `drizzle/0006` usaba sintaxis solo-MariaDB y rompía `drizzle-kit migrate` en MySQL 8.0.
- [x] Docker verificado: builds de `Dockerfile` y `Dockerfile.flask` pasan (app responde 200 en `/`, Flask 503 honesto sin MySQL), `docker compose config` válido, hadolint 0 hallazgos, `docs/docker.md`. Fix H1: el parche wouter se aplica de verdad (`patchedDependencies` bajo la clave `pnpm` + `COPY patches/` antes de `pnpm install` + lock con el hash del parche).
- [x] Firmware ESP32: ArduinoJson 6 → 7.4.3 (`JsonDocument`) + OTA con ArduinoOTA (desactivada por defecto, sin `OTA_PASSWORD` no se inicia); compilación verificada 1.128.495 bytes, 0 warnings (`docs/firmware.md`, `ESP32_WIFI_SETUP.md` §9). Sin probar en hardware real.
- [x] Backups y purgas programados: servicio `maintenance` en `docker-compose.yml` (backup MySQL diario 03:00, purga de escaneos domingos 04:00) + purga de `revoked_sessions` cada 24 h dentro de Node (`server/_core/sessionCleanup.ts`); Render documentado (Paso 8 + bloque comentado en `render.yaml`). Ver `docs/backups-y-purga.md`. Restore contra MySQL real: verificado en la integración final (ver DIAGNOSTIC_REPORT.json).
- [x] Auditoría del servidor escrita de verdad: `recordAuditEvent` en registro, login (éxito y fallo), logout, cambio de rol, borrado de usuario, borrado CRUD y borrado de documento; endpoint `audit.logAction` eliminado (el cliente podía escribir entradas falsas).
- [x] Rate limiting compartido con Redis (2026-12-07, auditoría final):
      `ioredis` + `REDIS_URL`; Express (`apiLimiter` 100/min, `loginLimiter`
      5/min), login/registro tRPC y escaneos Flask (1/10 s) comparten el
      contador entre instancias; sin `REDIS_URL` o si Redis cae, fallback
      en memoria con warning (docs/rate-limiting.md). Servicio `redis`
      en `docker-compose.yml`, `REDIS_URL` en `.env.example` y bloque
      opcional en `render.yaml`.
- [x] Generador de diagnóstico nuevo (`scripts/generate-diagnostic-report.mjs`): ejecuta comprobaciones reales y escribe `DIAGNOSTIC_REPORT.json`; el generador viejo de Manus (`scripts/diagnostic.mjs`) eliminado.

## Pendiente (sin validar o sin hacer)

### Flujos sin validar de extremo a extremo
- [ ] Corregir el flujo de sesión y redirección que impide acceder al dashboard tras iniciar sesión
- [ ] Confirmar desde un segundo dispositivo que la dirección LAN abre el dashboard local
- [ ] Diagnosticar y corregir la falta de registros reales tras la detección de dispositivos en Windows/XAMPP
- [ ] Ejecutar `pnpm network:repair` en Windows/XAMPP y confirmar que existe la tabla `network_devices`
- [ ] Validar una detección ARP real que inserte filas en `network_devices` y se muestre para administrador y usuario
- [ ] Crear `ai_provider_configs` en MySQL/XAMPP para guardar la configuración cifrada de IA
- [ ] Diagnosticar y corregir el error 404 del chat al invocar el proveedor de IA configurado
- [ ] Migrar `ai_provider_configs` existente para soportar proveedores activos y validar editar, activar y eliminar en XAMPP
- [ ] Actualizar el modelo sugerido de Groq y validar que el proveedor configurado pueda responder en el chat

### Seguridad (auditoría empresarial §4, P0/P1)
- [ ] Proyectar DTO sin `passwordHash` en `auth.me`/`users.*` y no persistir el usuario en `localStorage`
- [ ] Comprobación de propiedad en todos los accesos por ID (CRUD, documentos, métricas, notificaciones, alertas, auditoría)
- [ ] Corregir el bug `&&` en `getUserCRUDRecords` (usar `and()` de Drizzle)
- [ ] Verificar el JWT en el handshake de Socket.IO
- [ ] Sesiones cortas con revocación (hoy: JWT de 1 año)
- [ ] Cerrar el registro o verificar correo; el primer usuario no debe ser admin automáticamente
- [ ] Auth en la descarga de documentos (`/manus-storage/*`) y validar tipo/tamaño en la subida

### Ingeniería (auditoría de ingeniería §4)
- [ ] Enviar `X-ESP32-Key` desde `ESP32_API_KEY` en `server/_core/flaskClient.ts` (bloquea el merge: sin esto, al mezclar, Node recibe 401 de Flask)
- [ ] Actualizar `tests/test_flask_api.py` para el token y añadir test de 401 sin token
- [ ] Propagar errores como `TRPCError` en los routers WiFi en vez de devolver `[]`/`null` en silencio; `getHistory` debe respetar `timeRange`
- [ ] Caché/single-flight en `flaskClient` (hoy: 8 GET completos a Flask por vista WiFi)
- [ ] Pool MySQL con recuperación ante caída; validar env al arrancar (fail-fast)
- [ ] Fallar al arrancar en producción si no existe `dist/public` (hoy sirve el directorio del proyecto)
- [ ] No cambiar de puerto en silencio si el 3000 está ocupado
- [ ] Paginación en `getAllUsers` y `getNetworkDevices`
- [x] Firmware ESP32: reconexión WiFi no bloqueante, watchdog, OTA, NTP (OTA y ArduinoJson 7 hechos 2026-12-07; ver "Hecho")

### DevOps, datos y producto
- [x] CI en GitHub Actions (`pnpm check`, `pnpm test`, `pnpm build`, `npm audit`) + Dependabot (ver "Hecho"; el workflow aún hay que subirlo a mano a GitHub por el 403)
- [x] Dockerfile real; `docker-compose.yml` sin secretos por defecto; `render.yaml` con MySQL (hoy pide PostgreSQL) — builds verificados (ver "Hecho", Docker)
- [x] Backups programados de MySQL + purga de escaneos WiFi de más de 90 días (ver "Hecho"; restore verificado en la integración final)
- [x] Regenerar `DIAGNOSTIC_REPORT.json` (el actual es de julio 2026) y corregir los errores de consola — regenerado con el generador nuevo en la integración final
- [ ] Logger estructurado, health check real (`/health` con MySQL + Flask) y observabilidad mínima
- [x] Cumplimiento Ley 1581 de 2012: política de privacidad, consentimiento, borrado y exportación de datos del titular (hecho 2026-12-07, rama `fix/auditoria-criticos`: `docs/politica-privacidad.md`, `/privacidad`, `/mi-cuenta`, `server/routers/privacy.ts`, migración `0008`; quedan los placeholders del responsable por reemplazar y la purga manual de archivos físicos)
- [x] Tests de integración/E2E de login, CRUD, documentos, chat y WiFi; cobertura medida (17 de integración + 2 E2E; cobertura medida 31–37 % global; faltan tests reales de AI, documentos, export, sockets y storage)
- [x] Base multi-tenant (2026-12-07, migración 0009): `organizations` +
  `plans`, `tenantId` en 9 tablas, backfill al tenant por defecto,
  aislamiento en consultas y en Flask (`persist_scan`), unicidad de MAC
  por tenant. Ver `docs/multitenant.md`. Pendiente: invitaciones, roles
  por tenant, límites del plan y facturación real (ver `docs/billing.md`).
- [ ] Multi-tenant completo y facturación real (fase 3, solo si se vende a terceros)

## No se hará (decidido)

- Exportación Excel: no existe y no está en el alcance; PDF y CSV cubren los reportes.
- Auth Manus/OAuth: eliminada; el producto usa JWT local.
- "IA" en el módulo WiFi: las estimaciones son fórmulas; no se presentarán como modelo de IA.
