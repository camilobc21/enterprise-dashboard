/**
 * Utilidades compartidas por los tests de integración (MySQL real).
 *
 * - `startTestServer()`: levanta el servidor Express + tRPC REAL (el mismo
 *   `appRouter` y `createContext` de producción) en un puerto efímero,
 *   contra la BD de test. NO monta los limitadores perimetrales de
 *   `server/_core/index.ts` (apiLimiter/loginLimiter): esos se prueban por
 *   separado; aquí lo que se verifica es router + sesión + MySQL.
 * - `ApiClient`: cliente tRPC (`@trpc/client` + httpBatchLink) con jarra de
 *   cookies, para que cada usuario de test tenga su propia sesión como un
 *   navegador real.
 * - `resetTestDb()` / `queryDb()`: acceso directo a MySQL para preparar y
 *   comprobar el estado (filas, hashes, revocaciones).
 * - `startFlask()` / `stopFlask()`: levanta `app.py` REAL con el venv de
 *   test, contra la misma BD de test.
 *
 * Todo apunta a la BD de test (`TEST_DATABASE_URL`); nunca a producción.
 * Cada archivo de test corre en su propio worker de vitest y limpia sus
 * tablas en `beforeEach` (TRUNCATE con FOREIGN_KEY_CHECKS=0).
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import mysql from "mysql2/promise";
import { appRouter, type AppRouter } from "../routers";
import { createContext } from "../_core/context";
import { COOKIE_NAME } from "../../shared/const";

export const TEST_DATABASE_URL =
  process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL ?? "";
export const TEST_ESP32_API_KEY = process.env.ESP32_API_KEY ?? "";
export const TEST_FLASK_URL = process.env.FLASK_API_URL ?? "http://127.0.0.1:5000";
export const TEST_ADMIN_EMAIL =
  process.env.ADMIN_EMAIL ?? "admin-test@enterprise.local";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

export function uniqueEmail(prefix = "test"): string {
  return `${prefix}+${randomUUID().slice(0, 8)}@enterprise.local`;
}

export function uniqueDeviceId(prefix = "esp32-test"): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/** Conexión directa a MySQL para aserciones sobre el estado real. */
export async function queryDb<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const connection = await mysql.createConnection(TEST_DATABASE_URL);
  try {
    const [rows] = await connection.query(sql, params);
    return rows as T[];
  } finally {
    await connection.end();
  }
}

/** Vacía todas las tablas de la BD de test (orden seguro con FK apagadas). */
export async function resetTestDb(): Promise<void> {
  const connection = await mysql.createConnection(TEST_DATABASE_URL);
  try {
    const [tables] = await connection.query(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()",
    );
    await connection.query("SET FOREIGN_KEY_CHECKS=0");
    // DELETE, no TRUNCATE: en este entorno TRUNCATE (DDL + fsync por
    // tabla) tarda ~1 s por tabla y el reset se iba a ~19 s; DELETE tarda
    // milisegundos. No se depende de AUTO_INCREMENT concretos.
    for (const { name } of tables as Array<{ name: string }>) {
      if (name === "__drizzle_migrations") continue;
      // Multi-tenant (migración 0009): `plans` y `organizations` son datos
      // semilla, no datos de test. Si se borran, `ensureDefaultTenant()`
      // no puede recrear el tenant por defecto porque su `planSlug`
      // ("personal") referencia `plans.slug` por FK. Se conservan: el
      // tenant por defecto (id 1) y los dos planes sembrados por la
      // migración. Los tests de integración solo usan ese tenant.
      if (name === "plans" || name === "organizations") continue;
      await connection.query(`DELETE FROM \`${name}\``);
    }
    await connection.query("SET FOREIGN_KEY_CHECKS=1");
  } finally {
    await connection.end();
  }
}

export type TestServer = {
  url: string;
  close: () => Promise<void>;
};

/** Levanta el servidor Node real (Express + tRPC) en un puerto efímero. */
export async function startTestServer(): Promise<TestServer> {
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.use(
    "/api/trpc",
    createExpressMiddleware({ router: appRouter, createContext }),
  );

  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("[integration] No se pudo abrir el puerto del servidor de test");
  }
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/**
 * Cliente tRPC con jarra de cookies (una instancia = una sesión de usuario,
 * como un navegador). Cada respuesta que trae `Set-Cookie: app_session_id`
 * actualiza la jarra; cada petición envía la cookie guardada.
 */
