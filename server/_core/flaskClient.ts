/**
 * Flask API Client - Robust Implementation
 * Cliente para comunicarse con la API Flask robusta
 * Incluye: reintentos, timeouts, logging, health checks
 *
 * Autenticación (auditoría 2026-12-07, hallazgo C1 / C-E1): Flask exige el
 * encabezado `X-ESP32-Key` con el valor de `ESP32_API_KEY` en `/api/scan` y
 * `/api/dashboard`. Se envía en TODAS las llamadas (también en health y
 * métricas) para no depender de qué ruta lo exige hoy. Sin la clave, Flask
 * responde 401 y eso nunca se arregla reintentando: los 401/403 no se
 * reintentan.
 *
 * Rendimiento (C-E4): `getDashboardData()` usa caché en memoria de 10 s con
 * single-flight: todas las funciones derivadas (`getLastScan`, `getChannels`,
 * `getAlerts`, `getPredictions`, `getHistory`,
 * `getDetectedNetworks`, `hasData`) comparten UNA sola llamada a
 * `/api/dashboard` por ventana de 10 s. Una vista WiFi = 1 GET a Flask.
 *
 * Tipado (C-E6): la respuesta de Flask está tipada con `FlaskDashboardData`,
 * `FlaskNetwork` y `FlaskChannel`. No hay `any` en este archivo: los campos
 * dinámicos son `unknown` y se validan con `parseDashboardData` antes de
 * usarse. Los fallos de Flask no se devuelven como `null`: se lanza
 * `FlaskClientError` para que el router pueda distinguir "sin datos" de
 * "Flask caído" o "clave rechazada".
 */

const RETRY_ATTEMPTS = 3;
const RETRY_DELAY = 1000; // ms
const REQUEST_TIMEOUT = 10000; // ms
const DASHBOARD_CACHE_TTL_MS = 10_000; // ms (C-E4)

/** Mediciones reales del firmware (ver `docs/mediciones-reales.md`).
 * Cada campo es `number | null`: null significa "sin medida en este
 * ciclo", no cero. Un firmware antiguo no envía `mediciones` y todo
 * queda en null, con las fórmulas marcadas como estimación. */
export interface FlaskMediciones {
  latencia_ms: number | null;
  perdida_paquetes_medida: number | null;
  ocupacion_canal_pct: number | null;
  canal_medido: number | null;
  paquetes_por_canal: Record<string, number> | null;
  bytes_por_canal: Record<string, number> | null;
  throughput_subida_kbps: number | null;
  ventana_escucha_ms: number | null;
  ping_destino: string | null;
}

/** Resumen de un escaneo (campo `ultimo_escaneo` y elementos de `historico`). */
export interface FlaskScanSummary {
  id?: number;
  dispositivo: string;
  total_redes: number;
  canal_optimo: number;
  saturacion_general: number;
  ocupacion_espectral: number;
  perdida_paquetes: number;
  /** "medido" = pérdida medida con ping; "estimacion" = fórmula por RSSI. */
  perdida_paquetes_origen?: "medido" | "estimacion";
  tendencia_ia: number;
  timestamp: string;
  /** Mediciones reales del firmware; null en cada campo sin medida. */
  mediciones?: FlaskMediciones;
}

/** Red detectada por el ESP32 (campo `redes`). Pasa tal cual desde el escaneo. */
export interface FlaskNetwork {
  ssid: string;
  bssid: string;
  rssi: number;
  /** Canal en el que se vio la red (`channel` en el firmware, `canal` en español). */
  channel: number;
  canal?: number;
  ancho_banda?: number;
  bandwidth?: number;
  encriptacion?: string;
  encryption?: string;
}

/** Estado de un canal 2.4 GHz (campo `canales`). */
export interface FlaskChannel {
  canal: number;
  cantidad_redes: number;
  saturacion: number;
  ocupacion_espectral: number;
  interferencia_adyacente: number;
  perdida_paquetes: number;
  riesgo_anomalia: number;
  anomalia: number;
  /** true solo en el canal medido en escucha promiscua (ocupación real). */
  medido?: boolean;
}

export interface FlaskAlert {
  canal: number;
  tipo: string;
  severidad: string;
  descripcion: string;
  metadata: Record<string, unknown>;
}

export interface FlaskPrediction {
  canal_predicho: number;
  confianza: number;
  score_espectral: number;
  tipo: string;
  detalle: string;
}

/** Respuesta completa de `GET /api/dashboard` (ver `app.py: _build_dashboard`). */
export interface FlaskDashboardData {
  ok: boolean;
  sin_datos: boolean;
  ultimo_escaneo: FlaskScanSummary | null;
  redes: FlaskNetwork[];
  canales: FlaskChannel[];
  alertas: FlaskAlert[];
  prediccion: FlaskPrediction | null;
  historico: FlaskScanSummary[];
}

