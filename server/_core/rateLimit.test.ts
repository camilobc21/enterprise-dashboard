/**
 * Tests del rate limiting compartido (docs/rate-limiting.md).
 *
 * Sin Redis: backend en memoria, adaptador Express y limitador de auth.
 * Con Redis real: define TEST_REDIS_URL (p. ej.
 * TEST_REDIS_URL=redis://127.0.0.1:6380/0) y se activan los tests que
 * comprueban que dos instancias comparten el contador.
 */
import express from "express";
import rateLimit from "express-rate-limit";
import Redis from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FailoverRateLimitBackend,
  MemoryRateLimitBackend,
  RedisRateLimitBackend,
  createAuthRateLimiter,
  createExpressRateLimitStore,
  createRateLimitBackend,
  redactRedisUrl,
} from "./rateLimit";

const TEST_REDIS_URL = process.env.TEST_REDIS_URL?.trim() || undefined;

describe("MemoryRateLimitBackend", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("cuenta intentos dentro de la ventana y reinicia al caducar", async () => {
    const backend = new MemoryRateLimitBackend();
    expect(await backend.hit("ip-1", 60_000)).toMatchObject({ count: 1 });
    expect(await backend.hit("ip-1", 60_000)).toMatchObject({ count: 2 });
    expect(await backend.get("ip-1")).toMatchObject({ count: 2 });
    vi.advanceTimersByTime(60_001);
    expect(await backend.get("ip-1")).toBeUndefined();
    expect(await backend.hit("ip-1", 60_000)).toMatchObject({ count: 1 });
  });

  it("aísla contadores por clave y los borra con reset/decrement", async () => {
    const backend = new MemoryRateLimitBackend();
    await backend.hit("a", 60_000);
    await backend.hit("a", 60_000);
    await backend.hit("b", 60_000);
    await backend.decrement("a");
    expect(await backend.get("a")).toMatchObject({ count: 1 });
    expect(await backend.get("b")).toMatchObject({ count: 1 });
    await backend.reset("a");
    expect(await backend.get("a")).toBeUndefined();
  });
});

