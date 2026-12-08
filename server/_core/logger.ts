/**
 * Logger estructurado (auditoría de ingeniería 2026-12-07, A4).
 *
 * Sustituye a los `console.*` dispersos por registros JSON con nivel,
 * marca de tiempo y `requestId` opcional para correlacionar todo lo que
 * ocurre durante una misma petición. Salida JSON en una línea por evento,
 * lista para agregadores de logs (p. ej. Loki, CloudWatch, Datadog).
 *
 * Uso básico:
 *
 *   import { logger } from "./logger";
 *   logger.info({ userId: ctx.user.id }, "dashboard consultado");
 *   logger.error({ err }, "no se pudo contactar Flask");
 *
 * Uso con requestId (una petición, un id):
 *
 *   import { createRequestLogger } from "./logger";
 *   const log = createRequestLogger(crypto.randomUUID());
 *   log.info({ route: "/api/trpc/wifi.getDashboard" }, "inicio");
 *
 *   // En tRPC/Express, el requestId puede viajar en el contexto
 *   // (ver server/_core/trpc.ts y server/_core/context.ts) y pasarse
 *   // a los routers como `ctx.log`.
 *
 * Migración del resto del proyecto (pendiente, no hacer en este cambio):
 *   1. Añadir un middleware Express/tRPC que cree un `requestId` por
 *      petición y lo guarde en el contexto.
 *   2. Sustituir los `console.*` de `server/_core/flaskClient.ts`,
 *      `server/routers/*.ts` y `server/db.ts` por `ctx.log` o por
 *      `logger.child({ modulo: "flaskClient" })`.
 *   3. No registrar secretos: los campos `password`, `passwordHash`,
 *      `apiKey`, `token` y `authorization` se redactan automáticamente
 *      (ver `redact` abajo).
 *
 * Nivel por defecto `info`; se cambia con la variable LOG_LEVEL
 * (trace | debug | info | warn | error | fatal). En desarrollo, para
 * leer los logs en bonito: `pnpm add -D pino-pretty` y
 * `node dist/index.js | pino-pretty`.
 */

import pino from "pino";

const LOG_LEVEL = process.env.LOG_LEVEL ?? "info";

export const logger = pino({
  level: LOG_LEVEL,
  // JSON de una línea por evento; sin `prettyPrint` para no romper
  // el parseo en producción.
  redact: {
    paths: [
      "password",
      "passwordHash",
      "apiKey",
      "api_key",
      "token",
      "authorization",
      "req.headers.authorization",
      "req.headers['x-esp32-key']",
    ],
    censor: "[REDACTED]",
  },
});

/** Tipo del logger para inyectarlo en contextos (tRPC, Express, tests). */
export type Logger = typeof logger;

/**
 * Crea un logger hijo que añade `requestId` a cada registro, para
 * correlacionar todos los eventos de una misma petición.
 */
export function createRequestLogger(requestId: string): Logger {
  return logger.child({ requestId });
}

/**
 * Crea un logger hijo etiquetado por módulo, útil mientras se migra
 * cada archivo: `const log = moduleLogger("flaskClient")`.
 */
export function moduleLogger(module: string): Logger {
  return logger.child({ module });
}

export default logger;