export interface FlaskMetrics {
  active_scans: number;
  status: string;
}

export interface FlaskHealth {
  ok: boolean;
  connected: boolean;
  status?: string;
}

/**
 * Error al hablar con Flask. `status` es el HTTP devuelto (si lo hubo);
 * `isAuthError` indica 401/403 (clave ausente o incorrecta);
 * `isConnectionError` indica que Flask no respondió (caído, timeout, red).
 */
export class FlaskClientError extends Error {
  readonly status?: number;
  readonly isAuthError: boolean;
  readonly isConnectionError: boolean;

  constructor(
    message: string,
    opts: { status?: number; isConnectionError?: boolean } = {},
  ) {
    super(message);
    this.name = "FlaskClientError";
    this.status = opts.status;
    this.isAuthError = opts.status === 401 || opts.status === 403;
    this.isConnectionError = opts.isConnectionError ?? false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Se lee en cada llamada (no en la carga del módulo) por si `.env` cambia. */
function flaskApiUrl(): string {
  return process.env.FLASK_API_URL || "http://localhost:5000";
}

/** Encabezados para Flask, con `X-ESP32-Key` cuando hay clave configurada. */
function flaskHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const apiKey = process.env.ESP32_API_KEY?.trim();
  if (apiKey) {
    headers["X-ESP32-Key"] = apiKey;
  }
  return headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Llamada a Flask con timeout y reintentos. No reintenta 401/403 ni errores
 * 4xx (nunca se arreglan solos); reintenta errores de red y 5xx.
 * Lanza `FlaskClientError` en lugar de devolver `null`.
 */
async function flaskFetch(
  endpoint: string,
  init: RequestInit,
  attempt = 1,
): Promise<Response> {
  const method = init.method ?? "GET";
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const response = await fetch(`${flaskApiUrl()}${endpoint}`, {
      ...init,
      headers: flaskHeaders(),
      signal: controller.signal,
    });

    if (!response.ok) {
      // 401/403: la clave falta o es incorrecta; reintentar es inútil.
      if (response.status === 401 || response.status === 403) {
        throw new FlaskClientError(
          `[Flask] ${method} ${endpoint} rechazado con ${response.status}: revisa ESP32_API_KEY`,
          { status: response.status },
        );
      }
      if (attempt < RETRY_ATTEMPTS && response.status >= 500) {
        console.log(`[Flask] Reintentando ${method} ${endpoint} (${attempt}/${RETRY_ATTEMPTS}) en ${RETRY_DELAY}ms...`);
        await sleep(RETRY_DELAY);
        return flaskFetch(endpoint, init, attempt + 1);
      }
      throw new FlaskClientError(
        `[Flask] ${method} ${endpoint} falló: ${response.status}`,
        { status: response.status },
      );
    }

    return response;
  } catch (error) {
    if (error instanceof FlaskClientError) {
      throw error;
    }
    console.error(`[Flask] ${method} ${endpoint} error (intento ${attempt}/${RETRY_ATTEMPTS}):`, error);
    if (attempt < RETRY_ATTEMPTS) {
      console.log(`[Flask] Reintentando ${method} ${endpoint} (${attempt}/${RETRY_ATTEMPTS}) en ${RETRY_DELAY}ms...`);
      await sleep(RETRY_DELAY);
      return flaskFetch(endpoint, init, attempt + 1);
    }
    throw new FlaskClientError(
      `[Flask] ${method} ${endpoint} sin respuesta tras ${RETRY_ATTEMPTS} intentos`,
      { isConnectionError: true },
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Realizar llamada GET a Flask con reintentos
 */
export async function flaskGet<T = unknown>(endpoint: string): Promise<T> {
  const response = await flaskFetch(endpoint, { method: "GET" });
  const data: unknown = await response.json();
  console.debug(`[Flask] GET ${endpoint} success`);
  return data as T;
}

/**
 * Realizar llamada POST a Flask con reintentos
 */
export async function flaskPost<T = unknown>(endpoint: string, payload: unknown): Promise<T> {
  const response = await flaskFetch(endpoint, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const data: unknown = await response.json();
  console.debug(`[Flask] POST ${endpoint} success`);
  return data as T;
}

function parseMediciones(value: unknown): FlaskMediciones | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const asNullableNumber = (field: unknown): number | null =>
    typeof field === "number" && Number.isFinite(field) ? field : null;
  const asChannelMap = (field: unknown): Record<string, number> | null => {
    if (!isRecord(field)) {
      return null;
    }
    const map: Record<string, number> = {};
    for (const [key, entry] of Object.entries(field)) {
      if (typeof entry === "number" && Number.isFinite(entry)) {
        map[key] = entry;
      }
    }
    return map;
  };
  return {
    latencia_ms: asNullableNumber(value.latencia_ms),
    perdida_paquetes_medida: asNullableNumber(value.perdida_paquetes_medida),
    ocupacion_canal_pct: asNullableNumber(value.ocupacion_canal_pct),
    canal_medido:
      typeof value.canal_medido === "number" ? value.canal_medido : null,
    paquetes_por_canal: asChannelMap(value.paquetes_por_canal),
    bytes_por_canal: asChannelMap(value.bytes_por_canal),
    throughput_subida_kbps: asNullableNumber(value.throughput_subida_kbps),
    ventana_escucha_ms:
      typeof value.ventana_escucha_ms === "number"
        ? value.ventana_escucha_ms
        : null,
    ping_destino:
      typeof value.ping_destino === "string" ? value.ping_destino : null,
  };
}

function parseScanSummary(value: unknown): FlaskScanSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    id: typeof value.id === "number" ? value.id : undefined,
    dispositivo: asString(value.dispositivo, "esp32-scanner"),
    total_redes: asNumber(value.total_redes),
    canal_optimo: asNumber(value.canal_optimo),
    saturacion_general: asNumber(value.saturacion_general),
    ocupacion_espectral: asNumber(value.ocupacion_espectral),
    perdida_paquetes: asNumber(value.perdida_paquetes),
    perdida_paquetes_origen:
      value.perdida_paquetes_origen === "medido" ? "medido" : "estimacion",
    tendencia_ia: asNumber(value.tendencia_ia),
    timestamp: asString(value.timestamp),
    mediciones: parseMediciones(value.mediciones),
  };
}

function parseNetwork(value: unknown): FlaskNetwork | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    ssid: asString(value.ssid),
    bssid: asString(value.bssid),
    rssi: asNumber(value.rssi),
    channel: asNumber(value.channel ?? value.canal),
    canal: typeof value.canal === "number" ? value.canal : undefined,
    ancho_banda: typeof value.ancho_banda === "number" ? value.ancho_banda : undefined,
    bandwidth: typeof value.bandwidth === "number" ? value.bandwidth : undefined,
    encriptacion: typeof value.encriptacion === "string" ? value.encriptacion : undefined,
    encryption: typeof value.encryption === "string" ? value.encryption : undefined,
  };
}

