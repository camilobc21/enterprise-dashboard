# Enterprise Dashboard

Panel de gestión para una pyme con métricas, CRUD genérico, documentos,
notificaciones, chat con IA (con clave propia), inventario de dispositivos de
red y análisis WiFi 2.4 GHz con un ESP32 que escanea y alimenta un backend
Flask. El módulo diferencial es el WiFi/ESP32 + inventario de red; el resto
es un panel de gestión estándar.

> **Estado honesto (2026-12-07):** prototipo avanzado, no un producto
> terminado. Funciona en local para un solo usuario/empresa. **No está listo
> para producción ni para venderse a terceros:** faltan controles de
> seguridad (ver "Limitaciones conocidas"), no hay CI/CD, el restore del
> backup nunca se ha probado en un MySQL real, y no hay facturación real.
> Los backups y las purgas SÍ están programados desde diciembre de 2026
> (ver `docs/backups-y-purga.md`): backup diario 03:00 y purga de escaneos
> domingos 04:00 en el servicio `maintenance` de Docker Compose, y purga
> de sesiones revocadas cada 24 h dentro del servidor Node. La base
> multi-tenant existe desde la migración 0009 (ver `docs/multitenant.md`),
> pero todavía no hay facturación real: los planes existen solo como
> catálogo (ver `docs/billing.md`).
> Las auditorías de diciembre de 2026 (`auditoria-enterprise-dashboard.md`,
> `auditoria-empresarial-enterprise-dashboard.md`,
> `auditoria-ingenieria-enterprise-dashboard.md`) detallan los hallazgos y
> la hoja de ruta. No hay exportación a Excel: solo PDF y CSV.

---

## Stack

| Capa | Tecnología |
|---|---|
| Frontend | React 19, Tailwind 4, wouter, Recharts, shadcn/ui |
| API | Express 4 + tRPC 11 (tipado de extremo a extremo, Zod en el borde) |
| Base de datos | MySQL 8 + Drizzle ORM (migraciones en `drizzle/`) |
| Tiempo real | Socket.IO (notificaciones) |
| WiFi | ESP32 (`esp32_wifi_dashboard.ino`) → Flask (`app.py`) → MySQL |
| Auth | JWT local (scrypt + sal). **No hay auth de Manus ni OAuth.** |

## Cómo levantar en local

Requisitos: Node 20+, pnpm, MySQL 8 (XAMPP sirve) y, opcionalmente,
Python 3.12 para Flask.

```bash
pnpm install
cp .env.example .env   # edita los valores; nunca subas .env a Git
pnpm db:push           # genera y aplica las migraciones de Drizzle
pnpm dev               # http://localhost:3000
```

Variables en `.env.example` (sin valores reales):

- `DATABASE_URL` — conexión MySQL.
- `JWT_SECRET` — secreto para firmar las sesiones JWT. Genera uno largo y aleatorio.
- `ESP32_API_KEY` — token compartido entre el ESP32 y Flask; se envía como
  encabezado `X-ESP32-Key`. El mismo valor va en la constante `API_KEY` del `.ino`.
- `FLASK_API_URL` — URL del backend Flask, p. ej. `http://127.0.0.1:5000`.
- `DASHBOARD_ORIGINS` — orígenes permitidos por CORS en Flask.
- `LOCAL_STORAGE_DIR` — carpeta local para documentos subidos.
- `LOCAL_NETWORK_DISCOVERY` / `LOCAL_NETWORK_ACTIVE_DISCOVERY` — inventario
  de red por caché ARP (solo red privada administrada).

### Backend Flask (módulo WiFi)

```bash
pip install -r requirements.txt
python app.py   # http://127.0.0.1:5000
```

El ESP32 hace `POST /api/scan` con el encabezado `X-ESP32-Key`; Flask
guarda el escaneo en MySQL y expone `GET /api/dashboard`, que el servidor
Node consume vía `server/_core/flaskClient.ts`. Detalles y formato del
cuerpo en `ESP32_WIFI_SETUP.md` y `FLASK_INTEGRATION.md`.

**Las "predicciones" WiFi son estimaciones, no un modelo de IA:** Flask
calcula el canal óptimo y la confianza con fórmulas sobre la densidad de
redes observada (`app.py`, `tipo: "estimacion"`). La confianza crece con el
tamaño de la muestra y nunca se presenta como certeza. El panel principal
muestra solo las métricas reales del usuario (`dashboard.getMetrics`); sin
datos, muestra "Sin datos todavía", nunca cifras ni gráficos de ejemplo.

### Primer administrador

El registro está abierto, pero **el primer usuario ya no nace admin**.
El administrador inicial se designa con `ADMIN_EMAIL` en `.env`: el
usuario que se registre con ese correo nace con rol `admin`; todos los
demás registros nacen como usuarios normales.

```bash
ADMIN_EMAIL=admin@ejemplo.com
```

Si `ADMIN_EMAIL` no está definido, no existe ningún admin hasta que se
designe uno manualmente en MySQL:

```sql
UPDATE users SET role = 'admin' WHERE email = 'admin@ejemplo.com';
```

Un admin existente también puede cambiar el rol desde el panel
(`/admin`, `users.updateRole`); el último admin no puede quitarse el rol
a sí mismo.

