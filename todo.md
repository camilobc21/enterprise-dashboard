# Enterprise Dashboard — TODO

Estado real a 2026-12-07 (rama `fix/auditoria-criticos`). Las cifras antiguas
("8 tablas", "7 routers", "Exportación Excel") eran falsas y se corrigen aquí.

## Estado real

- **13 tablas** MySQL (`drizzle/schema.ts`): `users`, `dashboard_metrics`,
  `audit_logs`, `notifications`, `documents`, `network_devices`,
  `ai_conversations`, `ai_messages`, `ai_provider_configs`, `crud_records`,
  `wifi_scans`, `wifi_channels`, `wifi_alerts`, `wifi_predictions`.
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
- [x] MySQL + Drizzle ORM, 7 migraciones (0000–0006)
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
- [ ] Firmware ESP32: reconexión WiFi no bloqueante, watchdog, OTA, NTP

### DevOps, datos y producto
- [ ] CI en GitHub Actions (`pnpm check`, `pnpm test`, `pnpm build`, `npm audit`) + Dependabot
- [ ] Dockerfile real; `docker-compose.yml` sin secretos por defecto; `render.yaml` con MySQL (hoy pide PostgreSQL)
- [ ] Backups programados de MySQL + purga de escaneos WiFi de más de 90 días
- [ ] Regenerar `DIAGNOSTIC_REPORT.json` (el actual es de julio 2026) y corregir los errores de consola
- [ ] Logger estructurado, health check real (`/health` con MySQL + Flask) y observabilidad mínima
- [ ] Cumplimiento Ley 1581 de 2012: política de privacidad, consentimiento, borrado y exportación de datos del titular
- [ ] Tests de integración/E2E de login, CRUD, documentos, chat y WiFi; cobertura medida
- [ ] Multi-tenant y facturación (fase 3, solo si se vende a terceros)

## No se hará (decidido)

- Exportación Excel: no existe y no está en el alcance; PDF y CSV cubren los reportes.
- Auth Manus/OAuth: eliminada; el producto usa JWT local.
- "IA" en el módulo WiFi: las estimaciones son fórmulas; no se presentarán como modelo de IA.
