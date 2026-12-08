import { parse as parseCookieHeader } from "cookie";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import { COOKIE_NAME, SESSION_TTL_MS, SESSION_VERSION } from "../../shared/const";
import { isSessionRevoked, revokeSession } from "../db";

const SESSION_ISSUER = "enterprise-dashboard";
const SESSION_AUDIENCE = "enterprise-dashboard-web";

function getSessionSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET must be configured to use local authentication");
  }

  return new TextEncoder().encode(secret);
}

export async function createLocalSession(input: {
  userId: number;
  email: string | null;
}) {
  // Sesiones de 7 días como máximo (auditoría 2026-12-07, §4.5: antes 1 año
  // sin revocación). Cada token lleva un `jti` único para poder revocarlo
  // en el logout, y una versión de formato: los tokens emitidos antes de
  // esta corrección (sin versión) se rechazan y obligan a iniciar sesión
  // de nuevo, porque de lo contrario seguirían válidos hasta 1 año.
  const expiresAt = Math.floor((Date.now() + SESSION_TTL_MS) / 1000);
  const jti = randomUUID();

  return new SignJWT({ email: input.email ?? "", v: SESSION_VERSION })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(String(input.userId))
    .setIssuer(SESSION_ISSUER)
    .setAudience(SESSION_AUDIENCE)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(getSessionSecret());
}

export type VerifiedSession = {
  userId: number;
  jti: string;
  expiresAt: Date;
};

/**
 * Verifica la firma, la caducidad, la versión del formato y que el token no
 * esté revocado. Devuelve null si algo falla (nunca lanza).
 */
export async function verifySessionToken(token: string): Promise<VerifiedSession | null> {
  try {
    const { payload } = await jwtVerify(token, getSessionSecret(), {
      algorithms: ["HS256"],
      issuer: SESSION_ISSUER,
      audience: SESSION_AUDIENCE,
    });
    if (payload.v !== SESSION_VERSION) return null;
    const jti = typeof payload.jti === "string" && payload.jti ? payload.jti : null;
    if (!jti) return null;
    const userId = Number(payload.sub);
    if (!Number.isSafeInteger(userId) || userId <= 0) return null;
    if (await isSessionRevoked(jti)) return null;
    const expiresAt = payload.exp ? new Date(payload.exp * 1000) : new Date(Date.now() + SESSION_TTL_MS);
    return { userId, jti, expiresAt };
  } catch {
    return null;
  }
}

/** Extrae el token de sesión de una cabecera `Cookie` cruda. */
export function getSessionTokenFromCookieHeader(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  return parseCookieHeader(cookieHeader)[COOKIE_NAME] ?? null;
}

export async function getLocalSessionUserId(req: Request) {
  const token = getSessionTokenFromCookieHeader(req.headers.cookie);
  if (!token) return null;
  const session = await verifySessionToken(token);
  return session ? session.userId : null;
}

/**
 * Revoca el token de sesión de la petición (logout): su `jti` queda
 * registrado en `revoked_sessions` y deja de ser válido aunque no haya
 * caducado. Si el token ya es inválido o no tiene `jti`, no hay nada que
 * revocar. Nunca lanza.
 */
export async function revokeLocalSession(req: Request): Promise<boolean> {
  const token = getSessionTokenFromCookieHeader(req.headers.cookie);
  if (!token) return false;
  try {
    const payload = decodeJwt(token);
    const jti = typeof payload.jti === "string" && payload.jti ? payload.jti : null;
    const userId = Number(payload.sub);
    if (!jti || !Number.isSafeInteger(userId) || userId <= 0) return false;
    // Solo se revoca si la firma es válida: un token falsificado no debe
    // poder envenenar la tabla de revocación.
    const verified = await verifySessionToken(token);
    if (!verified) {
      // verifySessionToken devuelve null también si ya estaba revocado.
      return (await isSessionRevoked(jti)) || false;
    }
    return revokeSession(jti, userId, verified.expiresAt);
  } catch {
    return false;
  }
}
