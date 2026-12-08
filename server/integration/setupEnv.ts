/**
 * Configuración de entorno para los tests de integración.
 *
 * Se ejecuta como `setupFiles` ANTES de importar cualquier módulo del
 * servidor: `server/db.ts` cachea el pool en la primera llamada a
 * `getDb()` leyendo `process.env.DATABASE_URL`, y `server/auth/session.ts`
 * lee `JWT_SECRET` en cada firma/verificación, así que ambas variables
 * deben estar fijadas antes de que los tests importen el servidor.
 *
 * Variables (todas con prefijo TEST_ para no pisar el entorno real):
 *   TEST_DATABASE_URL   MySQL de test, BD separada (p. ej.
 *                       mysql://test:testpass@127.0.0.1:3307/enterprise_test).
 *                       NUNCA apuntar a la BD de producción.
 *   TEST_JWT_SECRET     Secreto de firma de los JWT de test.
 *   TEST_ADMIN_EMAIL    Correo que nace admin al registrarse.
 *   TEST_ESP32_API_KEY  Clave compartida Node <-> Flask en los tests.
 *   TEST_FLASK_URL      URL base de Flask en los tests.
 *
 * Si no se define TEST_DATABASE_URL, los tests de integración fallan con
 * un mensaje claro en vez de arrancar contra una BD equivocada.
 */
const required = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (!value) {
    throw new Error(
      `[integration] Falta ${name}. Los tests de integración necesitan MySQL real: ` +
        `exporta TEST_DATABASE_URL (BD de test separada) antes de correrlos. ` +
        `Ver server/integration/README.md.`,
    );
  }
  return value;
};

const testDatabaseUrl = required(
  "TEST_DATABASE_URL",
  "mysql://test:testpass@127.0.0.1:3307/enterprise_test",
);
process.env.DATABASE_URL = testDatabaseUrl;
process.env.JWT_SECRET = required(
  "TEST_JWT_SECRET",
  "test-jwt-secret-solo-para-tests-de-integracion-0123456789",
);
process.env.ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL ?? "admin-test@enterprise.local";
process.env.ESP32_API_KEY =
  process.env.TEST_ESP32_API_KEY ?? "clave-test-esp32-solo-tests";
process.env.FLASK_API_URL =
  process.env.TEST_FLASK_URL ?? "http://127.0.0.1:5000";
process.env.NODE_ENV = "test";
