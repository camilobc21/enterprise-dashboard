/**
 * Limpieza programada de sesiones revocadas (auditoría final 2026-12-07,
 * P1-5/A8: `revoked_sessions` crecía sin ningún DELETE programado).
 *
 * Qué hace: cada cierto intervalo borra de `revoked_sessions` las filas
 * cuya sesión ya caducó (`expiresAt < ahora`). Esas filas son inútiles:
 * un JWT caducado ya se rechaza por caducidad aunque su `jti` siga en la
 * tabla, así que borrarlas no cambia ninguna decisión de autenticación.
 *
 * Retención: una fila vive, como máximo, la vida de su sesión (7 días,
 * SESSION_TTL_MS) más el intervalo entre purgas. Con el intervalo por
 * defecto de 24 h, ninguna fila revocada sobrevive más de 8 días.
 *
 * Configuración (variables de entorno, todas opcionales):
 *   REVOKED_SESSION_PURGE_INTERVAL_MS  Intervalo entre purgas en ms.
 *     Por defecto 86_400_000 (24 h). Valores menores de 1 h se suben a
 *     1 h: purgar más a menudo no gana nada, la tabla solo crece con
 *     cada logout y cada fila caduca sola a los 7 días.
 *
 * Arranque: `server/_core/index.ts` llama a `startRevokedSessionCleanup()`
 * al arrancar el servidor. La primera purga corre a los 30 s del arranque
 * (para no competir con la validación de env y el listen) y luego cada
 * intervalo. El temporizador no mantiene vivo el proceso (`unref()`), así
 * que un `SIGTERM` o el fin de los tests no queda bloqueado por él.
 *
 * Esto cubre la purga de sesiones dentro del proceso Node. La purga de
 * escaneos WiFi antiguos (`scripts/purge-old-scans.py`, retención 90 días)
 * y el backup diario (`scripts/backup-mysql.sh`) NO van aquí: se programan
 * con cron en el servicio `maintenance` de docker-compose.yml (ver
 * Dockerfile.maintenance y scripts/maintenance-entrypoint.sh) y, en
 * Render, con Cron Jobs (ver RENDER_DEPLOYMENT.md).
 */

import { purgeExpiredRevokedSessions } from "../db";
import { moduleLogger } from "./logger";

const log = moduleLogger("sessionCleanup");

/** Intervalo por defecto entre purgas: 24 h. */
export const DEFAULT_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Intervalo mínimo aceptado: 1 h (purgar más a menudo no aporta nada). */
export const MIN_PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** Retraso de la primera purga tras el arranque: 30 s. */
export const FIRST_PURGE_DELAY_MS = 30_000;

/**
 * Lee el intervalo de purga del entorno. Valor no numérico, <= 0 o
 * ausente -> intervalo por defecto. Valor menor que el mínimo -> mínimo.
 */
export function getPurgeIntervalMs(): number {
  const raw = process.env.REVOKED_SESSION_PURGE_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PURGE_INTERVAL_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log.warn(
      { value: raw },
      "REVOKED_SESSION_PURGE_INTERVAL_MS inválido; se usa el intervalo por defecto de 24 h"
    );
    return DEFAULT_PURGE_INTERVAL_MS;
  }
  return Math.max(Math.floor(parsed), MIN_PURGE_INTERVAL_MS);
}

/**
 * Una ejecución de la purga: borra las sesiones revocadas ya caducadas y
 * registra cuántas se borraron. Nunca lanza (un fallo de BD queda en el
 * log y la siguiente ejecución lo reintenta).
 */
export async function runRevokedSessionPurgeOnce(): Promise<number> {
  const deleted = await purgeExpiredRevokedSessions();
  if (deleted > 0) {
    log.info(
      { deletedRows: deleted },
      "Purga de sesiones revocadas: filas caducadas borradas"
    );
  } else {
    log.debug("Purga de sesiones revocadas: no había filas caducadas");
  }
  return deleted;
}

/**
 * Arranca la purga periódica. Devuelve una función para detenerla (limpia
 * el temporizador y cancela la primera purga si aún no corrió).
 */
export function startRevokedSessionCleanup(): () => void {
  const intervalMs = getPurgeIntervalMs();
  log.info(
    { intervalMs },
    "Limpieza de sesiones revocadas programada"
  );

  const firstRun = setTimeout(() => {
    void runRevokedSessionPurgeOnce();
  }, FIRST_PURGE_DELAY_MS);
  firstRun.unref?.();

  const timer = setInterval(() => {
    void runRevokedSessionPurgeOnce();
  }, intervalMs);
  timer.unref?.();

  return () => {
    clearTimeout(firstRun);
    clearInterval(timer);
  };
}
