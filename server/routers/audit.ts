import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getAuditLogs, getUserAuditLogs } from "../db";

// La auditoría es solo de lectura desde el cliente (cierre P2-3, auditoría
// final 2026-12-07): el endpoint `logAction` se eliminó porque permitía que
// cualquier cliente autenticado escribiera entradas arbitrarias. Las entradas
// las escribe solo el servidor con `recordAuditEvent` (server/_core/auditLog.ts).

export const auditRouter = router({
  getLogs: adminProcedure
    .input(z.object({ limit: z.number().default(50), offset: z.number().default(0) }))
    .query(({ input }) => getAuditLogs(input.limit, input.offset)),

  getUserLogs: protectedProcedure
    .input(z.object({ userId: z.number(), limit: z.number().default(50), offset: z.number().default(0) }))
    .query(({ ctx, input }) => {
      // Control de propiedad (auditoría 2026-12-07, §4.2): cada usuario solo
      // puede ver sus propios logs; el admin puede ver los de cualquiera.
      if (input.userId !== ctx.user.id && ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "No tienes permiso para ver los registros de otro usuario." });
      }
      return getUserAuditLogs(input.userId, input.limit, input.offset);
    }),
});
