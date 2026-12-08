# API — enterprise-dashboard

Documentación de las dos APIs del proyecto, suficiente para integrar un
cliente nuevo sin leer el código. Estado: diciembre de 2026.

| API | Base URL (desarrollo) | Descripción |
| --- | --- | --- |
| Flask (WiFi) | `http://localhost:5000` | Recibe escaneos del ESP32, los guarda en MySQL y sirve el dashboard WiFi. |
| Node / tRPC | `http://localhost:3000/api/trpc` | API principal del dashboard (auth, usuarios, WiFi, documentos, chat IA…). |

> **Versionado Flask (A5):** las rutas existen en dos formas, `/api/*` y
> `/api/v1/*`, que apuntan a los mismos handlers. Las rutas sin versión se
> mantienen por compatibilidad con el firmware y el cliente Node actuales.
> El próximo cambio incompatible debe crear `/api/v2/*` y dejar `/api/v1/*`
> funcionando.

---

## 1. API Flask (WiFi)

### 1.1 Autenticación

Todas las rutas salvo `/api/health` y `/api/metrics` exigen el token
compartido del ESP32:

```
X-ESP32-Key: <valor de ESP32_API_KEY en el .env del servidor Flask>
```

- Sin encabezado o con valor incorrecto: `401 {"ok": false, "error": "No autorizado"}`.
- Si el servidor no tiene `ESP32_API_KEY` configurada, rechaza todo
  (falla cerrado, nunca abierto).
- El cliente Node debe enviar la misma clave: la toma de su variable
  `ESP32_API_KEY` (ver `server/_core/flaskClient.ts`).

CORS: solo acepta los orígenes de `DASHBOARD_ORIGINS`
(por defecto `http://localhost:5173,http://127.0.0.1:5173`).

### 1.2 Límites

- **Cuerpo máximo:** 1 MB (`MAX_CONTENT_LENGTH`). Si se supera, Flask
  responde `413 {"ok": false, "error": "Cuerpo demasiado grande (máximo 1 MB)."}`.
- **Rate limiting:** máximo **1 escaneo aceptado por dispositivo cada
  10 s** (en memoria, por `device_id` o IP). Si se supera:
  `429 {"ok": false, "error": "Demasiados escaneos…", "retry_after_seconds": 7.3}`
  con encabezado `Retry-After`. Solo los escaneos aceptados consumen
  cuota; los rechazados por auth o validación, no.
- **Validación de entrada** (`POST /api/scan`, hallazgo I1): canal 1–13,
  RSSI entre −100 y 0 dBm, BSSID con formato MAC, máximo 50 redes por
  escaneo. Si algo es inválido:
  `400 {"ok": false, "error": "Payload inválido", "details": ["…"]}`.

### 1.3 Endpoints

#### `GET /api/health` · `GET /api/v1/health`

Comprueba la base de datos de verdad (no responde "OK" fijo).

Sin autenticación.

Respuesta `200`:

```json
{
  "ok": true,
  "db": "connected",
  "status": "running",
  "timestamp": "2026-12-07T21:00:00.123456"
}
```

Si MySQL no responde: `503 {"ok": false, "db": "disconnected", "status": "…"}`.

#### `POST /api/scan` · `POST /api/esp_scan` · `POST /api/v1/scan`

Recibe un escaneo del ESP32, lo persiste en MySQL (`wifi_scans`,
`wifi_channels`, `wifi_alerts`, `wifi_predictions`) y actualiza el
último escaneo en memoria que sirve `/api/dashboard`.

Autenticación: `X-ESP32-Key` obligatoria.

Cuerpo (JSON):

```json
{
  "device_id": "esp32-scanner-01",
  "rssi_connected": -52,
  "timestamp_ms": 123456,
  "networks": [
    { "ssid": "MiWiFi", "bssid": "AA:BB:CC:DD:EE:FF", "rssi": -60, "channel": 6 },
    { "ssid": "Vecino", "bssid": "11:22:33:44:55:66", "rssi": -78, "channel": 1 }
  ]
}
```

