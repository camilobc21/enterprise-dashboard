/**
 * Sincronización alertas WiFi → notificaciones (bloque C, 2026-12-08).
 *
 * Flask (`app.py: persist_scan`) guarda cada alerta de un escaneo en
 * `wifi_alerts`, pero nada la leía: ningún router hacía SELECT sobre esa
 * tabla y `notifyUser` (server/_core/socket.ts) no tenía ninguna llamada.
 * Node no recibe los escaneos por push: el ESP32 habla solo con Flask.
 * Por eso la sincronización se dispara cuando Node lee el dashboard de
 * Flask (`wifi.getAlerts` / `wifi.getDashboard`): en ese momento se leen
 * las filas recientes de `wifi_alerts` y cada alerta sin notificar se
 * convierte en una fila en `notifications` del usuario propietario y se
 * emite por Socket.IO con `notifyUser` (evento `notification:new`).
 *
 * Dedupe (misma condición activa = una sola notificación): la clave es
 * `wifi:<tipo>:<canal>:<severidad>` (el canal se extrae de la
 * descripción, "Canal N presenta…", porque `wifi_alerts` no tiene
 * columna de canal; Flask guarda el canal en el `metadata` del payload
 * pero no en la fila). No se crea notificación nueva si ya existe una
 * con la misma clave que sigue sin leer, o una creada dentro de la
 * ventana de enfriamiento (30 min). Si la condición desaparece y vuelve
 * a aparecer después de esa ventana —o el usuario ya leyó la anterior
 * hace más de 30 min—, se notifica de nuevo. Las filas marcadas
 * `resuelta` y las de hace más de 24 h no generan notificaciones (así el
 * primer arranque no dispara un aluvión de alertas viejas).
 *
 * La sincronización nunca rompe la lectura que la dispara: los fallos
 * por fila se registran y se cuentan como omitidos, y `wifi.ts` la envuelve
 * además en try/catch.
 */
import type { Server as SocketIOServer } from "socket.io";
import {
  createNotification,
  getUserNotifications,
  getWifiAlertsByTenant,
} from "../db";
import { notifyUser, type NotificationEvent } from "./socket";
import type { WiFiAlert } from "../../drizzle/schema";

/** Sin leer o creada hace menos de esto, una alerta igual no se renotifica. */
export const WIFI_ALERT_NOTIFICATION_COOLDOWN_MS = 30 * 60 * 1000;
/** Las alertas más viejas que esto no generan notificaciones. */
export const WIFI_ALERT_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Extrae el canal de la descripción que escribe Flask
 * ("Canal 6 presenta alta densidad con 6 redes detectadas.").
 * `wifi_alerts` no tiene columna de canal, así que es la única fuente
 * fiable en la fila guardada.
 */
export function parseCanalFromDescripcion(descripcion: string): number | null {
  const match = /Canal (\d+)/.exec(descripcion);
  if (!match) return null;
  const canal = Number.parseInt(match[1], 10);
  return Number.isInteger(canal) && canal >= 1 && canal <= 13 ? canal : null;
}

/** Clave de dedupe: misma condición activa (tipo + canal + severidad). */
export function buildWifiAlertKey(alert: {
  tipo: string;
  severidad: string;
  canal?: number | null;
}): string {
  return `wifi:${alert.tipo}:${alert.canal ?? "?"}:${alert.severidad}`;
}

export interface WifiAlertNotificationDraft {
  key: string;
  canal: number | null;
  title: string;
  message: string;
  type: "warning" | "error";
  metadata: Record<string, unknown>;
}

/** Contenido de la notificación para una fila de `wifi_alerts`. */
export function wifiAlertToNotification(alert: WiFiAlert): WifiAlertNotificationDraft {
  const canal = parseCanalFromDescripcion(alert.descripcion);
  const key = buildWifiAlertKey({ tipo: alert.tipo, severidad: alert.severidad, canal });
  const isCritical = alert.severidad === "critical";
  return {
    key,
    canal,
    title: isCritical
      ? `Alerta crítica WiFi — canal ${canal ?? "?"}`
      : `Alerta WiFi — canal ${canal ?? "?"}`,
    message: alert.descripcion,
    type: isCritical ? "error" : "warning",
    metadata: {
      wifiAlertKey: key,
      wifiAlertId: alert.id,
      scanId: alert.scanId,
      canal,
      tipo: alert.tipo,
      severidad: alert.severidad,
    },
  };
}

/** Lee `metadata` de una notificación: JSON de MySQL llega como objeto o como texto. */
function readNotificationMetadata(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRecord(value) ? value : {};
}

