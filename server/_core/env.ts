import { z } from "zod";

/**
 * Validación de variables de entorno al arrancar (auditoría de ingeniería
 * 2026-12-07, C-E7). Antes todo era `?? ""`: si faltaba DATABASE_URL o
 * JWT_SECRET la app arrancaba "bien" y fallaba después de forma confusa
 * (sesiones firmadas con secreto vacío, consultas sin base de datos).
 *
 * `validateEnv()` se llama al inicio de `server/_core/index.ts` y aborta
 * con un mensaje claro y código de salida 1 si falta una variable
 * obligatoria. No se valida al importar este módulo: hay tests que
 * importan módulos del servidor sin entorno y no deben morir al cargar.
 */
const envSchema = z.object({
  DATABASE_URL: z
    .string({
      error:
        "DATABASE_URL es obligatoria: define la conexión MySQL (ver .env.example)",
    })
    .trim()
    .min(
      1,
      "DATABASE_URL está vacía: define la conexión MySQL (ver .env.example)"
    ),
  JWT_SECRET: z
    .string({
      error:
        "JWT_SECRET es obligatorio: genera uno largo y aleatorio con `openssl rand -hex 32` (ver .env.example)",
    })
    .trim()
    .min(
      1,
      "JWT_SECRET está vacío: genera uno largo y aleatorio con `openssl rand -hex 32` (ver .env.example)"
    ),
  // Opcional, pero si está definido debe ser un correo válido: si no, el
  // registro con ese correo nunca nacería admin y el error sería silencioso.
  ADMIN_EMAIL: z
    .union([
      z.literal(""),
      z
        .string()
        .trim()
        .toLowerCase()
        .email("ADMIN_EMAIL no es un correo válido"),
    ])
    .optional(),
  LOG_LEVEL: z.preprocess(
    (value) =>
      typeof value === "string" ? value.trim().toLowerCase() : value,
    z
      .enum(["trace", "debug", "info", "warn", "error", "fatal"])
      .optional()
  ),
  // Opcional: URL de Redis para el rate limiting compartido entre
  // instancias (server/_core/rateLimit.ts). Sin ella, el limitador usa
  // memoria por proceso y avisa al arrancar. Si está definida debe ser
  // una URL redis:// o rediss://; si no, el arranque aborta aquí en
  // vez de fallar después con un error de conexión confuso.
  REDIS_URL: z
    .string()
    .trim()
    .refine(
      (value) =>
        value === "" ||
        value.startsWith("redis://") ||
        value.startsWith("rediss://"),
      "REDIS_URL debe ser una URL redis:// o rediss:// (p. ej. redis://localhost:6379/0)",
    )
    .optional(),
});

export function validateEnv(): void {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    console.error(
      "[env] Faltan variables de entorno obligatorias; el servidor no puede arrancar:\n" +
        details +
        "\nCopia .env.example a .env y rellena los valores reales."
    );
    process.exit(1);
  }

  if (result.data.JWT_SECRET.length < 32) {
    console.warn(
      "[env] JWT_SECRET tiene menos de 32 caracteres: genera uno largo con `openssl rand -hex 32`."
    );
  }

  // El módulo WiFi está activo cuando hay URL de Flask configurada: sin
  // ESP32_API_KEY, Flask rechaza las consultas WiFi y el ESP32 no puede
  // enviar escaneos (auditoría empresarial 2026-12-07, §4.7).
  const esp32ApiKey = (process.env.ESP32_API_KEY ?? "").trim();
  const flaskApiUrl = (process.env.FLASK_API_URL ?? "").trim();
  if (flaskApiUrl && !esp32ApiKey) {
    console.warn(
      "[env] FLASK_API_URL está configurado (módulo WiFi activo) pero falta ESP32_API_KEY: Flask rechazará las consultas WiFi y el ESP32 no podrá enviar escaneos."
    );
  }

  if (!process.env.ADMIN_EMAIL?.trim()) {
    console.warn(
      '[env] ADMIN_EMAIL no está definido: ningún usuario nacerá admin; designa uno manualmente (ver README, "Primer administrador").'
    );
  }
}

export const ENV = {
  appId: process.env.VITE_APP_ID ?? "",
  cookieSecret: process.env.JWT_SECRET ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  oAuthServerUrl: process.env.OAUTH_SERVER_URL ?? "",
  ownerOpenId: process.env.OWNER_OPEN_ID ?? "",
  isProduction: process.env.NODE_ENV === "production",
  forgeApiUrl: process.env.BUILT_IN_FORGE_API_URL ?? "",
  forgeApiKey: process.env.BUILT_IN_FORGE_API_KEY ?? "",
};