| Campo | Tipo | Reglas |
| --- | --- | --- |
| `device_id` | string | Opcional. Texto no vacío, máx. 128 caracteres. Identifica el dispositivo para el rate limiting. |
| `rssi_connected` | number | Opcional. RSSI de la red a la que está conectado el ESP32, entre −100 y 0. |
| `timestamp_ms` | number | Opcional. `millis()` del ESP32 (tiempo desde el encendido, no hora real). El servidor guarda su propia hora. |
| `timestamp_epoch` | number | Opcional. Segundos epoch (UTC) del ESP32 con NTP sincronizado; solo se envía si la hora ya sincronizó. El servidor guarda su propia hora. |
| `timestamp_iso` | string | Opcional. Hora ISO 8601 UTC del ESP32 con NTP sincronizado; solo se envía si la hora ya sincronizó. |
| `networks` (o `redes`) | array | Opcional (vacío = escaneo sin redes). Máximo 50 elementos. |
| `networks[].ssid` | string | Opcional. Máx. 32 caracteres. |
| `networks[].bssid` | string | Opcional. Formato MAC: `AA:BB:CC:DD:EE:FF` (también admite guiones). |
| `networks[].rssi` | number | Opcional. Entre −100 y 0 dBm. |
| `networks[].channel` / `canal` | integer | Opcional. Entre 1 y 13 (2.4 GHz). |

Respuesta `201`:

```json
{ "ok": true, "scan_id": 41, "received": 2, "device_id": "esp32-scanner-01" }
```

Errores: `400` JSON inválido o payload inválido (con `details`),
`401` sin token válido, `429` rate limiting, `503` si MySQL falla.

Ejemplo con curl:

```bash
curl -X POST http://localhost:5000/api/v1/scan \
  -H "Content-Type: application/json" \
  -H "X-ESP32-Key: $ESP32_API_KEY" \
  -d '{"device_id":"esp32-test","rssi_connected":-52,
       "networks":[{"ssid":"Lab","bssid":"AA:BB:CC:DD:EE:FF","rssi":-60,"channel":6}]}'
```

#### `GET /api/dashboard` · `GET /api/v1/dashboard`

Último escaneo procesado (resumen, redes, canales, alertas y predicción)
más el histórico real de escaneos leído de MySQL (`wifi_scans` +
`wifi_channels`).

Autenticación: `X-ESP32-Key` obligatoria.

**Parámetros de rango (histórico):**

| Parámetro | Valores | Efecto |
| --- | --- | --- |
| `rango` | `24h`, `7d`, `30d` | Solo escaneos con `timestamp` dentro de ese rango. |
| `horas` | entero 1–2160 | Como `rango`, pero con N horas exactas. Tiene prioridad sobre `rango` si vienen los dos. |
| `limite` | entero 1–1000 | Máximo de escaneos devueltos (por defecto 200, siempre los más recientes). |

Sin parámetros se devuelven los últimos 200 escaneos, ordenados por
tiempo ascendente. Un valor inválido (`?rango=1y`, `?horas=abc`) responde
`400 {"ok": false, "error": "…"}`.

Sin escaneos todavía: `200 {"ok": true, "sin_datos": true, …}` con las
listas vacías.

Respuesta `200` (con datos):

