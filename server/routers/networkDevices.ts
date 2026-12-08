import * as db from "../db";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { collectLocalArpDevices } from "../network/arpDiscovery";
import { z } from "zod";

export const networkDevicesRouter = router({
  // Multi-tenant (migración 0009): el inventario ya NO es compartido entre
  // usuarios; cada tenant ve solo sus dispositivos.
  list: protectedProcedure.query(({ ctx }) => db.getNetworkDevices(ctx.user.tenantId)),

  summary: protectedProcedure.query(async ({ ctx }) => {
    const devices = await db.getNetworkDevices(ctx.user.tenantId);
    return {
      total: devices.length,
      online: devices.filter((device) => device.status === "online").length,
      untrusted: devices.filter((device) => !device.isTrusted).length,
    };
  }),

  refreshLocalArp: adminProcedure.mutation(async ({ ctx }) => {
    const devices = await collectLocalArpDevices();
    const detected = await db.upsertDetectedNetworkDevices(ctx.user.id, ctx.user.tenantId, devices);
    return { detected, scannedAt: new Date() };
  }),

  setTrusted: adminProcedure
    .input(z.object({ id: z.number().int().positive(), isTrusted: z.boolean() }))
    .mutation(({ ctx, input }) => db.updateNetworkDeviceTrust(input.id, ctx.user.tenantId, input.isTrusted)),
});