## Módulos

- **Dashboard** (`client/src/pages/Dashboard.tsx`) — métricas del usuario.
- **CRUD genérico** (`/crud`), **Documentos** (`/documents`),
  **Notificaciones** (`/notifications`), **Admin/usuarios** (`/admin`).
- **Chat con IA** (`/ai`) — proveedor configurable con clave API propia
  (BYOK); las claves se cifran con AES-256-GCM.
- **Dispositivos de red** (`/network-devices`) — inventario por ARP,
  compartido entre todos los usuarios autenticados (sin aislamiento por usuario).
- **WiFi** (`/wifi-analysis`, `/wifi-networks`, `/wifi-trends`) — canales,
  redes detectadas, tendencias y alertas desde los escaneos del ESP32.
- **Exportación** (`server/routers/export.ts`) — reportes WiFi en **PDF** e
  histórico en **CSV**. No hay exportación Excel.

## Estructura

```
client/src/pages/     ← páginas (14 rutas en client/src/App.tsx)
client/src/components/ ← componentes, incluidos 53 de shadcn/ui
server/routers/       ← 13 routers tRPC (ver server/routers.ts)
server/_core/         ← Express, tRPC, Flask client, Socket.IO, env
server/db.ts          ← consultas Drizzle
drizzle/              ← esquema (15 tablas) y migraciones 0000–0009
app.py                ← backend Flask (WiFi)
esp32_wifi_dashboard.ino ← firmware ESP32
shared/               ← constantes y tipos compartidos
```

**Tablas (15):** `users`, `dashboard_metrics`, `audit_logs`,
`notifications`, `documents`, `network_devices`, `ai_conversations`,
`ai_messages`, `ai_provider_configs`, `crud_records`, `wifi_scans`,
`wifi_channels`, `wifi_alerts`, `wifi_predictions`, `organizations`,
`plans` (las dos últimas son la base multi-tenant y el catálogo de
planes, migración 0009; ver `docs/multitenant.md` y `docs/billing.md`).

**Routers tRPC (13):** `system`, `auth`, `dashboard`, `notifications`,
`documents`, `ai`, `crud`, `audit`, `users`, `wifi`, `export`, `alerts`,
`networkDevices`.

## Scripts

| Comando | Qué hace |
|---|---|
| `pnpm dev` | Desarrollo (Node + Vite) |
| `pnpm build` | `vite build` + bundle del servidor |
| `pnpm start` | Producción desde `dist/` |
| `pnpm check` | `tsc --noEmit` |
| `pnpm test` | Vitest (unitarios con mocks) |
| `pnpm db:push` | Genera y aplica migraciones |
| `pnpm format` | Prettier |

## Limitaciones conocidas (no ignorar antes de exponerlo)

- **Seguridad:** el hash de contraseña se devuelve en `auth.me`/`users.*`
  y se guarda en `localStorage`; la mayoría de endpoints por ID no
  verifican propiedad del recurso; Socket.IO acepta el `userId` que el
  cliente declara; sesiones JWT de 1 año sin revocación; registro abierto
  (el admin inicial se designa con `ADMIN_EMAIL`, ver "Primer
  administrador"); descarga de documentos sin autenticación.
  Ver auditoría empresarial §4.
- **Despliegue:** `docker-compose.yml` y `render.yaml` están en revisión;
  no hay CI/CD ni `.github/`. `DIAGNOSTIC_REPORT.json` (julio 2026) está
  desactualizado: hay que regenerarlo.
- **Datos:** backups y purgas programados desde diciembre de 2026 (ver
  `docs/backups-y-purga.md`): backup diario 03:00 y purga de escaneos
  domingos 04:00 en el servicio `maintenance` de Docker Compose; purga de
  sesiones revocadas cada 24 h dentro de Node. Pendiente: probar el
  restore contra un MySQL real. Un escaneo cada 30 s escribe
  ~40.000 filas/día en las tablas WiFi. Sin paginación en `getAllUsers` y
  `getNetworkDevices`. Los errores de los routers WiFi se silencian
  devolviendo `[]`/`null`, así que la UI no distingue "sin datos" de
  "servicio caído".
- **Privacidad (Ley 1581 de 2012, Colombia):** política de privacidad en
  `docs/politica-privacidad.md` y en la página pública `/privacidad`; el
  registro exige aceptar la política (`users.privacyPolicyAcceptedAt`,
  migración `0008`); el titular exporta sus datos en JSON y elimina su
  cuenta (contraseña + escribir ELIMINAR) desde `/mi-cuenta`
  (`server/routers/privacy.ts`). Limitaciones: los archivos físicos de
  los documentos no se borran automáticamente (solo sus metadatos) y los
  escaneos WiFi del servicio Flask quedan fuera de la exportación; los
  `[PLACEHOLDERS]` de la política deben reemplazarse por los datos reales
  del responsable antes de ofrecer el sistema a terceros.
- **Flujos sin validar de extremo a extremo:** el login que no entra al
  dashboard tras iniciar sesión, la detección ARP sin registros reales en
  Windows/XAMPP y el error 404 del chat con proveedor configurado (ver
  `todo.md`).

## Licencia

Proyecto privado de `camilobc21`. Sin licencia pública.
