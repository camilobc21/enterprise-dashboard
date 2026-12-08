/**
 * Integración real: registro y login contra MySQL real.
 *
 * Servidor Node REAL (Express + tRPC) + MySQL 8.0.42 real (BD de test
 * `enterprise_test`). Sin mocks de base de datos: cada aserción comprueba
 * la fila que quedó en MySQL y la cookie que devuelve el servidor.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ApiClient,
  queryDb,
  registerUser,
  resetTestDb,
  startTestServer,
  uniqueEmail,
  type TestServer,
} from "./testEnv";
import { COOKIE_NAME } from "../../shared/const";

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(async () => {
  await server.close();
});

beforeEach(async () => {
  await resetTestDb();
});

describe("auth contra MySQL real", () => {
  it("registra un usuario: crea la fila en MySQL con hash scrypt y devuelve cookie de sesión", async () => {
    const api = new ApiClient(server.url);
    const email = uniqueEmail("registro");

    const result = await api.register({
      name: "Ana Test",
      email,
      password: "Secreta123!",
    });

    expect(result.success).toBe(true);
    expect(result.user.email).toBe(email);
    expect(result.user.role).toBe("user");
    // La respuesta pública no incluye el hash (P0-1 de la auditoría).
    expect(result.user).not.toHaveProperty("passwordHash");
    // La cookie de sesión quedó en la jarra del cliente.
    expect(api.sessionCookie).toMatch(new RegExp(`^${COOKIE_NAME}=`));

    const rows = await queryDb<{ id: number; passwordHash: string; role: string; loginMethod: string }>(
      "SELECT id, passwordHash, role, loginMethod FROM users WHERE email = ?",
      [email],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("user");
    expect(rows[0].loginMethod).toBe("email_password");
    // El hash es scrypt con salt, nunca la contraseña en claro.
    expect(rows[0].passwordHash).toMatch(/^scrypt\$[^$]+\$[^$]+$/);
    expect(rows[0].passwordHash).not.toContain("Secreta123!");
    expect(result.user.id).toBe(rows[0].id);
  });

  it("el registro con el correo de ADMIN_EMAIL nace administrador", async () => {
    const adminEmail = process.env.ADMIN_EMAIL ?? "admin-test@enterprise.local";
    const { userId } = await registerUser(server.url, { email: adminEmail });
    const rows = await queryDb<{ role: string }>(
      "SELECT role FROM users WHERE id = ?",
      [userId],
    );
    expect(rows[0].role).toBe("admin");
  });

  it("rechaza registrar dos veces el mismo correo (CONFLICT) y no duplica la fila", async () => {
    const email = uniqueEmail("duplicado");
    await registerUser(server.url, { email });

    const api = new ApiClient(server.url);
    await expect(
      api.register({ name: "Otra", email, password: "Secreta123!" }),
    ).rejects.toMatchObject({ data: { code: "CONFLICT" } });

    const rows = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM users WHERE email = ?",
      [email],
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it("login con credenciales correctas devuelve JWT válido en cookie y auth.me resuelve el usuario", async () => {
    const { email, password } = await registerUser(server.url);
    // Nueva sesión limpia: sin cookie, `me` es null.
    const anon = new ApiClient(server.url);
    await expect(anon.client.auth.me.query()).resolves.toBeNull();

    const login = await anon.login(email, password);
    expect(login.success).toBe(true);
    expect(login.user.email).toBe(email);
    expect(anon.sessionCookie).toMatch(new RegExp(`^${COOKIE_NAME}=`));

    const me = await anon.client.auth.me.query();
    expect(me).toMatchObject({ id: login.user.id, email, role: "user" });
    expect(me).not.toHaveProperty("passwordHash");

    // El login actualiza lastSignedIn en MySQL.
    const rows = await queryDb<{ lastSignedIn: Date }>(
      "SELECT lastSignedIn FROM users WHERE email = ?",
      [email],
    );
    expect(rows[0].lastSignedIn).toBeInstanceOf(Date);
  });

  it("login con contraseña incorrecta o correo inexistente devuelve UNAUTHORIZED y no fija sesión", async () => {
    const { email, password } = await registerUser(server.url);
    const api = new ApiClient(server.url);

    await expect(api.login(email, "ClaveEquivocada1!")).rejects.toMatchObject({
      data: { code: "UNAUTHORIZED" },
    });
    expect(api.sessionCookie).toBeNull();

    await expect(
      api.login("nadie@enterprise.local", password),
    ).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    expect(api.sessionCookie).toBeNull();
  });

  it("auth.me sin cookie devuelve null (sin sesión no hay usuario)", async () => {
    const api = new ApiClient(server.url);
    await expect(api.client.auth.me.query()).resolves.toBeNull();
  });
});
