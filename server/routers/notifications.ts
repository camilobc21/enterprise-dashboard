import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router } from "../_core/trpc";
import { getUserNotifications, getUnreadNotifications, createNotification, markNotificationAsRead, getNotificationById } from "../db";

export const notificationsRouter = router({
  getNotifications: protectedProcedure
    .input(z.object({ limit: z.number().default(20), offset: z.number().default(0) }))
    .query(({ ctx, input }) => getUserNotifications(ctx.user.id, ctx.user.tenantId, input.limit, input.offset)),

  getUnread: protectedProcedure.query(({ ctx }) => getUnreadNotifications(ctx.user.id, ctx.user.tenantId)),

  markAsRead: protectedProcedure
    .input(z.object({ notificationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      // Control de propiedad (auditoría 2026-12-07, §4.2): solo el dueño
      // de la notificación puede marcarla como leída.
      const notification = await getNotificationById(input.notificationId);
      if (!notification) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Notificación no encontrada." });
      }
      if (notification.userId !== ctx.user.id || notification.tenantId !== ctx.user.tenantId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para modificar esta notificación." });
      }
      return markNotificationAsRead(input.notificationId);
    }),

  create: protectedProcedure
    .input(
      z.object({
        title: z.string(),
        message: z.string(),
        type: z.enum(["info", "success", "warning", "error"]).default("info"),
        actionUrl: z.string().optional(),
        metadata: z.record(z.string(), z.any()).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      createNotification({
        userId: ctx.user.id,
        tenantId: ctx.user.tenantId,
        title: input.title,
        message: input.message,
        type: input.type,
        actionUrl: input.actionUrl,
        metadata: input.metadata,
      })
    ),
});
