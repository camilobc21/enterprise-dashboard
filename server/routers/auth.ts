import { TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { COOKIE_NAME, SESSION_TTL_MS } from "../../shared/const";
import { hashPassword, verifyPassword } from "../auth/password";
import { createLocalSession, revokeLocalSession } from "../auth/session";
import { getSessionCookieOptions } from "../_core/cookies";
import { publicProcedure, router } from "../_core/trpc";
import * as db from "../db";

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email("Ingresa un correo válido."),
  password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres."),
});

// Rate limiting en memoria para login/registro (auditoría 2026-12-07, §4.6):
// 5 intentos por IP por minuto; al sexto se responde 429. Es una defensa
// básica de un solo proceso: si la app escala a varios procesos, hay que
// sustituirlo por un limitador compartido (p. ej. Redis). Un login con
// éxito limpia el contador de esa IP.
const AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
const AUTH_RATE_LIMIT_MAX_ATTEMPTS = 5;
const authAttempts = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const firstForwarded = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(",")[0]?.trim();
  return firstForwarded || req.ip || req.socket?.remoteAddress || "unknown";
}

function checkAuthRateLimit(req: Request): void {
  const ip = getClientIp(req);
  const now = Date.now();
  const entry = authAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    authAttempts.set(ip, { count: 1, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS });
    return;
  }
  entry.count += 1;
  if (entry.count > AUTH_RATE_LIMIT_MAX_ATTEMPTS) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Demasiados intentos. Espera un minuto e inténtalo de nuevo.",
    });
  }
}

function clearAuthRateLimit(req: Request): void {
  authAttempts.delete(getClientIp(req));
}

function setSessionCookie(
  res: Response,
  req: Request,
  token: string
) {
  res.cookie(COOKIE_NAME, token, {
    ...getSessionCookieOptions(req),
    maxAge: SESSION_TTL_MS,
  });
}

export const authRouter = router({
  register: publicProcedure
    .input(
      credentialsSchema.extend({
        name: z.string().trim().min(1, "Ingresa tu nombre.").max(120),
      })
    )
    .mutation(async ({ input, ctx }) => {
      checkAuthRateLimit(ctx.req);
      const existingUser = await db.getUserByEmail(input.email);
      if (existingUser) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Ya existe una cuenta con este correo.",
        });
      }

      const user = await db.createLocalUser({
        openId: `local:${randomUUID()}`,
        name: input.name,
        email: input.email,
        passwordHash: hashPassword(input.password),
      });

      const token = await createLocalSession({
        userId: user.id,
        email: user.email,
      });
      setSessionCookie(ctx.res, ctx.req, token);
      clearAuthRateLimit(ctx.req);

      return {
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
        },
      };
    }),

  login: publicProcedure.input(credentialsSchema).mutation(async ({ input, ctx }) => {
    checkAuthRateLimit(ctx.req);
    const user = await db.getUserByEmail(input.email);
    if (!user || !user.passwordHash || !verifyPassword(input.password, user.passwordHash)) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Correo o contraseña incorrectos.",
      });
    }

    await db.updateUserLastSignedIn(user.id);
    const token = await createLocalSession({
      userId: user.id,
      email: user.email,
    });
    setSessionCookie(ctx.res, ctx.req, token);
    clearAuthRateLimit(ctx.req);

    return {
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    };
  }),

  // Proyección pública: nunca se devuelve el usuario completo de BD
  // (auditoría 2026-12-07, §4.1: antes se filtraba passwordHash).
  me: publicProcedure.query(({ ctx }) => {
    if (!ctx.user) return null;
    return {
      id: ctx.user.id,
      name: ctx.user.name,
      email: ctx.user.email,
      role: ctx.user.role,
      openId: ctx.user.openId,
    };
  }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    // Revoca el token en BD para que no siga válido tras el logout
    // (auditoría 2026-12-07, §4.5); además se borra la cookie.
    await revokeLocalSession(ctx.req);
    ctx.res.clearCookie(COOKIE_NAME, {
      ...getSessionCookieOptions(ctx.req),
      maxAge: -1,
    });
    return { success: true } as const;
  }),
});
