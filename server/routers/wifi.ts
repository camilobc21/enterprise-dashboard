import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router } from "../_core/trpc";
import type { Server as SocketIOServer } from "socket.io";
import {
  getAlerts,
  getChannels,
  getDashboardData,
  getDetectedNetworks,
  getHistory,
  getLastScan,
  getPredictions,
  hasData,
  healthCheck as checkFlaskHealth,
} from "../_core/flaskClient";
import { syncWifiAlertNotifications } from "../_core/wifiAlertSync";

/**
 * Mapeo de errores Flask → tRPC (C-E3).
 *
 * - Flask no responde (conexión rechazada, timeout, red): SERVICE_UNAVAILABLE.
 * - Cualquier otro fallo (Flask respondió con error, clave rechazada 401/403,
 *   respuesta con forma inesperada, error interno): INTERNAL_SERVER_ERROR.
 *
 * La comprobación es por estructura (`isConnectionError`) y no con
 * `instanceof FlaskClientError`: en los tests el módulo `flaskClient` se
 * sustituye por un mock que no exporta la clase, y `instanceof` contra un
 * valor `undefined` lanzaría TypeError dentro del propio catch.
 */
function isFlaskConnectionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { isConnectionError?: unknown }).isConnectionError === true
  );
}

/**
 * Helper único para las llamadas a Flask (C-E11): ejecuta `fn` y convierte
 * cualquier fallo en `TRPCError`. Antes cada procedimiento tragaba el error
 * con `catch → console.error → return null/[]` y la UI no distinguía "sin
 * datos" de "Flask caído".
 */
async function withFlask<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof TRPCError) {
      throw error;
    }
    console.error(`[WiFi] ${label}:`, error);
    if (isFlaskConnectionError(error)) {
      throw new TRPCError({
        code: "SERVICE_UNAVAILABLE",
        message: "El servicio Flask no responde. Revisa que esté en marcha.",
        cause: error,
      });
    }
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: `Error al obtener datos WiFi (${label}).`,
      cause: error,
    });
  }
}

/**
 * Sincroniza las alertas WiFi guardadas con las notificaciones del
 * usuario, sin romper jamás la lectura que la dispara (bloque C,
 * 2026-12-08; ver server/_core/wifiAlertSync.ts). Node no recibe los
 * escaneos por push: Flask persiste las alertas y Node las convierte en
 * notificaciones la primera vez que alguien lee el dashboard. `io` viaja
 * en `req` (server/_core/index.ts lo asigna en `(req as any).io`); sin
 * él, la fila se crea igual y solo se omite la emisión en vivo.
 */
async function syncAlertsBestEffort(
  ctx: { user: { id: number; tenantId: number }; req?: unknown },
): Promise<void> {
  try {
    const req = ctx.req as { io?: SocketIOServer } | undefined;
    await syncWifiAlertNotifications({
      tenantId: ctx.user.tenantId,
      io: req?.io,
    });
  } catch (error) {
    console.error("[WiFi] Sincronización de alertas WiFi falló (se ignora):", error);
  }
}

const TIME_RANGE_MS = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
} as const;

export const wifiRouter = router({
  // Obtener último escaneo WiFi
  getLastScan: protectedProcedure.query(async () =>
    withFlask("último escaneo", getLastScan),
  ),

  // Obtener histórico de escaneos (últimas 24h, 7d, 30d).
  // Flask (`GET /api/dashboard`) devuelve el histórico completo sin filtrar
  // por rango, así que el filtro por `timeRange` se aplica aquí sobre el
  // `timestamp` ISO de cada escaneo. Se mantiene el parámetro (en lugar de
  // eliminarlo) porque `WiFiTrends.tsx` ya lo envía; los escaneos sin
  // timestamp válido quedan fuera del rango pedido.
  getHistory: protectedProcedure
    .input(
      z.object({
        timeRange: z.enum(["24h", "7d", "30d"]).default("24h"),
      }),
    )
    .query(async ({ input }) =>
      withFlask("histórico", async () => {
        const history = await getHistory();
        const cutoff = Date.now() - TIME_RANGE_MS[input.timeRange];
        return history.filter((item) => {
          const timestamp = Date.parse(item.timestamp);
          return Number.isFinite(timestamp) && timestamp >= cutoff;
        });
      }),
    ),

  // Obtener análisis de canales del último escaneo
  getChannels: protectedProcedure.query(async () =>
    withFlask("canales", getChannels),
  ),

  // Obtener alertas recientes
  getAlerts: protectedProcedure
    .input(
      z.object({
        limit: z.number().default(50),
      }),
    )
    .query(async ({ ctx, input }) =>
      withFlask("alertas", async () => {
        const alerts = await getAlerts();
        // Al leer las alertas de Flask, las guardadas en `wifi_alerts`
        // se convierten en notificaciones del dueño (con dedupe).
        await syncAlertsBestEffort(ctx);
        return alerts.slice(0, input.limit);
      }),
    ),

  // Obtener predicción de IA
  getPrediction: protectedProcedure.query(async () =>
    withFlask("predicción", getPredictions),
  ),

  // Obtener dashboard completo
  getDashboard: protectedProcedure.query(async ({ ctx }) =>
    withFlask("dashboard", async () => {
      const data = await getDashboardData();

      // `sin_datos` es un estado legítimo (aún no hay escaneos), no un error.
      if (data.sin_datos) {
        return {
          ok: true,
          sin_datos: true,
          ultimo_escaneo: null,
          canales: [],
          redes: [],
          alertas: [],
          prediccion: null,
          historico: [],
        };
      }

      // Las alertas guardadas en `wifi_alerts` se convierten en
      // notificaciones del dueño (con dedupe).
      await syncAlertsBestEffort(ctx);

      return {
        ok: true,
        sin_datos: false,
        ultimo_escaneo: data.ultimo_escaneo,
        canales: data.canales,
        redes: data.redes,
        alertas: data.alertas,
        prediccion: data.prediccion,
        historico: data.historico,
      };
    }),
  ),

  // Obtener tendencias (últimos 7 días)
  getTrends: protectedProcedure.query(async () =>
    withFlask("tendencias", async () => {
      const history = await getHistory();
      // Agrupar por fecha y calcular promedios
      return history.map((item) => ({
        timestamp: item.timestamp,
        saturacion_general: item.saturacion_general,
        ocupacion_espectral: item.ocupacion_espectral,
        perdida_paquetes: item.perdida_paquetes,
        perdida_paquetes_origen: item.perdida_paquetes_origen,
        total_redes: item.total_redes,
        tendencia_ia: item.tendencia_ia,
        mediciones: item.mediciones,
      }));
    }),
  ),

  // Obtener redes detectadas
  getNetworks: protectedProcedure.query(async () =>
    withFlask("redes", getDetectedNetworks),
  ),

  // Health check. Es una sonda, no un dato: si Flask responde que no está
  // conectado (o no responde y `healthCheck` lo reporta así), se devuelve el
  // estado `{ ok: false, connected: false, hasData: false }` para que la UI
  // muestre "servicio no disponible" en lugar de una tabla vacía. Solo un
  // fallo inesperado del propio procedimiento se convierte en TRPCError.
  healthCheck: protectedProcedure.query(async () =>
    withFlask("health check", async () => {
      const health = await checkFlaskHealth();
      if (!health.ok || !health.connected) {
        return { ok: false, connected: false, hasData: false };
      }
      const hasAnyData = await hasData();
      return {
        ok: true,
        connected: true,
        hasData: hasAnyData,
      };
    }),
  ),
});
