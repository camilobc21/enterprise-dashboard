import type { Request } from "express";
import type { TrpcContext } from "./context";
import { createAuditLog } from "../db";

/**
 * Escritura de auditoría solo desde el servidor (cierre P2-3, auditoría
 * final 2026-12-07): los routers registran aquí los eventos clave (login,
 * logout, cambio de rol, creación/eliminación de usuarios y borrados
 * sensibles) con userId, acción, recurso y timestamp (createdAt lo pone la
 * BD). El endpoint público `audit.logAction` se eliminó para que el cliente
 * no pueda escribir entradas arbitrarias.
 *
 * La escritura nunca rompe la operación principal: si la BD no está
 * disponible o el insert falla, se registra el error en consola y se sigue.
 */

export type AuditEventInput = {
  /** Usuario que realiza la acción; null cuando no hay sesión (p. ej. login fallido). */
  userId: number | null;
  action: string;
  entityType: string;
  entityId?: string;
  changes?: Record<string, unknown>;
  status?: "success" | "failure";
  errorMessage?: string;
};

function getClientIp(req: Request): string | undefined {
  const forwarded = req.headers["x-forwarded-for"];
  const firstForwarded = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(",")[0]?.trim();
  const ip = firstForwarded || req.ip || req.socket?.remoteAddress;
  return ip && ip !== "unknown" ? ip : undefined;
}

export async function recordAuditEvent(
  ctx: Pick<TrpcContext, "req">,
  event: AuditEventInput
): Promise<void> {
  try {
    await createAuditLog({
      userId: event.userId,
      action: event.action,
      entityType: event.entityType,
      entityId: event.entityId,
      changes: event.changes,
      ipAddress: getClientIp(ctx.req),
      userAgent: ctx.req.headers["user-agent"],
      status: event.status ?? "success",
      errorMessage: event.errorMessage,
    });
  } catch (error) {
    console.error("[Audit] No se pudo escribir el registro de auditoría:", error);
  }
}
