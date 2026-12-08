import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { getDb, getWifiAlerts } from "../db";
import { notifications } from "../../drizzle/schema";
import { eq, desc, and } from "drizzle-orm";

export const alertsRouter = router({
  // Obtener alertas del usuario
  getAlerts: protectedProcedure
    .input(
      z.object({
        limit: z.number().default(50),
        type: z.string().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      try {
        const db = await getDb();
        if (!db) return [];

        const result = await db
          .select()
          .from(notifications)
          .where(and(eq(notifications.userId, ctx.user!.id), eq(notifications.tenantId, ctx.user!.tenantId)))
          .orderBy(desc(notifications.createdAt))
          .limit(input.limit);

        return result;
      } catch (error) {
        console.error("[Alerts] Error getting alerts:", error);
        return [];
      }
    }),

  // Obtener alertas sin leer
  getUnreadAlerts: protectedProcedure.query(async ({ ctx }) => {
    try {
      const db = await getDb();
      if (!db) return [];

      const result = await db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, ctx.user!.id), eq(notifications.tenantId, ctx.user!.tenantId), eq(notifications.isRead, false)))
        .orderBy(desc(notifications.createdAt));

      return result;
    } catch (error) {
      console.error("[Alerts] Error getting unread alerts:", error);
      return [];
    }
  }),

  // Marcar alerta como leída (solo su dueño; auditoría 2026-12-07, §4.2)
  markAsRead: protectedProcedure
    .input(z.object({ alertId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      try {
        const db = await getDb();
        if (!db) return { success: false };

        const existing = await db
          .select({ id: notifications.id, userId: notifications.userId, tenantId: notifications.tenantId })
          .from(notifications)
          .where(eq(notifications.id, input.alertId))
          .limit(1);
        if (existing.length === 0) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Alerta no encontrada." });
        }
        if (existing[0].userId !== ctx.user!.id || existing[0].tenantId !== ctx.user!.tenantId) {
          throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para modificar esta alerta." });
        }

        await db
          .update(notifications)
          .set({ isRead: true })
          .where(and(eq(notifications.id, input.alertId), eq(notifications.userId, ctx.user!.id), eq(notifications.tenantId, ctx.user!.tenantId)));

        return { success: true };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error("[Alerts] Error marking alert as read:", error);
        return { success: false };
      }
    }),

  // Crear alerta (desde backend)
  createAlert: protectedProcedure
    .input(
      z.object({
        title: z.string(),
        message: z.string(),
        type: z.enum(["info", "success", "warning", "error"]),
        actionUrl: z.string().optional(),
        metadata: z.record(z.string(), z.any()).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const db = await getDb();
        if (!db) return { success: false };

        await db.insert(notifications).values({
          userId: ctx.user!.id,
          tenantId: ctx.user!.tenantId,
          title: input.title,
          message: input.message,
          type: input.type,
          actionUrl: input.actionUrl || null,
          isRead: false,
          metadata: JSON.stringify(input.metadata || {}),
        });

        return { success: true };
      } catch (error) {
        console.error("[Alerts] Error creating alert:", error);
        return { success: false };
      }
    }),

  // Alertas WiFi guardadas por Flask en `wifi_alerts` (bloque C,
  // 2026-12-08): a diferencia de `getAlerts` —que lee la tabla
  // `notifications`—, esta lee las filas persistidas por `persist_scan`
  // con su severidad real ("info" | "warning" | "critical") y su
  // timestamp. Solo las del usuario y su tenant. Las notificaciones que
  // genera cada alerta se crean en `wifi.getAlerts` / `wifi.getDashboard`
  // (ver server/_core/wifiAlertSync.ts).
  getWifiAlerts: protectedProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(200).default(50),
      })
    )
    .query(async ({ ctx, input }) => {
      try {
        return await getWifiAlerts(ctx.user!.id, ctx.user!.tenantId, input.limit);
      } catch (error) {
        console.error("[Alerts] Error getting WiFi alerts:", error);
        return [];
      }
    }),

  // Obtener estadísticas de alertas
  getAlertStats: protectedProcedure.query(async ({ ctx }) => {
    try {
      const db = await getDb();
      if (!db) return { total: 0, warning: 0, error: 0, success: 0, unread: 0 };

      const userNotifications = await db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, ctx.user!.id), eq(notifications.tenantId, ctx.user!.tenantId)));

      return {
        total: userNotifications.length,
        warning: userNotifications.filter((n) => n.type === "warning").length,
        error: userNotifications.filter((n) => n.type === "error").length,
        success: userNotifications.filter((n) => n.type === "success").length,
        unread: userNotifications.filter((n) => !n.isRead).length,
      };
    } catch (error) {
      console.error("[Alerts] Error getting alert stats:", error);
      return { total: 0, warning: 0, error: 0, success: 0, unread: 0 };
    }
  }),
});