```json
{
  "ok": true,
  "sin_datos": false,
  "ultimo_escaneo": {
    "id": 41,
    "dispositivo": "esp32-scanner-01",
    "total_redes": 2,
    "canal_optimo": 6,
    "saturacion_general": 15.0,
    "ocupacion_espectral": 18.0,
    "perdida_paquetes": 5.2,
    "tendencia_ia": 1,
    "timestamp": "2026-12-07T21:00:00.123456"
  },
  "redes": [ { "ssid": "Lab", "bssid": "AA:BB:CC:DD:EE:FF", "rssi": -60, "channel": 6 } ],
  "canales": [
    { "canal": 6, "cantidad_redes": 1, "saturacion": 15.0, "ocupacion_espectral": 20.0,
      "interferencia_adyacente": 5.2, "perdida_paquetes": 1.5, "riesgo_anomalia": 12.0, "anomalia": 0 }
  ],
  "alertas": [],
  "prediccion": {
    "canal_predicho": 6,
    "confianza": 0.54,
    "score_espectral": 85.0,
    "tipo": "estimacion",
    "detalle": "Estimación del canal óptimo basada en la densidad de redes de la observación actual. No es una medición del espectro ni una predicción de un modelo de IA."
  },
  "historico": [
    { "id": 39, "timestamp": "2026-12-07T20:00:00.123456", "total_redes": 3,
      "saturacion_general": 22.5, "ocupacion_espectral": 27.0, "perdida_paquetes": 5.0,
      "tendencia_ia": 1, "canal_optimo": 1,
      "canales": [ { "canal": 1, "saturacion": 30.0, "ocupacion_espectral": 40.0,
                     "interferencia_adyacente": 10.4, "perdida_paquetes": 3.0, "riesgo_anomalia": 24.0 } ] },
    { "id": 41, "timestamp": "2026-12-07T21:00:00.123456", "total_redes": 2,
      "saturacion_general": 15.0, "ocupacion_espectral": 18.0, "perdida_paquetes": 5.2,
      "tendencia_ia": 1, "canal_optimo": 6, "canales": [ { "canal": 6, "saturacion": 15.0, "…" } ] }
  ],
  "historico_completo": true,
  "anomalias_futuras": []
}
```

Cada punto de `historico` trae `id`, `timestamp`, `total_redes`,
`saturacion_general`, `ocupacion_espectral`, `perdida_paquetes`,
`perdida_paquetes_origen`, `mediciones`, `tendencia_ia`, `canal_optimo`
y `canales` (el estado por canal de ese escaneo, desde `wifi_channels`).
Es el histórico que usan las tendencias, el selector 24h/7d/30d y el
CSV histórico.

> **Si MySQL no responde**, el dashboard no se rompe: responde `200` con
> `historico` igual al último escaneo (`[ultimo_escaneo]`) y
> `"historico_completo": false`, para que el cliente sepa que ese punto
> único no es el histórico real y no lo trate como tendencia. Lo mismo
> ocurre con `sin_datos: true` (aún no hay escaneos), donde `historico`
> es `[]` y `historico_completo` es `false`.

> **Métricas "IA":** `confianza`, `perdida_paquetes`, `saturacion`,
> `tendencia_ia` y `riesgo_anomalia` son **estimaciones** calculadas a
> partir de la densidad de redes observada, no mediciones del espectro
> ni salida de un modelo de IA. La `confianza` crece con el tamaño de la
> muestra (`0.50 + nº de redes × 0.02`, tope 0.95) y nunca se presenta
> como certeza. El canal óptimo se elige siempre entre 1, 6 y 11 (los
> únicos que no se solapan en 2.4 GHz).

> **Mediciones reales del firmware (valores reales, 2026-12-08):** el
> firmware nuevo envía en cada escaneo `latencia_ms` (ping al gateway),
> `perdida_paquetes_medida` (%), `ocupacion_canal_pct` y
> `paquetes_por_canal` (escucha promiscua, solo el canal actual),
> `canal_medido` y `throughput_subida_kbps` (ver
> `docs/mediciones-reales.md`). Cuando vienen, `ultimo_escaneo` y cada
> punto de `historico` traen `mediciones` con esos valores y
> `perdida_paquetes_origen: "medido"`; el canal medido trae además
> `"medido": true` en `canales` (y en `historico[].canales`). Sin
> medida, el valor es `null` (nunca 0) y el origen es `"estimacion"`,
> con las fórmulas de antes. Un firmware antiguo no envía estos campos
> y todo sigue funcionando como estimación. Las medidas se guardan en
> `wifi_scans` (migración 0010) y viajan hasta la UI, que las etiqueta
> "medido" o "estimación" según el caso.

Nota: `ultimo_escaneo` vive en memoria del proceso Flask; si Flask se
reinicia, `/api/dashboard` queda vacío (`sin_datos: true`) hasta el
próximo escaneo. Los datos históricos sí están en MySQL.

