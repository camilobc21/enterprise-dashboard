import { COOKIE_NAME } from "../../shared/const";
import type { TrpcContext } from "../_core/context";
import { hashPassword } from "../auth/password";
import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {
    acceptPrivacyPolicy: vi.fn(),
    countRegisteredAdmins: vi.fn(),
    deleteUserAndData: vi.fn(),
    exportUserData: vi.fn(),
    getUserByEmail: vi.fn(),
  },
  session: {
    revokeLocalSession: vi.fn(),
  },
}));

vi.mock("../db", () => mocks.db);
vi.mock("../auth/session", () => mocks.session);

import { privacyRouter } from "./privacy";

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    openId: "local:test-user",
    name: "Titular Test",
    email: "titular@example.com",
    role: "user" as const,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    privacyPolicyAcceptedAt: new Date("2026-12-07T00:00:00.000Z"),
    ...overrides,
  };
}

function createCaller(user: TrpcContext["user"]) {
  const clearCookie = vi.fn();
  const ctx = {
    user,
    req: { protocol: "https", headers: {} },
    res: { clearCookie },
  } as unknown as TrpcContext;
  return { caller: privacyRouter.createCaller(ctx), clearCookie };
}

describe("privacy — derechos del titular (Ley 1581 de 2012)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exportMyData exporta solo los datos del usuario autenticado", async () => {
    const sampleExport = {
      exportedAt: "2026-12-07T00:00:00.000Z",
      exportedByUserId: 7,
      user: makeUser({ id: 7 }),
      dashboardMetrics: [],
    };
    mocks.db.exportUserData.mockResolvedValue(sampleExport);
    const { caller } = createCaller(makeUser({ id: 7 }) as TrpcContext["user"]);

    await expect(caller.exportMyData()).resolves.toEqual(sampleExport);
    expect(mocks.db.exportUserData).toHaveBeenCalledTimes(1);
    expect(mocks.db.exportUserData).toHaveBeenCalledWith(7);
  });

  it("exportMyData rechaza a usuarios no autenticados", async () => {
    const { caller } = createCaller(null);

    await expect(caller.exportMyData()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(mocks.db.exportUserData).not.toHaveBeenCalled();
  });

  it("acceptPolicy registra la fecha de consentimiento", async () => {
    const acceptedAt = new Date("2026-12-07T12:00:00.000Z");
    mocks.db.acceptPrivacyPolicy.mockResolvedValue(
      makeUser({ privacyPolicyAcceptedAt: acceptedAt })
    );
    const { caller } = createCaller(makeUser() as TrpcContext["user"]);

    await expect(caller.acceptPolicy()).resolves.toEqual({
      success: true,
      privacyPolicyAcceptedAt: acceptedAt,
    });
    expect(mocks.db.acceptPrivacyPolicy).toHaveBeenCalledWith(1);
  });

  it("acceptPolicy rechaza a usuarios no autenticados", async () => {
    const { caller } = createCaller(null);

    await expect(caller.acceptPolicy()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(mocks.db.acceptPrivacyPolicy).not.toHaveBeenCalled();
  });

  it("deleteMyAccount borra la cuenta con contraseña y ELIMINAR", async () => {
    mocks.db.getUserByEmail.mockResolvedValue({
      ...makeUser(),
      passwordHash: hashPassword("correcta123"),
    });
    mocks.db.deleteUserAndData.mockResolvedValue(true);
    mocks.session.revokeLocalSession.mockResolvedValue(true);
    const { caller, clearCookie } = createCaller(
      makeUser() as TrpcContext["user"]
    );

    await expect(
      caller.deleteMyAccount({ password: "correcta123", confirmation: "ELIMINAR" })
    ).resolves.toEqual({ success: true });
    expect(mocks.db.deleteUserAndData).toHaveBeenCalledWith(1);
    expect(mocks.session.revokeLocalSession).toHaveBeenCalled();
    expect(clearCookie).toHaveBeenCalledWith(
      COOKIE_NAME,
      expect.objectContaining({ maxAge: -1 })
    );
  });

  it("deleteMyAccount rechaza la contraseña incorrecta y no borra nada", async () => {
    mocks.db.getUserByEmail.mockResolvedValue({
      ...makeUser(),
      passwordHash: hashPassword("correcta123"),
    });
    const { caller } = createCaller(makeUser() as TrpcContext["user"]);

    await expect(
      caller.deleteMyAccount({ password: "incorrecta", confirmation: "ELIMINAR" })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(mocks.db.deleteUserAndData).not.toHaveBeenCalled();
  });

  it("deleteMyAccount rechaza una confirmación distinta de ELIMINAR", async () => {
    const { caller } = createCaller(makeUser() as TrpcContext["user"]);
    // El tipo del router solo acepta el literal "ELIMINAR": el cast es
    // deliberado, el test comprueba que en ejecución también se rechaza.
    const wrongConfirmation = {
      password: "correcta123",
      confirmation: "eliminar",
    } as any;

    await expect(
      caller.deleteMyAccount(wrongConfirmation)
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.db.getUserByEmail).not.toHaveBeenCalled();
    expect(mocks.db.deleteUserAndData).not.toHaveBeenCalled();
  });

  it("deleteMyAccount impide borrar al último administrador registrado", async () => {
    mocks.db.getUserByEmail.mockResolvedValue({
      ...makeUser({ role: "admin" }),
      passwordHash: hashPassword("correcta123"),
    });
    mocks.db.countRegisteredAdmins.mockResolvedValue(1);
    const { caller } = createCaller(
      makeUser({ role: "admin" }) as TrpcContext["user"]
    );

    await expect(
      caller.deleteMyAccount({ password: "correcta123", confirmation: "ELIMINAR" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.db.deleteUserAndData).not.toHaveBeenCalled();
  });

  it("deleteMyAccount permite borrar a un admin cuando queda otro", async () => {
    mocks.db.getUserByEmail.mockResolvedValue({
      ...makeUser({ role: "admin" }),
      passwordHash: hashPassword("correcta123"),
    });
    mocks.db.countRegisteredAdmins.mockResolvedValue(2);
    mocks.db.deleteUserAndData.mockResolvedValue(true);
    mocks.session.revokeLocalSession.mockResolvedValue(true);
    const { caller } = createCaller(
      makeUser({ role: "admin" }) as TrpcContext["user"]
    );

    await expect(
      caller.deleteMyAccount({ password: "correcta123", confirmation: "ELIMINAR" })
    ).resolves.toEqual({ success: true });
    expect(mocks.db.deleteUserAndData).toHaveBeenCalledWith(1);
  });

  it("deleteMyAccount no exige ser admin: un usuario normal puede borrar su cuenta", async () => {
    mocks.db.getUserByEmail.mockResolvedValue({
      ...makeUser(),
      passwordHash: hashPassword("correcta123"),
    });
    mocks.db.deleteUserAndData.mockResolvedValue(true);
    mocks.session.revokeLocalSession.mockResolvedValue(true);
    const { caller } = createCaller(makeUser() as TrpcContext["user"]);

    await expect(
      caller.deleteMyAccount({ password: "correcta123", confirmation: "ELIMINAR" })
    ).resolves.toEqual({ success: true });
    expect(mocks.db.countRegisteredAdmins).not.toHaveBeenCalled();
  });

  it("deleteMyAccount rechaza a usuarios no autenticados", async () => {
    const { caller } = createCaller(null);

    await expect(
      caller.deleteMyAccount({ password: "correcta123", confirmation: "ELIMINAR" })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(mocks.db.deleteUserAndData).not.toHaveBeenCalled();
  });
});
