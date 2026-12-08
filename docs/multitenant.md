# Multi-tenant — base (migración 0009, 2026-12-07)

Cierra el hallazgo P2-4 de la auditoría final **solo en su parte de
aislamiento de datos**. La facturación real sigue sin existir (ver
`docs/billing.md`).

## Modelo

- **`organizations` (tenants):** `id`, `name`, `slug` único, `planSlug`
  (referencia a `plans.slug`, por defecto `'personal'`).
- **`plans`:** catálogo mínimo de planes. No es facturación, solo la
  descripción de los planes.
- **Tenant por defecto:** `id = 1`, `name = "Personal"`, `slug = "default"`,
  plan `personal`. Lo crea la migración 0009 y lo recrea
  `ensureDefaultTenant()` en `server/db.ts` si falta (p. ej. base creada
  con `db:push` sin aplicar la migración por SQL).
- **`tenantId` (NOT NULL, FK a `organizations.id`)** en: `users`,
  `crud_records`, `documents`, `network_devices`, `wifi_scans`,
  `wifi_alerts`, `wifi_predictions`, `dashboard_metrics`, `notifications`.

## Cómo funciona el aislamiento

1. **El `tenantId` viaja en la sesión:** `PublicUser` incluye `tenantId`
   (`server/db.ts`), y el contexto tRPC lo lleva en `ctx.user`
   (`server/_core/context.ts`, sin cambios: `getUserById` ya devuelve la
   proyección pública).
2. **Cada consulta filtra por tenant además de por usuario:**
   `getNetworkDevices`, `getAllUsers`, `getUserCRUDRecords`,
   `getUserDocuments`, `getUserDashboardMetrics`, `getUserNotifications`,
   `getUnreadNotifications` exigen `tenantId`. Las comprobaciones de
   propiedad por id (`getOwnedRecord`, `getOwnedDocument`, métricas,
   notificaciones, alertas) exigen además el mismo `tenantId`.
3. **Escrituras con tenant:** `createLocalUser` asigna el tenant por
   defecto si no se indica otro; `createCRUDRecord`,
   `createDashboardMetric`, `createNotification`, `createDocument` y
   `upsertDetectedNetworkDevices` reciben el `tenantId` del contexto.
4. **Unicidad de MAC por tenant:** en `network_devices` el índice único
   pasó de `(ownerId, macAddress)` a `(tenantId, macAddress)`. El mismo
   dispositivo puede existir en dos tenants distintos; dentro de un tenant
   no se duplica.
5. **Flask:** `persist_scan` resuelve el tenant del dueño
   (`_resolve_owner`, por `WIFI_OWNER_EMAIL` o primer admin) y guarda
   `tenantId` en `wifi_scans`, `wifi_alerts` y `wifi_predictions`. Sin la
   migración 0009 aplicada, la consulta del tenant falla y el escaneo se
   rechaza con 503 (falla cerrada, no silenciosa).

## Migración y backfill (0009)

`drizzle/0009_multitenant.sql` (generada con `drizzle-kit generate` y
reordenada a mano para que sea segura con datos):

1. Crea `plans` y `organizations`; siembra los planes `personal` (gratis)
   y `pro` (precio por definir) y la organización por defecto (id 1).
2. Añade `tenantId` como NULLABLE a las 9 tablas.
3. Backfill: cada fila toma el `tenantId` de su usuario dueño
   (`userId` o `ownerId`); los usuarios sin tenant van al tenant 1.
4. Dedup de `network_devices`: si dos dueños del mismo tenant tenían la
   misma MAC, se conserva solo el registro visto más recientemente
   (necesario antes de crear el índice único por tenant).
5. Convierte `tenantId` a NOT NULL, crea las FK y los índices.

Aplicar con `pnpm db:push` (o `drizzle-kit migrate`). **Es requisito
antes de desplegar este cambio:** sin ella, Node falla al leer
`users.tenantId` y Flask rechaza los escaneos.

> Nota: la línea `ALTER TABLE revoked_sessions ADD PRIMARY KEY(id)` que
> generó drizzle-kit se eliminó a mano de la 0009: el snapshot 0007 no
> registraba esa PK, pero el SQL 0007 sí la crea, así que en una base real
> ya existe. El snapshot 0009 ya la registra correctamente.

## Qué quedó verificado

