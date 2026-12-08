import type { TrpcContext } from "../_core/context";
import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {
    createLocalUser: vi.fn(),
    getUserByEmail: vi.fn(),
  },
  session: {
    createLocalSession: vi.fn(),
    revokeLocalSession: vi.fn(),
  },
}));

vi.mock("../db", () => mocks.db);
vi.mock("../auth/session", () => mocks.session);

import { authRouter } from "./auth";

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    openId: "local:test-user",
    name: "Test",
    email: "test@example.com",
    role: "user" as const,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    privacyPolicyAcceptedAt: new Date("2026-12-07T00:00:00.000Z"),
    ...overrides,
  };
}

function createCaller(ip: string) {
  const cookie = vi.fn();
  const ctx = {
    user: null,
    req: { protocol: "https", headers: {}, ip },
    res: { cookie, clearCookie: vi.fn() },
  } as unknown as TrpcContext;
  return { caller: authRouter.createCaller(ctx), cookie };
}

describe("auth.register — consentimiento Ley 1581 de 2012 (art. 9)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rechaza el registro sin el campo de aceptación y no crea el usuario", async () => {
    const { caller } = createCaller("10.0.0.11");
    // El tipo del router exige privacyAccepted: true, así que la entrada
    // sin el campo solo se puede construir con cast: el test comprueba
    // que en ejecución también se rechaza.
    const withoutConsent = {
      name: "Test",
      email: "test@example.com",
      password: "secreta123",
    } as any;

    await expect(caller.register(withoutConsent)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(mocks.db.getUserByEmail).not.toHaveBeenCalled();
    expect(mocks.db.createLocalUser).not.toHaveBeenCalled();
  });

  it("rechaza el registro con privacyAccepted en false", async () => {
    const { caller } = createCaller("10.0.0.12");
    const refused = {
      name: "Test",
      email: "test@example.com",
      password: "secreta123",
      privacyAccepted: false,
    } as any;

    await expect(caller.register(refused)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(mocks.db.createLocalUser).not.toHaveBeenCalled();
  });

  it("crea el usuario con fecha de consentimiento cuando acepta la política", async () => {
    mocks.db.getUserByEmail.mockResolvedValue(undefined);
    mocks.db.createLocalUser.mockResolvedValue(makeUser());
    mocks.session.createLocalSession.mockResolvedValue("test-token");
    const { caller, cookie } = createCaller("10.0.0.13");

    const result = await caller.register({
      name: "Test",
      email: "test@example.com",
      password: "secreta123",
      privacyAccepted: true,
    });

    expect(result).toMatchObject({ success: true });
    expect(mocks.db.createLocalUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "test@example.com",
        privacyPolicyAcceptedAt: expect.any(Date),
      })
    );
    expect(cookie).toHaveBeenCalled();
  });
});