#### `GET /api/metrics` · `GET /api/v1/metrics`

Métricas ligeras del servicio. Sin autenticación.

Respuesta `200`:

```json
{ "metrics": { "active_scans": 1, "status": "healthy" } }
```

`active_scans` es 1 si hay un escaneo en memoria, 0 si no. No es un
health check: para eso está `/api/health`.

### 1.4 Errores comunes

| Código | Significado | Causa típica |
| --- | --- | --- |
| 400 | Petición inválida | JSON roto o campo fuera de rango (ver `details`). |
| 401 | No autorizado | Falta `X-ESP32-Key` o no coincide con `ESP32_API_KEY`. |
| 413 | Cuerpo demasiado grande | Más de 1 MB. |
| 429 | Demasiados escaneos | Mismo dispositivo antes de 10 s; esperar `Retry-After`. |
| 503 | Servicio no disponible | MySQL caída o `DATABASE_URL` mal configurada. |

---

## 2. API Node / tRPC

Base: `http://localhost:3000/api/trpc`. Transporte HTTP con
[superjson](https://github.com/blitz-js/superjson) (fechas y tipos
preservados). Cliente de referencia: `client/src/lib/trpc.ts`, que
consume el tipo `AppRouter` (`server/routers.ts`) — los procedimientos
están tipados de extremo a extremo, así que el cliente TypeScript no
necesita esta documentación; este apartado es para clientes en otros
lenguajes o para depurar con curl.

### 2.1 Autenticación

Sesión JWT en cookie (`httpOnly`) tras `auth.login` / `auth.register`.
Los procedimientos `protected` exigen sesión (`401 UNAUTHORIZED` si
no la hay) y los `admin` exigen además `role: "admin"` (`403 FORBIDDEN`).

Llamada tRPC por HTTP (batch): `GET /api/trpc/<router>.<procedimiento>?batch=1&input={"0":{…}}`
para queries, `POST` con `{"0": {…}}` para mutations. La forma
recomendada es el cliente tRPC de TypeScript, no HTTP a mano.

### 2.2 Routers y procedimientos principales

