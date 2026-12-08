import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { COOKIE_NAME } from "../../shared/const";
import { verifyPassword } from "../auth/password";
import { revokeLocalSession } from "../auth/session";
import { getSessionCookieOptions } from "../_core/cookies";
import { protectedProcedure, router } from "../_core/trpc";
import * as db from "../db";

/**
 * Derechos del titular — Ley 1581 de 2012 (Colombia), art. 8.
 *
 * - `exportMyData`: derecho de acceso (lit. a) — el titular descarga
 *   todos sus datos personales en JSON.
 * - `deleteMyAccount`: derecho de supresión (lit. e) y revocación de la
 *   autorización (lit. f) — borra la cuenta y todos sus datos personales.
 * - `acceptPolicy`: registra el consentimiento (art. 9) de cuentas
 *   creadas antes de que existiera el campo de aceptación en el registro.
 *
 * Todos los procedimientos son `protectedProcedure` y operan SIEMPRE sobre
 * `ctx.user.id`: el titular solo puede exportar o borrar sus propios
 * datos, nunca los de otro usuario. No hay ningún parámetro `userId` en
 * la entrada, así que no existe un IDOR por diseño.
 */
export const privacyRouter = router({
  exportMyData: protectedProcedure.query(async ({ ctx }) => {
    return db.exportUserData(ctx.user.id);
  }),

  acceptPolicy: protectedProcedure.mutation(async ({ ctx }) => {
    const user = await db.acceptPrivacyPolicy(ctx.user.id);
    return {
      success: true,
      privacyPolicyAcceptedAt: user?.privacyPolicyAcceptedAt ?? null,
    };
  }),

  deleteMyAccount: protectedProcedure
    .input(
      z.object({
        // La contraseña confirma que quien borra es el titular, no
        // alguien con la sesión abierta en un equipo ajeno.
        password: z.string().min(1, "Ingresa tu contraseña para confirmar."),
        // Doble confirmación explícita: hay que escribir ELIMINAR.
        confirmation: z.literal("ELIMINAR", {
          error: "Escribe ELIMINAR para confirmar el borrado de tu cuenta.",
        }),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const user = await db.getUserByEmail(ctx.user.email ?? "");
      if (!user || !user.passwordHash || !verifyPassword(input.password, user.passwordHash)) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "La contraseña no coincide.",
        });
      }

      // No dejar el sistema sin administradores: si es el último admin
      // registrado, primero debe designarse otro admin.
      if (user.role === "admin" && (await db.countRegisteredAdmins()) <= 1) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Eres el único administrador registrado. Designa otro administrador antes de eliminar tu cuenta.",
        });
      }

      const deleted = await db.deleteUserAndData(ctx.user.id);
      if (!deleted) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "La cuenta ya no existe.",
        });
      }

      // Revoca la sesión actual y borra la cookie: la cuenta ya no existe,
      // así que cualquier otro token del usuario también deja de ser válido
      // (el contexto tRPC resuelve el usuario desde la base en cada petición).
      await revokeLocalSession(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, {
        ...getSessionCookieOptions(ctx.req),
        maxAge: -1,
      });

      return { success: true } as const;
    }),
});
