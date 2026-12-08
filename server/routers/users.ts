import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { recordAuditEvent } from "../_core/auditLog";
import { countRegisteredAdmins, getAllUsers, getUserById, updateUserRole, deleteUser } from "../db";

// Los usuarios locales registrados con correo/contraseña tienen openId
// `local:<uuid>` (ver createLocalUser). Antes se comprobaba
// `passwordHash` para saber si el usuario era local, pero ese campo ya no
// sale de la capa de datos (auditoría 2026-12-07, §4.1); el prefijo del
// openId es el marcador equivalente sin exponer el hash.
function isLocalUser(user: { openId: string }): boolean {
  return user.openId.startsWith("local:");
}

export const usersRouter = router({
  // Multi-tenant (migración 0009): un admin solo lista los usuarios de SU
  // tenant, no todos los del sistema.
  getAll: adminProcedure
    .input(z.object({ limit: z.number().default(50), offset: z.number().default(0) }).optional())
    .query(({ ctx, input }) => getAllUsers(ctx.user.tenantId, input?.limit ?? 50, input?.offset ?? 0)),

  // getUserById ya devuelve solo la proyección pública (sin passwordHash).
  getUser: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ ctx, input }) => {
      // Un usuario solo puede consultar su propio perfil; el admin puede
      // consultar cualquiera de SU tenant (auditoría 2026-12-07, §4.2;
      // multi-tenant, migración 0009). Ver un usuario de otro tenant es
      // FORBIDDEN aunque se sea admin: el rol admin sigue siendo global
      // solo para no dejar el sistema sin administradores.
      if (input.id !== ctx.user.id && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para ver este usuario." });
      }
      const targetUser = await getUserById(input.id);
      if (!targetUser) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Usuario no encontrado" });
      }
      if (targetUser.tenantId !== ctx.user.tenantId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para ver este usuario." });
      }
      return targetUser;
    }),

  getCurrentUser: protectedProcedure.query(({ ctx }) => ({
    id: ctx.user.id,
    name: ctx.user.name,
    email: ctx.user.email,
    role: ctx.user.role,
    openId: ctx.user.openId,
    tenantId: ctx.user.tenantId,
  })),

  updateRole: adminProcedure
    .input(z.object({ userId: z.number(), role: z.enum(["user", "admin"]) }))
    .mutation(async ({ input, ctx }) => {
      const targetUser = await getUserById(input.userId);
      if (!targetUser || !isLocalUser(targetUser)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Usuario registrado no encontrado" });
      }
      // Multi-tenant: un admin no gestiona usuarios de otro tenant.
      if (targetUser.tenantId !== ctx.user.tenantId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para gestionar este usuario." });
      }

      if (targetUser.id === ctx.user.id && input.role !== "admin") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No puedes quitarte el rol de administrador" });
      }

      if (targetUser.role === "admin" && input.role !== "admin") {
        const adminCount = await countRegisteredAdmins();
        if (adminCount <= 1) {
          throw new TRPCError({ code: "CONFLICT", message: "Debe existir al menos un administrador" });
        }
      }

      const updated = await updateUserRole(input.userId, input.role);
      if (!updated) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Usuario registrado no encontrado" });
      }
      await recordAuditEvent(ctx, {
        userId: ctx.user.id,
        action: "user.role_change",
        entityType: "user",
        entityId: String(input.userId),
        changes: { previousRole: targetUser.role, newRole: input.role },
      });
      // updateUserRole ya devuelve la proyección pública (sin passwordHash).
      return updated;
    }),

  deleteUser: adminProcedure
    .input(z.object({ userId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      if (input.userId === ctx.user?.id) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No puedes eliminar tu propia cuenta" });
      }

      const targetUser = await getUserById(input.userId);
      if (!targetUser || !isLocalUser(targetUser)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Usuario registrado no encontrado" });
      }
      // Multi-tenant: un admin no gestiona usuarios de otro tenant.
      if (targetUser.tenantId !== ctx.user.tenantId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para gestionar este usuario." });
      }

      if (targetUser.role === "admin" && await countRegisteredAdmins() <= 1) {
        throw new TRPCError({ code: "CONFLICT", message: "No puedes eliminar al último administrador" });
      }

      const deleted = await deleteUser(input.userId);
      if (deleted) {
        await recordAuditEvent(ctx, {
          userId: ctx.user.id,
          action: "user.delete",
          entityType: "user",
          entityId: String(input.userId),
          changes: { email: targetUser.email, role: targetUser.role },
        });
      }
      return deleted;
    }),
});
