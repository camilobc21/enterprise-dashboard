/**
 * Integración real: revocación de sesión (logout) contra MySQL real.
 *
 * El logout debe insertar el `jti` del JWT en `revoked_sessions` y, a
 * partir de ahí, ese token deja de ser válido aunque no haya caducado
 * (P0-5 de la auditoría empresarial, migración 0007). Se comprueba en
 * MySQL, en la verificación del token y a través de `auth.me` por HTTP.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodeJwt } from "jose";
import {
  queryDb,
  registerUser,
  resetTestDb,
  startTestServer,
  ApiClient,
  type TestServer,
} from "./testEnv";
import { verifySessionToken } from "../auth/session";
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

function tokenFromCookie(cookie: string | null): string {
  expect(cookie).toMatch(new RegExp(`^${COOKIE_NAME}=`));
  return (cookie as string).slice(COOKIE_NAME.length + 1);
}

describe("revocación de sesión (MySQL real)", () => {
  it("logout invalida el token: queda en revoked_sessions y auth.me deja de resolverlo", async () => {
    const { api, userId } = await registerUser(server.url);
    const cookie = api.sessionCookie;
    const token = tokenFromCookie(cookie);
    const jti = decodeJwt(token).jti as string;
    expect(jti).toBeTruthy();

    // Antes del logout el token es válido por HTTP y por verificación directa.
    expect((await api.client.auth.me.query())?.id).toBe(userId);
    expect(await verifySessionToken(token)).toMatchObject({ userId, jti });

    const logout = await api.logout();
    expect(logout.success).toBe(true);
    expect(api.sessionCookie).toBeNull();

    // La revocación quedó registrada en MySQL.
    const revoked = await queryDb<{ jti: string; userId: number }>(
      "SELECT jti, userId FROM revoked_sessions WHERE jti = ?",
      [jti],
    );
    expect(revoked).toHaveLength(1);
    expect(revoked[0].userId).toBe(userId);

    // El mismo token ya no verifica ni por HTTP ni directamente.
    expect(await verifySessionToken(token)).toBeNull();
    const stale = new ApiClient(server.url);
    stale.setSessionCookie(cookie);
    await expect(stale.client.auth.me.query()).resolves.toBeNull();
  });

  it("tras el logout, un login nuevo funciona con un jti distinto y el viejo sigue revocado", async () => {
    const { api, email, password, userId } = await registerUser(server.url);
    const oldToken = tokenFromCookie(api.sessionCookie);
    const oldJti = decodeJwt(oldToken).jti as string;

    await api.logout();
    await api.login(email, password);
    const newToken = tokenFromCookie(api.sessionCookie);
    const newJti = decodeJwt(newToken).jti as string;

    expect(newJti).not.toBe(oldJti);
    expect((await api.client.auth.me.query())?.id).toBe(userId);
    expect(await verifySessionToken(newToken)).toMatchObject({ userId, jti: newJti });
    expect(await verifySessionToken(oldToken)).toBeNull();

    const rows = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM revoked_sessions WHERE userId = ?",
      [userId],
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it("logout sin sesión no rompe nada y no crea revocaciones", async () => {
    const api = new ApiClient(server.url);
    const result = await api.logout();
    expect(result.success).toBe(true);
    const rows = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM revoked_sessions",
    );
    expect(Number(rows[0].n)).toBe(0);
  });
});