function parseChannel(value: unknown): FlaskChannel | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    canal: asNumber(value.canal),
    cantidad_redes: asNumber(value.cantidad_redes),
    saturacion: asNumber(value.saturacion),
    ocupacion_espectral: asNumber(value.ocupacion_espectral),
    interferencia_adyacente: asNumber(value.interferencia_adyacente),
    perdida_paquetes: asNumber(value.perdida_paquetes),
    riesgo_anomalia: asNumber(value.riesgo_anomalia),
    anomalia: asNumber(value.anomalia),
    medido: value.medido === true ? true : undefined,
  };
}

function parseAlert(value: unknown): FlaskAlert | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    canal: asNumber(value.canal),
    tipo: asString(value.tipo),
    severidad: asString(value.severidad),
    descripcion: asString(value.descripcion),
    metadata: isRecord(value.metadata) ? value.metadata : {},
  };
}

function parsePrediction(value: unknown): FlaskPrediction | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    canal_predicho: asNumber(value.canal_predicho),
    confianza: asNumber(value.confianza),
    score_espectral: asNumber(value.score_espectral),
    tipo: asString(value.tipo),
    detalle: asString(value.detalle),
  };
}

/**
 * Validación mínima de la respuesta de `/api/dashboard`: se exige la forma
 * de alto nivel (los campos y listas que el router y la IA consumen) y cada
 * elemento se tipa con sus parsers; un elemento con forma inválida se
 * descarta en lugar de romper toda la respuesta. Si la forma de alto nivel
 * no coincide, se lanza `FlaskClientError` (Flask cambió el contrato).
 */
function parseDashboardData(raw: unknown): FlaskDashboardData {
  if (
    !isRecord(raw) ||
    typeof raw.ok !== "boolean" ||
    typeof raw.sin_datos !== "boolean" ||
    !Array.isArray(raw.canales) ||
    !Array.isArray(raw.redes) ||
    !Array.isArray(raw.alertas) ||
    !Array.isArray(raw.historico) ||
    !(raw.ultimo_escaneo === null || isRecord(raw.ultimo_escaneo)) ||
    !(raw.prediccion === null || isRecord(raw.prediccion))
  ) {
    throw new FlaskClientError(
      "[Flask] /api/dashboard devolvió una respuesta con forma inesperada",
    );
  }
  // La validación de arriba garantiza la forma; estos locales fijan el
  // tipo `unknown[]` (sin el `any[]` implícito del narrowing de Array.isArray).
  const canales: unknown[] = raw.canales as unknown[];
  const redes: unknown[] = raw.redes as unknown[];
  const alertas: unknown[] = raw.alertas as unknown[];
  const historico: unknown[] = raw.historico as unknown[];
  return {
    ok: raw.ok,
    sin_datos: raw.sin_datos,
    ultimo_escaneo: parseScanSummary(raw.ultimo_escaneo),
    redes: redes.flatMap((item) => {
      const network = parseNetwork(item);
      return network ? [network] : [];
    }),
    canales: canales.flatMap((item) => {
      const channel = parseChannel(item);
      return channel ? [channel] : [];
    }),
    alertas: alertas.flatMap((item) => {
      const alert = parseAlert(item);
      return alert ? [alert] : [];
    }),
    prediccion: parsePrediction(raw.prediccion),
    historico: historico.flatMap((item) => {
      const summary = parseScanSummary(item);
      return summary ? [summary] : [];
    }),
  };
}

