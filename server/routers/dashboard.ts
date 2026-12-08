import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router } from "../_core/trpc";
import { getUserDashboardMetrics, createDashboardMetric, updateDashboardMetric, getDashboardMetricById } from "../db";

export const dashboardRouter = router({
  getMetrics: protectedProcedure.query(({ ctx }) =>
    getUserDashboardMetrics(ctx.user.id, ctx.user.tenantId)
  ),

  createMetric: protectedProcedure
    .input(
      z.object({
        metricName: z.string(),
        metricType: z.enum(["kpi", "chart", "statistic"]),
        value: z.string().optional(),
        label: z.string().optional(),
        description: z.string().optional(),
        metadata: z.record(z.string(), z.any()).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      createDashboardMetric({
        userId: ctx.user.id,
        tenantId: ctx.user.tenantId,
        metricName: input.metricName,
        metricType: input.metricType,
        value: input.value,
        label: input.label,
        description: input.description,
        metadata: input.metadata,
      })
    ),

  updateMetric: protectedProcedure
    .input(
      z.object({
        id: z.number(),
        value: z.string().optional(),
        label: z.string().optional(),
        description: z.string().optional(),
        metadata: z.record(z.string(), z.any()).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Control de propiedad (auditoría 2026-12-07, §4.2): solo el dueño
      // de la métrica puede modificarla.
      const { id, ...updateData } = input;
      const metric = await getDashboardMetricById(id);
      if (!metric) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Métrica no encontrada." });
      }
      if (metric.userId !== ctx.user.id || metric.tenantId !== ctx.user.tenantId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para modificar esta métrica." });
      }
      return updateDashboardMetric(id, updateData);
    }),
});
