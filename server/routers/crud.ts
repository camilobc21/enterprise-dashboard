import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router } from "../_core/trpc";
import { recordAuditEvent } from "../_core/auditLog";
import { getUserCRUDRecords, getCRUDRecordById, createCRUDRecord, updateCRUDRecord, deleteCRUDRecord } from "../db";

// Control de propiedad (auditoría 2026-12-07, §4.2): un registro solo lo
// puede leer/modificar/borrar su dueño. Patrón del router de IA (ai.ts).
// Multi-tenant (migración 0009): además del dueño se exige el mismo tenant.
async function getOwnedRecord(id: number, userId: number, tenantId: number) {
  const record = await getCRUDRecordById(id);
  if (!record) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Registro no encontrado." });
  }
  if (record.userId !== userId || record.tenantId !== tenantId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para acceder a este registro." });
  }
  return record;
}

export const crudRouter = router({
  getRecords: protectedProcedure
    .input(z.object({ recordType: z.string().optional(), limit: z.number().default(50), offset: z.number().default(0) }))
    .query(({ ctx, input }) => getUserCRUDRecords(ctx.user.id, ctx.user.tenantId, input.recordType, input.limit, input.offset)),

  getRecord: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(({ ctx, input }) => getOwnedRecord(input.id, ctx.user.id, ctx.user.tenantId)),

  create: protectedProcedure
    .input(
      z.object({
        recordType: z.string(),
        title: z.string(),
        description: z.string().optional(),
        data: z.record(z.string(), z.any()),
        priority: z.enum(["low", "medium", "high"]).default("medium"),
        tags: z.array(z.string()).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      createCRUDRecord({
        userId: ctx.user.id,
        tenantId: ctx.user.tenantId,
        recordType: input.recordType,
        title: input.title,
        description: input.description,
        data: input.data,
        priority: input.priority,
        tags: input.tags,
        status: "active",
      })
    ),

  update: protectedProcedure
    .input(
      z.object({
        id: z.number(),
        title: z.string().optional(),
        description: z.string().optional(),
        data: z.record(z.string(), z.any()).optional(),
        priority: z.enum(["low", "medium", "high"]).optional(),
        tags: z.array(z.string()).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...updateData } = input;
      await getOwnedRecord(id, ctx.user.id, ctx.user.tenantId);
      return updateCRUDRecord(id, updateData);
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const record = await getOwnedRecord(input.id, ctx.user.id, ctx.user.tenantId);
      const deleted = await deleteCRUDRecord(input.id);
      if (deleted) {
        await recordAuditEvent(ctx, {
          userId: ctx.user.id,
          action: "crud.delete",
          entityType: "crud_record",
          entityId: String(input.id),
          changes: { recordType: record.recordType, title: record.title },
        });
      }
      return deleted;
    }),
});