// Caché + single-flight de getDashboardData (C-E4): una sola llamada por
// ventana de 10 s, compartida por todos los getters derivados.
let dashboardCache: { data: FlaskDashboardData; fetchedAt: number } | null = null;
let dashboardInFlight: Promise<FlaskDashboardData> | null = null;

async function fetchDashboardData(): Promise<FlaskDashboardData> {
  try {
    const raw: unknown = await flaskGet<unknown>("/api/dashboard");
    const data = parseDashboardData(raw);
    dashboardCache = { data, fetchedAt: Date.now() };
    return data;
  } finally {
    dashboardInFlight = null;
  }
}

/**
 * Obtener datos del dashboard desde Flask (con caché de 10 s).
 * Lanza `FlaskClientError` si Flask no responde, rechaza la clave o
 * devuelve una respuesta con forma inesperada.
 */
export async function getDashboardData(): Promise<FlaskDashboardData> {
  const now = Date.now();
  if (dashboardCache && now - dashboardCache.fetchedAt < DASHBOARD_CACHE_TTL_MS) {
    return dashboardCache.data;
  }
  if (dashboardInFlight) {
    return dashboardInFlight;
  }
  dashboardInFlight = fetchDashboardData();
  return dashboardInFlight;
}

/**
 * Obtener último escaneo
 */
export async function getLastScan(): Promise<FlaskScanSummary | null> {
  const data = await getDashboardData();
  return data.ultimo_escaneo;
}

/**
 * Obtener canales del último escaneo
 */
export async function getChannels(): Promise<FlaskChannel[]> {
  const data = await getDashboardData();
  return data.canales;
}

/**
 * Obtener alertas
 */
export async function getAlerts(): Promise<FlaskAlert[]> {
  const data = await getDashboardData();
  return data.alertas;
}

/**
 * Obtener predicciones
 */
export async function getPredictions(): Promise<FlaskPrediction | null> {
  const data = await getDashboardData();
  return data.prediccion;
}

/**
 * Obtener histórico
 */
export async function getHistory(): Promise<FlaskScanSummary[]> {
  const data = await getDashboardData();
  return data.historico;
}

/**
 * Obtener redes detectadas
 */
export async function getDetectedNetworks(): Promise<FlaskNetwork[]> {
  const data = await getDashboardData();
  return data.redes;
}

/**
 * Verificar si hay datos disponibles
 */
export async function hasData(): Promise<boolean> {
  const data = await getDashboardData();
  return !data.sin_datos;
}

/**
 * Health check de Flask. Es una sonda: nunca lanza por un fallo de Flask o
 * de red, devuelve `{ ok: false, connected: false }` para que quien llama
 * pueda informar "servicio no disponible" sin tratarlo como excepción.
 */
export async function healthCheck(): Promise<FlaskHealth> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const response = await fetch(`${flaskApiUrl()}/api/health`, {
        method: "GET",
        headers: flaskHeaders(),
        signal: controller.signal,
      });

      if (!response.ok) {
        console.warn(`[Flask] Health check failed: ${response.status}`);
        return { ok: false, connected: false };
      }

      const data: unknown = await response.json();
      console.debug("[Flask] Health check OK");
      if (!isRecord(data)) {
        return { ok: false, connected: false };
      }
      return {
        ok: data.ok === true,
        connected: data.db === "connected",
        status: typeof data.status === "string" ? data.status : undefined,
      };
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    console.error("[Flask] Health check error:", error);
    return { ok: false, connected: false };
  }
}

/**
 * Obtener métricas del sistema.
 * Lanza `FlaskClientError` si Flask no responde o devuelve un error.
 */
export async function getMetrics(): Promise<FlaskMetrics | null> {
  const data: unknown = await flaskGet<unknown>("/api/metrics");
  if (!isRecord(data) || !isRecord(data.metrics)) {
    return null;
  }
  console.debug("[Flask] Metrics retrieved");
  return {
    active_scans: asNumber(data.metrics.active_scans),
    status: asString(data.metrics.status),
  };
}
