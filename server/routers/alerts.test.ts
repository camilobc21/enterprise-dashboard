import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "../_core/context";

// `alerts.getWifiAlerts` (bloque C, 2026-12-08): lee las alertas WiFi
// guardadas por Flask en `wifi_alerts` con su severidad real y su
// timestamp, solo las del usuario y su tenant.

const dbMocks = vi.hoisted(() => ({
  getWifiAlerts: vi.fn(),
}));
vi.mock("../db", () => dbMocks);

import { alertsRouter } from "./alerts";

function makeUser(overrides: Partial<NonNullable<TrpcContext["user"]>> = {}) {
  return {
    id: 7,
    openId: "local:test-user",
    name: "Test User",
    email: "user@example.com",
    role: "user" as const,
    tenantId: 1,
    privacyPolicyAcceptedAt: null,
    ...overrides,
  };
}

function caller(user = makeUser()) {
  return alertsRouter.createCaller({
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  } as TrpcContext);
}

describe("alerts.getWifiAlerts", () => {
  beforeEach(() => vi.clearAllMocks());

  it("devuelve las alertas guardadas con su severidad real y su timestamp", async () => {
    const rows = [
      {
        id: 1,
        userId: 7,
        tenantId: 1,
        scanId: 42,
        timestamp: new Date("2026-12-08T09:00:00.000Z"),
        tipo: "saturacion",
        descripcion: "Canal 6 presenta alta densidad con 6 redes detectadas.",
        severidad: "critical",
        resuelta: false,
        metadata: { cantidad_redes: 6 },
        createdAt: new Date("2026-12-08T09:00:00.000Z"),
      },
    ];
    dbMocks.getWifiAlerts.mockResolvedValue(rows);

    const result = await caller().getWifiAlerts({ limit: 50 });

    expect(result).toEqual(rows);
    expect(result[0].severidad).toBe("critical");
    expect(result[0].timestamp).toEqual(new Date("2026-12-08T09:00:00.000Z"));
  });

  it("pide solo las alertas del usuario y su tenant (no las de otro tenant)", async () => {
    dbMocks.getWifiAlerts.mockResolvedValue([]);

    await caller(makeUser({ id: 9, tenantId: 2 })).getWifiAlerts({ limit: 10 });

    expect(dbMocks.getWifiAlerts).toHaveBeenCalledWith(9, 2, 10);
    expect(dbMocks.getWifiAlerts).toHaveBeenCalledTimes(1);
  });

  it("si la base falla, devuelve lista vacía en lugar de romper", async () => {
    dbMocks.getWifiAlerts.mockRejectedValue(new Error("MySQL caído"));

    await expect(caller().getWifiAlerts({})).resolves.toEqual([]);
  });
});