/**
 * Claves de alerta ya notificadas a un usuario: las de notificaciones sin
 * leer (condición aún activa para él) o creadas dentro de la ventana de
 * enfriamiento (para no renotificar en cada lectura aunque ya la haya leído).
 */
async function loadNotifiedKeys(
  userId: number,
  tenantId: number,
  now: Date,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const recent = await getUserNotifications(userId, tenantId, 100);
  for (const notification of recent) {
    const key = readNotificationMetadata(notification.metadata).wifiAlertKey;
    if (typeof key !== "string" || !key.startsWith("wifi:")) continue;
    const createdAt =
      notification.createdAt instanceof Date
        ? notification.createdAt.getTime()
        : Date.parse(String(notification.createdAt));
    const withinCooldown =
      Number.isFinite(createdAt) &&
      now.getTime() - createdAt < WIFI_ALERT_NOTIFICATION_COOLDOWN_MS;
    if (!notification.isRead || withinCooldown) {
      keys.add(key);
    }
  }
  return keys;
}

export interface SyncWifiAlertsResult {
  created: number;
  skipped: number;
}

/**
 * Crea notificaciones (y las emite por Socket.IO) para las alertas WiFi
 * recientes del tenant que aún no se han notificado. Notifica al dueño de
 * cada fila (`wifi_alerts.userId`), no solo a quien dispara la lectura.
 * Si no hay `io` (p. ej. en tests), la fila se crea igual y solo se omite
 * la emisión en vivo. Nunca lanza: devuelve lo creado y lo omitido.
 */
export async function syncWifiAlertNotifications(opts: {
  tenantId: number;
  io?: SocketIOServer;
  now?: Date;
}): Promise<SyncWifiAlertsResult> {
  const now = opts.now ?? new Date();
  const result: SyncWifiAlertsResult = { created: 0, skipped: 0 };
  let rows: WiFiAlert[];
  try {
    rows = await getWifiAlertsByTenant(opts.tenantId, 100);
  } catch (error) {
    console.error("[WiFiAlerts] Error leyendo wifi_alerts para sincronizar:", error);
    return result;
  }

  const cutoff = now.getTime() - WIFI_ALERT_RECENT_WINDOW_MS;
  // Las filas vienen en orden descendente por timestamp: la más reciente
  // de cada condición gana y las repeticiones del mismo escaneo o de
  // escaneos anteriores se omiten por la clave.
  const notifiedKeysByOwner = new Map<number, Set<string>>();
  for (const row of rows) {
    const timestamp =
      row.timestamp instanceof Date
        ? row.timestamp.getTime()
        : Date.parse(String(row.timestamp));
    if (row.resuelta || !Number.isFinite(timestamp) || timestamp < cutoff) {
      result.skipped += 1;
      continue;
    }
    try {
      let notifiedKeys = notifiedKeysByOwner.get(row.userId);
      if (!notifiedKeys) {
        notifiedKeys = await loadNotifiedKeys(row.userId, opts.tenantId, now);
        notifiedKeysByOwner.set(row.userId, notifiedKeys);
      }
      const draft = wifiAlertToNotification(row);
      if (notifiedKeys.has(draft.key)) {
        result.skipped += 1;
        continue;
      }
      const created = await createNotification({
        userId: row.userId,
        tenantId: opts.tenantId,
        title: draft.title,
        message: draft.message,
        type: draft.type,
        actionUrl: "/wifi-analysis",
        isRead: false,
        metadata: draft.metadata,
      });
      if (!created) {
        result.skipped += 1;
        continue;
      }
      notifiedKeys.add(draft.key);
      result.created += 1;
      if (opts.io) {
        const insertId = (created as unknown as { insertId?: unknown }).insertId;
        const event: NotificationEvent = {
          id: typeof insertId === "number" ? insertId : 0,
          userId: row.userId,
          title: draft.title,
          message: draft.message,
          type: draft.type,
          isRead: false,
          createdAt: now,
        };
        notifyUser(opts.io, row.userId, event);
      }
    } catch (error) {
      console.error(
        `[WiFiAlerts] Error notificando alerta ${row.id} (canal ${parseCanalFromDescripcion(row.descripcion) ?? "?"}):`,
        error,
      );
      result.skipped += 1;
    }
  }
  if (result.created > 0) {
    console.log(
      `[WiFiAlerts] ${result.created} notificación(es) nueva(s) por alertas WiFi, ${result.skipped} omitida(s) por dedupe.`,
    );
  }
  return result;
}
