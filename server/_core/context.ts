import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import type { PublicUser } from "../db";
import { getLocalSessionUserId } from "../auth/session";
import * as db from "../db";

export type TrpcContext = {
  req: CreateExpressContextOptions["req"];
  res: CreateExpressContextOptions["res"];
  // Usuario con proyección pública (sin passwordHash; auditoría 2026-12-07,
  // §4.1). getUserById ya no devuelve la fila completa.
  user: PublicUser | null;
};

export async function createContext(
  opts: CreateExpressContextOptions
): Promise<TrpcContext> {
  let user: PublicUser | null = null;

  const userId = await getLocalSessionUserId(opts.req);
  if (userId) {
    user = await db.getUserById(userId);
  }

  return {
    req: opts.req,
    res: opts.res,
    user,
  };
}