- `npx tsc --noEmit`: sin errores.
- `npx vitest run`: 66/66 en verde, incluidos 11 tests nuevos de
  aislamiento en `server/routers/multitenant.test.ts` (el tenant B no ve
  ni modifica datos del tenant A a nivel de router, con la capa de datos
  mockeada) y los tests actualizados de `networkDevices` y `users`.
- Tests Flask (`python -m unittest discover tests`): 7/7, incluidos 3
  nuevos de `persist_scan` con cursor falso (el `tenantId` guardado es el
  del dueño, el del primer admin sin `WIFI_OWNER_EMAIL`, y 1 por defecto
  si el dueño no tiene tenant).
- `npx eslint` sobre los archivos tocados: 0 errores.
- **No verificado aquí:** la migración no se aplicó sobre un MySQL real
  (en este entorno no hay servidor MySQL) y el aislamiento a nivel de SQL
  no se ejecutó. Para verificarlo, correr
  `scripts/verify-multitenant-isolation.sql` contra una copia de la base
  después de aplicar la 0009: crea dos tenants con datos y comprueba que
  las consultas exactas de `server/db.ts` no devuelven filas del otro
  tenant.

## Qué falta exactamente (no está hecho)

| Pendiente | Esfuerzo estimado |
|---|---|
| **Invitaciones:** hoy no hay forma de crear un tenant nuevo desde la UI ni de invitar usuarios a uno existente. El registro (`auth.register`) siempre cae en el tenant por defecto; crear un tenant hoy es solo SQL (`INSERT INTO organizations ...` + asignar `tenantId` a los usuarios). | 1–2 días (endpoint + UI mínima + token de invitación) |
| **Roles por tenant:** el rol `admin` sigue siendo global. Un admin ve y gestiona solo usuarios de su tenant (eso sí está limitado), pero `countRegisteredAdmins` es global y no existe "admin del tenant A" como concepto distinto de "admin global". | 2–3 días (tabla `tenant_memberships` con rol por tenant, o `role` por tenant; revisar `countRegisteredAdmins` y `updateRole`/`deleteUser`) |
| **Cambio de tenant / varios tenants por usuario:** un usuario pertenece a un solo tenant; no hay selector de tenant ni pertenencia múltiple. | 3–5 días (tabla de membresías + selector en UI + `tenantId` activo en sesión) |
| **Límites del plan aplicados:** los límites (`maxUsers`, `maxDevices`) están en `plans.limits` como JSON, pero nada los comprueba: un tenant Personal puede tener 100 usuarios y 1.000 dispositivos. | 1 día (comprobación en registro y en `upsertDetectedNetworkDevices`) |
| **Facturación real:** ver `docs/billing.md`. Nada de cobro existe. | 1–2 semanas (Stripe/pasarela + webhooks + cambio de plan + facturas) |
| **Aislamiento en tablas no cubiertas:** `ai_conversations`/`ai_messages` y `audit_logs` no tienen `tenantId`. Hoy no filtran por tenant, pero tampoco fugan: las conversaciones se consultan por `userId` y el usuario pertenece a un solo tenant; los logs de auditoría solo los lee un admin de su propio tenant vía `getUserAuditLogs`, y `getAuditLogs` (global) no tiene router expuesto que lo llame sin filtro. Si se añade pertenencia multi-tenant, hay que añadir `tenantId` también aquí. | 1 día |
| **Borrado de tenant (Ley 1581):** no hay borrado en cascada ni exportación de los datos de un tenant. | 2–3 días (junto con la Ley 1581 pendiente) |
| **Tests de integración contra MySQL real:** los tests actuales usan mocks; un cambio de esquema o de query no se detecta sin ellos. | 2–3 días |

## Decisiones que se tomaron (y por qué)

- **Un solo tenant por usuario, sin tabla de membresías:** es el mínimo
  que aísla los datos sin reescribir auth ni sesiones. La membresía
  múltiple queda como trabajo futuro explícito.
- **`tenantId` NOT NULL en todas las tablas cubiertas:** no existe el
  dato "sin tenant". El backfill lo garantiza y el código no tiene ramas
  para `tenantId` nulo.
- **Admin global para no quedarse sin administradores:** el conteo de
  admins y la protección del último admin siguen siendo globales a
  propósito (ver comentario en `countRegisteredAdmins`). Cambiarlo exige
  roles por tenant.
- **Flask falla cerrado sin la migración:** si falta la columna
  `tenantId`, el escaneo devuelve 503 en vez de guardar datos sin tenant.
  Guardar sin tenant habría roto el invariante NOT NULL en la siguiente
  migración y dejado datos invisibles al backfill.