export class ApiClient {
  readonly client: ReturnType<typeof createTRPCClient<AppRouter>>;
  private readonly baseUrl: string;
  private cookie: string | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
    this.client = createTRPCClient<AppRouter>({
      links: [
        httpLink({
          url: `${baseUrl}/api/trpc`,
          transformer: superjson,
          fetch: async (input, init) => {
            const headers: Record<string, string> = {
              ...(init?.headers as Record<string, string> | undefined),
            };
            if (this.cookie) headers.cookie = this.cookie;
            const response = await fetch(input, { ...init, headers });
            // Captura la cookie de sesión que devuelve el servidor
            // (login/registro la fijan; logout la borra).
            const setCookies =
              typeof (response.headers as Headers & { getSetCookie?: () => string[] })
                .getSetCookie === "function"
                ? response.headers.getSetCookie()
                : [response.headers.get("set-cookie") ?? ""];
            for (const setCookie of setCookies) {
              const match = setCookie.match(
                new RegExp(`${COOKIE_NAME}=([^;]*)`),
              );
              if (match) {
                this.cookie = match[1]
                  ? `${COOKIE_NAME}=${match[1]}`
                  : null;
              }
            }
            return response;
          },
        }),
      ],
    });
  }

  /** Cookie de sesión actual (para reutilizarla fuera del cliente). */
  get sessionCookie(): string | null {
    return this.cookie;
  }

  /** Fija la cookie de sesión a mano (p. ej. un token ya revocado). */
  setSessionCookie(cookie: string | null): void {
    this.cookie = cookie;
  }

  async register(input: { name: string; email: string; password: string }) {
    // Ley 1581: el registro exige aceptar la política de privacidad.
    return this.client.auth.register.mutate({ ...input, privacyAccepted: true as const });
  }

  async login(email: string, password: string) {
    return this.client.auth.login.mutate({ email, password });
  }

  async logout() {
    const result = await this.client.auth.logout.mutate();
    this.cookie = null;
    return result;
  }
}

/** Registra un usuario nuevo y devuelve su cliente ya autenticado. */
export async function registerUser(
  baseUrl: string,
  overrides: Partial<{ name: string; email: string; password: string }> = {},
): Promise<{ api: ApiClient; email: string; password: string; userId: number }> {
  const api = new ApiClient(baseUrl);
  const email = overrides.email ?? uniqueEmail();
  const password = overrides.password ?? "Test1234!";
  const name = overrides.name ?? "Usuario Test";
  const result = await api.register({ name, email, password });
  // El registro ya deja la cookie de sesión en la jarra del cliente.
  return { api, email, password, userId: result.user.id };
}

export type FlaskProcess = {
  url: string;
  stop: () => Promise<void>;
};

/** Levanta Flask REAL (`app.py`) contra la BD de test. Puerto 5000 fijo (app.py). */
export async function startFlask(extraEnv: Record<string, string> = {}): Promise<FlaskProcess> {
  // Intérprete de Python con Flask+PyMySQL: variable de entorno, venv
  // hermano del repo (layout de este entorno de test) o `python3`.
  const candidates = [
    process.env.TEST_FLASK_PYTHON,
    path.resolve(REPO_ROOT, "..", "flask-venv", "bin", "python"),
    "python3",
  ].filter((c): c is string => Boolean(c));
  const pythonBin =
    candidates.find((c) => c === "python3" || existsSync(c)) ?? "python3";
  const child: ChildProcess = spawn(
    pythonBin,
    ["app.py"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL,
        ESP32_API_KEY: TEST_ESP32_API_KEY,
        WIFI_OWNER_EMAIL: extraEnv.WIFI_OWNER_EMAIL ?? TEST_ADMIN_EMAIL,
        PYTHONUNBUFFERED: "1",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const url = TEST_FLASK_URL;
  const deadline = Date.now() + 30_000;
  // Esperar a que /api/health responda 200 (Flask conectado a MySQL).
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`[integration] Flask murió al arrancar: ${stderr.slice(-2000)}`);
    }
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) {
        return {
          url,
          stop: () =>
            new Promise<void>((resolve) => {
              child.once("exit", () => resolve());
              child.kill("SIGTERM");
              setTimeout(() => {
                if (child.exitCode === null) child.kill("SIGKILL");
                resolve();
              }, 5_000).unref();
            }),
        };
      }
    } catch {
      // Aún no escucha; reintentar.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  child.kill("SIGKILL");
  throw new Error(
    `[integration] Flask no respondió en /api/health en 30 s. stderr: ${stderr.slice(-2000)}`,
  );
}
