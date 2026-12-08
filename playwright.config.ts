import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";

/**
 * Playwright E2E (flujo crítico real, con navegador real).
 *
 * - `webServer` levanta el servidor Node de PRODUCCIÓN (`dist/index.js`,
 *   requiere `pnpm build` antes) contra la BD de test `enterprise_test`.
 * - `globalSetup` siembra el usuario del seed en esa BD
 *   (admin@enterprise.local / Admin1234! — credenciales de desarrollo del
 *   propio repo, solo para la BD de test).
 * - Chromium: en este entorno la descarga de `playwright install` está
 *   bloqueada por política de egreso; se usa el Chromium sandboxed del
 *   sistema (`/opt/hatch/bin/hatch-chromium-sandbox`) cuando existe. Si
 *   no existe, Playwright usa su Chromium habitual
 *   (`pnpm exec playwright install chromium`).
 */
const SANDBOX_CHROMIUM = "/opt/hatch/bin/hatch-chromium-sandbox";

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  "mysql://test:testpass@127.0.0.1:3307/enterprise_test";

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/global.setup.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:3100",
    trace: "retain-on-failure",
    ...(existsSync(SANDBOX_CHROMIUM)
      ? { launchOptions: { executablePath: SANDBOX_CHROMIUM } }
      : {}),
  },
  webServer: {
    command: "node dist/index.js",
    url: "http://127.0.0.1:3100",
    reuseExistingServer: true,
    timeout: 120_000,
    env: {
      NODE_ENV: "production",
      PORT: "3100",
      DATABASE_URL: testDatabaseUrl,
      JWT_SECRET:
        process.env.TEST_JWT_SECRET ??
        "test-jwt-secret-solo-para-tests-de-integracion-0123456789",
      ADMIN_EMAIL: "admin@enterprise.local",
    },
  },
});
