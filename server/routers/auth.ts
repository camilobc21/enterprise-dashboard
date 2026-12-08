import { TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { COOKIE_NAME, SESSION_TTL_MS } from "../../shared/const";
import { hashPassword, verifyPassword } from "../auth/password";
import { createLocalSession, revokeLocalSession } from "../auth/session";
import { getSessionCookieOptions } from "../_core/cookies";
import { recordAuditEvent } from "../_core/auditLog";
import {
  createAuthRateLimiter,
  getRateLimitBackend,
} from "../_core/rateLimit";
import { publicProcedure, router } from "../_core/trpc";
import * as db from "../db";

const credentialsSchema = z.object({
  email: z.string().trim().toLowerCase().email("Ingresa un correo válido."),
  password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres."),
});

// Rate limiting para login/registro (auditoría 2026-12-07, §4.6; Redis
// 2026-12-07, docs/rate-limiting.md): 5 intentos por IP por minuto; al
// sexto se responde 429. Antes era un Map en memoria de un solo proceso;
// ahora usa el backend compartido (Redis con REDIS_URL, memoria si no),
// así que los intentos se suman en todas las instancias. Un login con
// éxito limpia el contador de esa IP.
const authRateLimiter = createAuthRateLimiter(getRateLimitBackend());

function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const firstForwarded = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(",")[0]?.trim();
  return firstForwarded || req.ip || req.socket?.remoteAddress || "unknown";
}

async function checkAuthRateLimit(req: Request): Promise<void> {
  await authRateLimiter.check(getClientIp(req));
}

async function clearAuthRateLimit(req: Request): Promise<void> {
  await authRateLimiter.clear(getClientIp(req));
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
        // Consentimiento Ley 1581 de 2012 (art. 9): sin aceptar la política
        // de privacidad no se crea la cuenta. `z.literal(true)` rechaza
        // tanto `false` como la ausencia del campo.
        privacyAccepted: z.literal(true, {
          error: "Debes aceptar la política de privacidad para crear tu cuenta.",
        }),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await checkAuthRateLimit(ctx.req);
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
        privacyPolicyAcceptedAt: new Date(),
      });

      const token = await createLocalSession({
        userId: user.id,
        email: user.email,
      });
      setSessionCookie(ctx.res, ctx.req, token);
      await clearAuthRateLimit(ctx.req);
      await recordAuditEvent(ctx, {
        userId: user.id,
        action: "auth.register",
        entityType: "user",
        entityId: String(user.id),
        changes: { email: user.email, role: user.role },
      });

      return {
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          tenantId: user.tenantId,
        },
      };
    }),

  login: publicProcedure.input(credentialsSchema).mutation(async ({ input, ctx }) => {
    await checkAuthRateLimit(ctx.req);
    const user = await db.getUserByEmail(input.email);
    if (!user || !user.passwordHash || !verifyPassword(input.password, user.passwordHash)) {
      // Login fallido: se audita sin revelar si el correo existe. El userId
      // solo se registra cuando el usuario existe; nunca se guarda la contraseña.
      await recordAuditEvent(ctx, {
        userId: user?.id ?? null,
        action: "auth.login_failed",
        entityType: "user",
        entityId: user ? String(user.id) : undefined,
        changes: { email: input.email },
        status: "failure",
        errorMessage: "Credenciales inválidas.",
      });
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
    await clearAuthRateLimit(ctx.req);
    await recordAuditEvent(ctx, {
      userId: user.id,
      action: "auth.login",
      entityType: "user",
      entityId: String(user.id),
    });

    return {
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        tenantId: user.tenantId,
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
      privacyPolicyAcceptedAt: ctx.user.privacyPolicyAcceptedAt,
      tenantId: ctx.user.tenantId,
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
    await recordAuditEvent(ctx, {
      userId: ctx.user?.id ?? null,
      action: "auth.logout",
      entityType: "user",
      entityId: ctx.user ? String(ctx.user.id) : undefined,
    });
    return { success: true } as const;
  }),
});
