import { defineConfig } from "vitest/config";
import path from "path";

const templateRoot = path.resolve(import.meta.dirname);

/**
 * Vitest para los tests de integración (MySQL real + Flask real).
 *
 * - Solo los archivos de integración bajo server/integration. Los
 *   unitarios siguen en `vitest.config.ts` y NO incluyen estos archivos:
 * - `setupFiles` fija DATABASE_URL/JWT_SECRET/ESP32_API_KEY de test antes
 *   de importar el servidor (ver server/integration/setupEnv.ts).
 * - `singleFork`: los tests comparten una BD y el puerto 5000 de Flask;
 *   no pueden correr en paralelo entre archivos.
 * - Requiere MySQL de test levantado y migraciones aplicadas:
 *   ver server/integration/README.md.
 */
export default defineConfig({
  root: templateRoot,
  resolve: {
    alias: {
      "@": path.resolve(templateRoot, "client", "src"),
      "@shared": path.resolve(templateRoot, "shared"),
      "@assets": path.resolve(templateRoot, "attached_assets"),
    },
  },
  test: {
    environment: "node",
    include: ["server/integration/**/*.integration.test.ts"],
    setupFiles: ["server/integration/setupEnv.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      reportsDirectory: "./coverage-integration",
      include: ["server/**/*.ts"],
      exclude: [
        "server/**/*.test.ts",
        "server/integration/**",
        "server/_core/vite.ts",
        "server/_core/index.ts",
      ],
    },
  },
});