| Router | Procedimiento | Tipo | Entrada clave | Qué devuelve |
| --- | --- | --- | --- | --- |
| `system` | `health` | query (público) | — | `{ ok: true }` |
| `auth` | `register` | mutation (público) | `{ name, email, password }` | Usuario creado + sesión |
| `auth` | `login` | mutation (público) | `{ email, password }` | Sesión (cookie) |
| `auth` | `me` | query (protegido) | — | Usuario actual o `null` |
| `auth` | `logout` | mutation (protegido) | — | Cierra la sesión |
| `users` | `getAll` | query (admin) | — | Todos los usuarios |
| `users` | `getUser` | query (protegido) | `{ id }` | Un usuario |
| `users` | `getCurrentUser` | query (protegido) | — | Usuario actual |
| `users` | `updateRole` | mutation (admin) | `{ id, role }` | Usuario actualizado |
| `users` | `deleteUser` | mutation (admin) | `{ id }` | Confirmación |
| `dashboard` | `getMetrics` | query (protegido) | — | Métricas KPI del usuario |
| `dashboard` | `createMetric` | mutation (protegido) | `{ metricName, metricType, value?, label?, description?, metadata? }` | Métrica creada |
| `dashboard` | `updateMetric` | mutation (protegido) | `{ id, … }` | Métrica actualizada |
| `wifi` | `getLastScan` | query (protegido) | — | Último escaneo (vía Flask) o `null` |
| `wifi` | `getHistory` | query (protegido) | `{ timeRange: "24h" \| "7d" \| "30d" }` | Histórico de escaneos |
| `wifi` | `getChannels` | query (protegido) | — | Canales del último escaneo |
| `wifi` | `getAlerts` | query (protegido) | `{ limit }` | Alertas recientes |
| `wifi` | `getPrediction` | query (protegido) | — | Predicción (estimación) o `null` |
| `wifi` | `getDashboard` | query (protegido) | — | Dashboard WiFi completo |
| `wifi` | `getTrends` | query (protegido) | — | Tendencias de 7 días |
| `wifi` | `getNetworks` | query (protegido) | — | Redes detectadas |
| `wifi` | `healthCheck` | query (protegido) | — | `{ ok, connected, hasData }` de Flask |
| `networkDevices` | `list` | query (protegido) | — | Dispositivos de red |
| `networkDevices` | `summary` | query (protegido) | — | Resumen por estado/tipo |
| `networkDevices` | `refreshLocalArp` | mutation (protegido) | — | Reescanea la LAN por ARP |
| `networkDevices` | `setTrusted` | mutation (protegido) | `{ id, trusted }` | Marca confianza |
| `notifications` | `getNotifications` | query (protegido) | `{ limit?, offset? }` | Notificaciones del usuario |
| `notifications` | `getUnread` | query (protegido) | — | No leídas |
| `notifications` | `markAsRead` | mutation (protegido) | `{ id }` | Marca como leída |
| `notifications` | `create` | mutation (protegido) | `{ title, message, type?, … }` | Notificación creada |
| `alerts` | `getAlerts` / `getUnreadAlerts` | query (protegido) | — | Notificaciones del usuario (tabla `notifications`) |
| `alerts` | `getWifiAlerts` | query (protegido) | `{ limit? }` | Alertas WiFi guardadas por Flask (tabla `wifi_alerts`), con severidad real y timestamp |
| `alerts` | `markAsRead` / `createAlert` | mutation (protegido) | `{ id }` / `{ … }` | Gestión de alertas |
| `alerts` | `getAlertStats` | query (protegido) | — | Estadísticas de alertas |
| `documents` | `getDocuments` / `getDocument` | query (protegido) | — / `{ id }` | Metadatos de archivos (S3) |
| `documents` | `upload` / `delete` | mutation (protegido) | `{ … }` / `{ id }` | Subida/borrado |
| `crud` | `getRecords` / `getRecord` | query (protegido) | `{ recordType?, … }` / `{ id }` | Registros genéricos |
| `crud` | `create` / `update` / `delete` | mutation (protegido) | `{ recordType, title, data?, … }` | CRUD genérico |
| `audit` | `getLogs` / `getUserLogs` | query (protegido) | `{ limit?, offset? }` | Registros de auditoría |
| `audit` | `logAction` | mutation (protegido) | `{ action, entityType, … }` | Escribe un log |
| `export` | `generateWiFiReportPDF` | mutation (protegido) | `{ … }` | PDF del reporte WiFi |
| `export` | `generateWiFiHistoryCSV` | mutation (protegido) | `{ rango?: "24h" \| "7d" \| "30d", horas?: number }` | CSV del histórico real de Flask (`GET /api/dashboard?rango=…`); si MySQL no responde, exporta solo el último escaneo con una nota y `historico_completo: false`, sin inventar filas |
| `export` | `generateAlertsReport` | mutation (protegido) | `{ … }` | Reporte de alertas |
| `ai` | `getProviderStatus` / `listProviderConfigs` | query (protegido) | — | Proveedores IA configurados |
| `ai` | `saveProviderConfig` / `activateProviderConfig` / `deleteProviderConfig` | mutation (admin) | `{ … }` | Configuración BYOK |
| `ai` | `testProviderConnection` | mutation (protegido) | `{ … }` | Prueba el proveedor |
| `ai` | `getConversations` / `getConversation` / `getMessages` | query (protegido) | — / `{ id }` | Historial de chat IA |
| `ai` | `createConversation` / `sendMessage` | mutation (protegido) | `{ … }` | Chat con el proveedor |
| `ai` | `analyzeWiFiData` / `generateReport` / `getRecommendations` / `analyzeInterference` / `predictAnomalies` | query/mutation (protegido) | `{ … }` | Análisis WiFi con IA |

Ejemplo con el cliente TypeScript:

```ts
import { trpc } from "./lib/trpc";

// Último escaneo WiFi (protegido: requiere sesión)
const scan = await trpc.wifi.getLastScan.query();

// Salud de Flask
const health = await trpc.wifi.healthCheck.query();
// → { ok: true, connected: true, hasData: true }
```

### 2.3 Relación Node ↔ Flask

El servidor Node no guarda escaneos: los procedimientos `wifi.*` llaman
a Flask por HTTP (`server/_core/flaskClient.ts`, `FLASK_API_URL`, por
defecto `http://localhost:5000`, 3 reintentos, timeout 10 s) con el
encabezado `X-ESP32-Key` tomado de `ESP32_API_KEY`. Si Flask está caído,
los procedimientos devuelven `null`/`[]` y registran el error (ver
hallazgo C-E3 de la auditoría de ingeniería: el manejo de errores
todavía esconde el fallo y debe propagar `TRPCError`).

#### Alertas WiFi → notificaciones (bloque C, 2026-12-08)

Flask guarda cada alerta de un escaneo en `wifi_alerts`
(`app.py: persist_scan`, con el dueño resuelto por `WIFI_OWNER_EMAIL` o
el primer admin). Node no recibe los escaneos por push, así que la
conversión a notificación ocurre cuando alguien lee el dashboard:
`wifi.getAlerts` y `wifi.getDashboard` llaman a
`syncWifiAlertNotifications` (`server/_core/wifiAlertSync.ts`), que lee
las filas recientes de `wifi_alerts` del tenant y por cada alerta sin
notificar crea una fila en `notifications` del usuario propietario y la
emite por Socket.IO con `notifyUser` (evento `notification:new` a la
sala `user:<id>`). La severidad se mapea tal cual: `critical` →
notificación `error`, `warning` → `warning`. La sincronización nunca
rompe la lectura que la dispara: si falla, se registra y se ignora.

**Dedupe:** una misma condición activa genera una sola notificación.
La clave es `wifi:<tipo>:<canal>:<severidad>` (el canal se extrae de la
descripción, porque `wifi_alerts` no tiene columna de canal) y no se
crea otra mientras exista una notificación sin leer con esa clave, o
una creada hace menos de 30 min. Si la condición desaparece y reaparece
después de esa ventana, se notifica de nuevo. Las filas marcadas
`resuelta` y las de hace más de 24 h no generan notificaciones.

**Lectura de alertas guardadas:** `alerts.getWifiAlerts({ limit? })`
devuelve las filas de `wifi_alerts` del usuario y su tenant, con su
severidad real (`info` | `warning` | `critical`) y su `timestamp`.

> **`anomalias_futuras` eliminado (bloque C, 2026-12-08):** el campo
> siempre era `[]` en `app.py` (`_empty_dashboard` y
> `_build_dashboard`) y ningún cliente lo usaba. No hay forma real de
> predecir anomalías futuras con los datos del escaneo —la `prediccion`
> que sí existe es solo una estimación del canal óptimo a partir de la
> densidad observada—, así que se eliminó del payload de Flask, del
> tipo `FlaskDashboardData` y de `wifi.getDashboard` en lugar de
> alimentarlo con valores inventados.

### 2.4 Errores tRPC

Los errores siguen el formato tRPC estándar: `{ error: { code, message } }`
con códigos `UNAUTHORIZED`, `FORBIDDEN`, `BAD_REQUEST`,
`INTERNAL_SERVER_ERROR`, etc. Las validaciones de entrada usan Zod:
un `input` inválido devuelve `BAD_REQUEST` con el detalle de Zod.

---

## 3. Observabilidad

- **Logger estructurado (Node):** `server/_core/logger.ts` (pino, JSON,
  niveles con `LOG_LEVEL`, `requestId` opcional). Ver la cabecera de ese
  archivo para el plan de migración de los `console.*` restantes.
- **Logs Flask:** `app.logger` (Werkzeug/Flask) registra cada escaneo
  guardado y cada fallo de persistencia.
- **Health checks:** `/api/health` (Flask, comprueba MySQL) y
  `system.health` (tRPC, responde `ok: true` sin comprobar dependencias;
  el health real es trabajo pendiente, A4).
