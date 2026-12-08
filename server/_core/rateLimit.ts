/**
 * Rate limiting compartido entre instancias (auditoría final 2026-12-07,
 * "Rate limiting en memoria", esfuerzo estimado 1 día con Redis).
 *
 * Problema que resuelve: `express-rate-limit` con su `MemoryStore` y el
 * limitador de login/registro de `server/routers/auth.ts` guardaban los
 * contadores en memoria de cada proceso. Con dos instancias del servidor
 * (o dos réplicas en Render/Docker), cada una tenía su propio contador y
 * un atacante podía multiplicar por N el número de intentos.
 *
 * Diseño:
 * - Un único `RateLimitBackend` con dos implementaciones: Redis (ioredis)
 *   y memoria (Map). El mismo backend alimenta el middleware de Express
 *   (`createExpressRateLimitStore`, compatible con express-rate-limit v8)
 *   y el limitador de login/registro de tRPC (`createAuthRateLimiter`),
 *   así que los tres limitadores comparten contador cuando hay Redis.
 * - `REDIS_URL` (p. ej. `redis://redis:6379/0` en Docker Compose,
 *   `redis://localhost:6379/0` en local): si está definida, se usa Redis.
 *   Si no está definida, o si Redis no responde, se usa el backend en
 *   memoria y se registra un warning claro (ver `createRateLimitBackend`).
 *   El fallback es por petición: en cuanto Redis vuelve a responder, se
 *   vuelve a usar Redis sin reiniciar el proceso. Mientras Redis está
 *   caído, el límite sigue aplicándose por proceso (mejor que no limitar).
 * - El contador de Redis es atómico: un script Lua hace INCR + PEXPIRE
 *   en una sola operación, así que dos instancias no pueden contar dos
 *   veces el mismo hueco ni dejar una clave sin caducidad.
 *
 * Claves en Redis: `ratelimit:<prefijo>:<clave>` con TTL igual a la
 * ventana. Nada más se guarda en Redis; no hay datos de usuario.
 */
import Redis from "ioredis";
import { TRPCError } from "@trpc/server";
import type { Store } from "express-rate-limit";
import { moduleLogger } from "./logger";

const log = moduleLogger("rateLimit");

export type RateLimitBackendKind = "redis" | "memory";

export interface RateLimitHit {
  /** Número de intentos acumulados en la ventana actual (incluido este). */
  count: number;
  /** Instante (ms desde epoch) en el que se reinicia la ventana. */
  resetAtMs: number;
}

export interface RateLimitBackend {
  kind: RateLimitBackendKind;
  /** Suma un intento a la clave dentro de la ventana y devuelve el contador. */
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
  /** Contador actual de la clave, o undefined si no hay ninguno. */
  get(key: string): Promise<RateLimitHit | undefined>;
  /** Resta un intento (lo usa express-rate-limit para peticiones exentas). */
  decrement(key: string): Promise<void>;
  /** Borra el contador de la clave (p. ej. tras un login con éxito). */
  reset(key: string): Promise<void>;
  /** Libera recursos (cierra la conexión a Redis, si la hay). */
  shutdown(): Promise<void>;
}

/** Ventana fija en memoria: misma semántica que el limitador que había
 *  en `server/routers/auth.ts` antes de este cambio. */
export class MemoryRateLimitBackend implements RateLimitBackend {
  readonly kind: RateLimitBackendKind = "memory";
  private readonly entries = new Map<string, { count: number; resetAtMs: number }>();

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (!entry || now >= entry.resetAtMs) {
      const fresh = { count: 1, resetAtMs: now + windowMs };
      this.entries.set(key, fresh);
      return { ...fresh };
    }
    entry.count += 1;
    return { ...entry };
  }

  async get(key: string): Promise<RateLimitHit | undefined> {
    const entry = this.entries.get(key);
    if (!entry || Date.now() >= entry.resetAtMs) return undefined;
    return { ...entry };
  }

  async decrement(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }

  async reset(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async shutdown(): Promise<void> {
    this.entries.clear();
  }
}

/**
 * Script Lua: INCR atómico con caducidad. Si es el primer intento de la
 * ventana, pone el TTL; después devuelve el contador y el TTL restante.
 * Sin Lua, un INCR seguido de un EXPIRE en dos comandos podría dejar la
 * clave sin caducidad si el proceso muere entre ambos.
 */
const HIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {current, ttl}
`;

export class RedisRateLimitBackend implements RateLimitBackend {
  readonly kind: RateLimitBackendKind = "redis";

  constructor(private readonly client: Redis) {}

  private keyWithPrefix(key: string): string {
    return `ratelimit:${key}`;
  }

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const result = (await this.client.eval(
      HIT_LUA,
      1,
      this.keyWithPrefix(key),
      String(windowMs),
    )) as [number, number];
    const [count, ttlMs] = result;
    // PTTL devuelve -2 si la clave no existe (no debería pasar tras INCR)
    // y -1 si no tiene caducidad (tampoco, por el script); en ambos casos
    // se asume la ventana completa para no bloquear de más.
    const effectiveTtl = ttlMs > 0 ? ttlMs : windowMs;
    return { count, resetAtMs: Date.now() + effectiveTtl };
  }

  async get(key: string): Promise<RateLimitHit | undefined> {
    const fullKey = this.keyWithPrefix(key);
    const results = await this.client
      .pipeline()
      .get(fullKey)
      .pttl(fullKey)
      .exec();
    if (!results) return undefined;
    const countRaw = results[0][1] as string | null;
    const ttlMs = results[1][1] as number;
    if (countRaw === null || ttlMs < 0) return undefined;
    return { count: Number(countRaw), resetAtMs: Date.now() + ttlMs };
  }

  async decrement(key: string): Promise<void> {
    await this.client.decr(this.keyWithPrefix(key));
  }

  async reset(key: string): Promise<void> {
    await this.client.del(this.keyWithPrefix(key));
  }

  async shutdown(): Promise<void> {
    // `quit()` si sigue conectado; `disconnect()` si ya está caído.
    try {
      if (this.client.status === "ready" || this.client.status === "connecting") {
        await this.client.quit();
      } else {
        this.client.disconnect();
      }
    } catch {
      this.client.disconnect();
    }
  }
}

const REDIS_WARN_THROTTLE_MS = 60_000;

/**
 * Backend con degradación: intenta Redis y, si una operación falla
 * (Redis caído, red cortada, credenciales), registra un warning y usa el
 * backend en memoria para esa petición. La próxima petición vuelve a
 * intentar Redis, así que la recuperación es automática.
 */
export class FailoverRateLimitBackend implements RateLimitBackend {
  readonly kind: RateLimitBackendKind = "redis";
  private readonly memory = new MemoryRateLimitBackend();
  private lastWarnAt = 0;

  constructor(private readonly redis: RedisRateLimitBackend) {}

  private warnOnce(error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarnAt < REDIS_WARN_THROTTLE_MS) return;
    this.lastWarnAt = now;
    log.warn(
      { err: error },
      "Redis no responde: rate limiting degradado a memoria (por proceso). " +
        "Los contadores no se comparten entre instancias hasta que Redis vuelva.",
    );
  }

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    try {
      return await this.redis.hit(key, windowMs);
    } catch (error) {
      this.warnOnce(error);
      return this.memory.hit(key, windowMs);
    }
  }

  async get(key: string): Promise<RateLimitHit | undefined> {
    try {
      return await this.redis.get(key);
    } catch (error) {
      this.warnOnce(error);
      return this.memory.get(key);
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await this.redis.decrement(key);
    } catch (error) {
      this.warnOnce(error);
      await this.memory.decrement(key);
    }
  }

  async reset(key: string): Promise<void> {
    try {
      await this.redis.reset(key);
    } catch (error) {
      this.warnOnce(error);
    }
    // El reset debe limpiar también el contador de memoria que se haya
    // acumulado mientras Redis estaba caído (p. ej. un login con éxito
    // tras varios intentos fallidos durante la caída).
    await this.memory.reset(key);
  }

  async shutdown(): Promise<void> {
    await this.memory.shutdown();
    await this.redis.shutdown();
  }
}

/** Sin contraseña en el log: solo esquema, host, puerto y base. */
export function redactRedisUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "redis://<url-no-valida>";
  }
}

function createRedisClient(redisUrl: string): Redis {
  const client = new Redis(redisUrl, {
    // Falla rápido: un limitador no puede esperar 10 s por petición.
    connectTimeout: 1000,
    maxRetriesPerRequest: 1,
    // Sin cola offline: si Redis está caído, el comando falla de
    // inmediato y el FailoverBackend usa memoria, en vez de quedarse
    // esperando a que Redis vuelva.
    enableOfflineQueue: false,
    // Reintentos de conexión en segundo plano con backoff; null detiene
    // los reintentos tras ~10 intentos para no girar eternamente.
    retryStrategy: (times) => (times > 10 ? null : Math.min(times * 200, 2000)),
  });
  // Sin este listener, ioredis lanza el error y tumba el proceso.
  client.on("error", (error) => {
    log.warn(
      { err: error },
      "Error de conexión a Redis (rate limiting degradado a memoria).",
    );
  });
  return client;
}

/**
 * Crea el backend según el entorno. Llamar una sola vez al arrancar
 * (ver `getRateLimitBackend`); los tests usan las fábricas de abajo.
 */
export function createRateLimitBackend(
  redisUrl: string | undefined,
): RateLimitBackend {
  const url = (redisUrl ?? "").trim();
  if (!url) {
    log.warn(
      "REDIS_URL no está definida: rate limiting en memoria (por proceso). " +
        "Con varias instancias los contadores no se comparten y un atacante " +
        "puede multiplicar los intentos por el número de instancias. " +
        "Define REDIS_URL (p. ej. redis://redis:6379/0 en Docker Compose) para compartirlos.",
    );
    return new MemoryRateLimitBackend();
  }
  log.info(
    { redis: redactRedisUrl(url) },
    "Rate limiting con Redis (contador compartido entre instancias).",
  );
  const client = createRedisClient(url);
  return new FailoverRateLimitBackend(new RedisRateLimitBackend(client));
}

let singleton: RateLimitBackend | undefined;

/** Backend único del proceso, creado a partir de `REDIS_URL`. */
export function getRateLimitBackend(): RateLimitBackend {
  if (!singleton) singleton = createRateLimitBackend(process.env.REDIS_URL);
  return singleton;
}

/**
 * Adaptador de un `RateLimitBackend` a la interfaz `Store` de
 * express-rate-limit v8. Cada middleware necesita SU PROPIA instancia
 * (la librería lo comprueba): llama a esta fábrica una vez por limitador,
 * con un prefijo distinto.
 */
export function createExpressRateLimitStore(
  backend: RateLimitBackend,
  options: { keyPrefix: string },
): Store {
  let windowMs = 60_000;
  return {
    // false con Redis (las claves SÍ se comparten entre instancias),
    // true con memoria (cada instancia tiene las suyas).
    localKeys: backend.kind === "memory",
    prefix: options.keyPrefix,
    init(initOptions) {
      windowMs = initOptions.windowMs;
    },
    async increment(key: string) {
      const hit = await backend.hit(`${options.keyPrefix}${key}`, windowMs);
      return { totalHits: hit.count, resetTime: new Date(hit.resetAtMs) };
    },
    async decrement(key: string) {
      await backend.decrement(`${options.keyPrefix}${key}`);
    },
    async resetKey(key: string) {
      await backend.reset(`${options.keyPrefix}${key}`);
    },
    async get(key: string) {
      const hit = await backend.get(`${options.keyPrefix}${key}`);
      return hit
        ? { totalHits: hit.count, resetTime: new Date(hit.resetAtMs) }
        : undefined;
    },
  };
}

/** Opciones del limitador de login/registro (mismas que antes: 5/min). */
export const AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const AUTH_RATE_LIMIT_MAX_ATTEMPTS = 5;

export interface AuthRateLimiter {
  /** Suma un intento de la IP; lanza TOO_MANY_REQUESTS si supera el máximo. */
  check(ip: string): Promise<void>;
  /** Borra el contador de la IP (tras un login/registro con éxito). */
  clear(ip: string): Promise<void>;
}

/**
 * Limitador de login/registro sobre el backend compartido. Sustituye al
 * Map en memoria de `server/routers/auth.ts`: con Redis, los intentos
 * fallidos de una IP se suman en todas las instancias.
 */
export function createAuthRateLimiter(
  backend: RateLimitBackend,
  options: {
    windowMs?: number;
    maxAttempts?: number;
    onLimitExceeded?: (ip: string) => void;
  } = {},
): AuthRateLimiter {
  const windowMs = options.windowMs ?? AUTH_RATE_LIMIT_WINDOW_MS;
  const maxAttempts = options.maxAttempts ?? AUTH_RATE_LIMIT_MAX_ATTEMPTS;
  return {
    async check(ip: string): Promise<void> {
      const hit = await backend.hit(`auth:${ip}`, windowMs);
      if (hit.count > maxAttempts) {
        options.onLimitExceeded?.(ip);
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Demasiados intentos. Espera un minuto e inténtalo de nuevo.",
        });
      }
    },
    async clear(ip: string): Promise<void> {
      await backend.reset(`auth:${ip}`);
    },
  };
}
