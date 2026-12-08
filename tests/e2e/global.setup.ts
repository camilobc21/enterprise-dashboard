import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Siembra el usuario del seed en la BD de test antes del E2E.
 * `scripts/seed.mjs` es idempotente (reutiliza usuarios existentes) y
 * exige que la tabla `users` exista (migraciones aplicadas).
 * Solo toca la BD de test (TEST_DATABASE_URL).
 */
export default async function globalSetup(): Promise<void> {
  const databaseUrl =
    process.env.TEST_DATABASE_URL ??
    "mysql://test:testpass@127.0.0.1:3307/enterprise_test";
  await execFileAsync("node", ["scripts/seed.mjs"], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    timeout: 60_000,
  });
}
