import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getNetworkDevices: vi.fn(),
  updateNetworkDeviceTrust: vi.fn(),
  upsertDetectedNetworkDevices: vi.fn(),
}));

const arpMocks = vi.hoisted(() => ({
  collectLocalArpDevices: vi.fn(),
}));

vi.mock("../db", () => dbMocks);
vi.mock("../network/arpDiscovery", () => arpMocks);

import { networkDevicesRouter } from "./networkDevices";

function makeUser(overrides: Partial<NonNullable<TrpcContext["user"]>> = {}) {
  return {
    id: 1,
    openId: "local:test-user",
    name: "Test User",
    email: "user@example.com",
    passwordHash: "stored-hash",
    loginMethod: "email_password",
    role: "user" as const,
    tenantId: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    ...overrides,
  };
}

function createContext(user = makeUser()): TrpcContext {
  return {
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

beforeEach(() => vi.clearAllMocks());

describe("tenant-scoped network device inventory", () => {
  it("lists only the devices of the caller's tenant", async () => {
    const tenantDevices = [{ id: 7, ownerId: 1, tenantId: 1, macAddress: "AA:BB:CC:DD:EE:FF", status: "online", isTrusted: false }];
    dbMocks.getNetworkDevices.mockResolvedValue(tenantDevices);

    const caller = networkDevicesRouter.createCaller(createContext());

    await expect(caller.list()).resolves.toEqual(tenantDevices);
    expect(dbMocks.getNetworkDevices).toHaveBeenCalledWith(1);
  });

  it("asks for a different tenant's inventory for a user of another tenant", async () => {
    dbMocks.getNetworkDevices.mockResolvedValue([]);

    const caller = networkDevicesRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await expect(caller.list()).resolves.toEqual([]);
    expect(dbMocks.getNetworkDevices).toHaveBeenCalledWith(2);
    expect(dbMocks.getNetworkDevices).not.toHaveBeenCalledWith(1);
  });

  it("keeps the local network refresh restricted to administrators", async () => {
    const caller = networkDevicesRouter.createCaller(createContext());

    await expect(caller.refreshLocalArp()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(arpMocks.collectLocalArpDevices).not.toHaveBeenCalled();
  });

  it("allows an administrator to refresh observations of their own tenant", async () => {
    const devices = [{ ipAddress: "192.168.1.1", macAddress: "AA:BB:CC:DD:EE:FF" }];
    arpMocks.collectLocalArpDevices.mockResolvedValue(devices);
    dbMocks.upsertDetectedNetworkDevices.mockResolvedValue(1);

    const caller = networkDevicesRouter.createCaller(createContext(makeUser({ role: "admin", tenantId: 2 })));

    await expect(caller.refreshLocalArp()).resolves.toMatchObject({ detected: 1 });
    expect(dbMocks.upsertDetectedNetworkDevices).toHaveBeenCalledWith(1, 2, devices);
  });

  it("scopes trust changes to the caller's tenant", async () => {
    dbMocks.updateNetworkDeviceTrust.mockResolvedValue({ id: 7, tenantId: 1, isTrusted: true });
    const caller = networkDevicesRouter.createCaller(createContext(makeUser({ role: "admin" })));

    await caller.setTrusted({ id: 7, isTrusted: true });

    expect(dbMocks.updateNetworkDeviceTrust).toHaveBeenCalledWith(7, 1, true);
  });
});