describe("createExpressRateLimitStore", () => {
  it("bloquea con 429 tras superar el límite (middleware real)", async () => {
    const backend = new MemoryRateLimitBackend();
    const app = express();
    app.use(
      "/api",
      rateLimit({
        windowMs: 60_000,
        limit: 3,
        standardHeaders: "draft-7",
        legacyHeaders: false,
        store: createExpressRateLimitStore(backend, { keyPrefix: "api:" }),
        message: { error: "Demasiadas peticiones." },
      }),
    );
    app.get("/api/ping", (_req, res) => res.json({ ok: true }));

    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/api/ping`);
        statuses.push(res.status);
      }
      expect(statuses).toEqual([200, 200, 200, 429, 429]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("usa claves distintas por prefijo", async () => {
    const backend = new MemoryRateLimitBackend();
    const apiStore = createExpressRateLimitStore(backend, { keyPrefix: "api:" });
    const loginStore = createExpressRateLimitStore(backend, { keyPrefix: "login:" });
    await apiStore.increment("1.2.3.4");
    await apiStore.increment("1.2.3.4");
    expect(await loginStore.get?.("1.2.3.4")).toBeUndefined();
    expect(await apiStore.get?.("1.2.3.4")).toMatchObject({ totalHits: 2 });
  });
});

describe("createAuthRateLimiter", () => {
  it("permite 5 intentos, bloquea el 6º y se limpia tras el éxito", async () => {
    const limiter = createAuthRateLimiter(new MemoryRateLimitBackend());
    for (let i = 0; i < 5; i++) {
      await expect(limiter.check("203.0.113.7")).resolves.toBeUndefined();
    }
    await expect(limiter.check("203.0.113.7")).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    // Otra IP no está afectada.
    await expect(limiter.check("203.0.113.8")).resolves.toBeUndefined();
    // Un login con éxito limpia el contador de esa IP.
    await limiter.clear("203.0.113.7");
    await expect(limiter.check("203.0.113.7")).resolves.toBeUndefined();
  });
});

describe("createRateLimitBackend", () => {
  it("sin REDIS_URL usa memoria", () => {
    expect(createRateLimitBackend(undefined).kind).toBe("memory");
    expect(createRateLimitBackend("   ").kind).toBe("memory");
  });

  it("no vuelca la contraseña de Redis en el log", () => {
    expect(redactRedisUrl("redis://:secreto123@redis:6379/0")).toBe(
      "redis://redis:6379/0",
    );
  });
});

describe("FailoverRateLimitBackend", () => {
  it("sigue limitando en memoria si Redis falla", async () => {
    const throwingClient = {
      status: "end",
      eval: async () => {
        throw new Error("ECONNREFUSED");
      },
      pipeline: () => {
        throw new Error("ECONNREFUSED");
      },
      decr: async () => {
        throw new Error("ECONNREFUSED");
      },
      del: async () => {
        throw new Error("ECONNREFUSED");
      },
      quit: async () => {},
      disconnect: () => {},
      on: () => {},
    } as unknown as Redis;
    const backend = new FailoverRateLimitBackend(
      new RedisRateLimitBackend(throwingClient),
    );
    expect(await backend.hit("ip-caida", 60_000)).toMatchObject({ count: 1 });
    expect(await backend.hit("ip-caida", 60_000)).toMatchObject({ count: 2 });
    expect(await backend.get("ip-caida")).toMatchObject({ count: 2 });
    await backend.shutdown();
  });
});

describe.skipIf(!TEST_REDIS_URL)("RedisRateLimitBackend (TEST_REDIS_URL)", () => {
  const clients: Redis[] = [];

  function newClient(): Redis {
    // Sin enableOfflineQueue:false: los comandos se encolan hasta que la
    // conexión está lista, sin carreras en el primer comando.
    const client = new Redis(TEST_REDIS_URL as string);
    clients.push(client);
    return client;
  }

  async function readyClient(): Promise<Redis> {
    const client = newClient();
    await client.ping();
    return client;
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    }
  });

  it("comparte el contador entre dos instancias", async () => {
    const key = `test-compartido-${Date.now()}`;
    const instanciaA = new RedisRateLimitBackend(await readyClient());
    const instanciaB = new RedisRateLimitBackend(await readyClient());
    try {
      for (let i = 1; i <= 3; i++) {
        expect(await instanciaA.hit(key, 60_000)).toMatchObject({ count: i });
      }
      // La instancia B ve el contador de A: el límite es global.
      expect(await instanciaB.hit(key, 60_000)).toMatchObject({ count: 4 });
      expect(await instanciaB.get(key)).toMatchObject({ count: 4 });
      await instanciaB.decrement(key);
      expect(await instanciaA.get(key)).toMatchObject({ count: 3 });
    } finally {
      await instanciaA.reset(key);
    }
    expect(await instanciaA.get(key)).toBeUndefined();
  });

  it("la ventana caduca sola (TTL de Redis)", async () => {
    const key = `test-ttl-${Date.now()}`;
    const backend = new RedisRateLimitBackend(await readyClient());
    try {
      expect(await backend.hit(key, 200)).toMatchObject({ count: 1 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await backend.get(key)).toBeUndefined();
      expect(await backend.hit(key, 200)).toMatchObject({ count: 1 });
    } finally {
      await backend.reset(key);
    }
  });

  it("createRateLimitBackend con URL usa Redis y comparte contador", async () => {
    const backend = createRateLimitBackend(TEST_REDIS_URL);
    expect(backend.kind).toBe("redis");
    const key = `test-factory-${Date.now()}`;
    try {
      // La conexión de ioredis se establece en segundo plano al crear el
      // backend; esperar a que el contador aparezca en Redis antes de
      // afirmar nada: si no, el primer intento caería en el fallback en
      // memoria y el test no probaría Redis.
      const probe = new Redis(TEST_REDIS_URL as string);
      clients.push(probe);
      await probe.ping();
      const warmupKey = `test-warmup-${Date.now()}`;
      let redisReady = false;
      for (let i = 0; i < 20 && !redisReady; i++) {
        await backend.hit(warmupKey, 60_000);
        redisReady = (await probe.get(`ratelimit:${warmupKey}`)) !== null;
        if (!redisReady) await new Promise((r) => setTimeout(r, 100));
      }
      expect(redisReady).toBe(true);
      await backend.reset(warmupKey);
      expect(await backend.hit(key, 60_000)).toMatchObject({ count: 1 });
      expect(await backend.hit(key, 60_000)).toMatchObject({ count: 2 });
      // El contador está de verdad en Redis, no en memoria del proceso.
      expect(await probe.get(`ratelimit:${key}`)).toBe("2");
    } finally {
      await backend.reset(key);
      await backend.shutdown();
    }
  });
});
