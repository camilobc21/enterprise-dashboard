import type { TrpcContext } from "../_core/context";
import { describe, expect, it, vi, beforeEach } from "vitest";

// Cierre P2-3 (auditoría final 2026-12-07): el servidor escribe la auditoría
// y el cliente ya no puede hacerlo. Estos tests verifican que los eventos
// clave llegan a createAuditLog y que `audit.logAction` ya no existe.
const dbMocks = vi.hoisted(() => ({
  countRegisteredAdmins: vi.fn(),
  createAuditLog: vi.fn(),
  createCRUDRecord: vi.fn(),
  createDocument: vi.fn(),
  deleteCRUDRecord: vi.fn(),
  deleteDocument: vi.fn(),
  deleteUser: vi.fn(),
  getAllUsers: vi.fn(),
  getAuditLogs: vi.fn(),
  getCRUDRecordById: vi.fn(),
  getDocumentById: vi.fn(),
  getUserAuditLogs: vi.fn(),
  getUserById: vi.fn(),
  getUserCRUDRecords: vi.fn(),
  getUserDocuments: vi.fn(),
  updateUserRole: vi.fn(),
}));

vi.mock("../db", () => dbMocks);

import { recordAuditEvent } from "../_core/auditLog";
import { auditRouter } from "./audit";
import { usersRouter } from "./users";
import { crudRouter } from "./crud";
import { documentsRouter } from "./documents";

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    openId: "local:admin",
    name: "Admin Test",
    email: "admin@example.com",
    loginMethod: "email_password",
    role: "admin" as const,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
    ...overrides,
  };
}

function createContext(user = makeUser()): TrpcContext {
  return {
    user,
    req: {
      protocol: "https",
      headers: { "user-agent": "vitest", "x-forwarded-for": "203.0.113.9" },
      ip: "10.0.0.1",
    } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.createAuditLog.mockResolvedValue(undefined);
});

describe("recordAuditEvent (escritura interna del servidor)", () => {
  it("escribe userId, acción, recurso, IP y user-agent", async () => {
    await recordAuditEvent(createContext(), {
      userId: 1,
      action: "auth.login",
      entityType: "user",
      entityId: "1",
    });

    expect(dbMocks.createAuditLog).toHaveBeenCalledTimes(1);
    expect(dbMocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 1,
        action: "auth.login",
        entityType: "user",
        entityId: "1",
        ipAddress: "203.0.113.9",
        userAgent: "vitest",
        status: "success",
      })
    );
  });

  it("no rompe la operación principal si la escritura de auditoría falla", async () => {
    dbMocks.createAuditLog.mockRejectedValueOnce(new Error("BD caída"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      recordAuditEvent(createContext(), {
        userId: 1,
        action: "auth.login",
        entityType: "user",
      })
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});

describe("eventos auditados por los routers", () => {
  it("audita el cambio de rol con el rol anterior y el nuevo", async () => {
    const target = makeUser({ id: 2, role: "user" });
    dbMocks.getUserById.mockResolvedValue(target);
    dbMocks.updateUserRole.mockResolvedValue({ ...target, role: "admin" });
    const caller = usersRouter.createCaller(createContext());

    await caller.updateRole({ userId: 2, role: "admin" });

    expect(dbMocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 1,
        action: "user.role_change",
        entityType: "user",
        entityId: "2",
        changes: { previousRole: "user", newRole: "admin" },
      })
    );
  });

  it("audita la eliminación de un usuario", async () => {
    const target = makeUser({ id: 2, role: "user", email: "user@example.com" });
    dbMocks.getUserById.mockResolvedValue(target);
    dbMocks.deleteUser.mockResolvedValue(true);
    const caller = usersRouter.createCaller(createContext());

    await caller.deleteUser({ userId: 2 });

    expect(dbMocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 1,
        action: "user.delete",
        entityType: "user",
        entityId: "2",
        changes: { email: "user@example.com", role: "user" },
      })
    );
  });

  it("audita el borrado de un registro CRUD con su tipo y título", async () => {
    dbMocks.getCRUDRecordById.mockResolvedValue({
      id: 5,
      userId: 1,
      recordType: "note",
      title: "Nota para borrar",
    });
    dbMocks.deleteCRUDRecord.mockResolvedValue(true);
    const caller = crudRouter.createCaller(createContext());

    await caller.delete({ id: 5 });

    expect(dbMocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 1,
        action: "crud.delete",
        entityType: "crud_record",
        entityId: "5",
        changes: { recordType: "note", title: "Nota para borrar" },
      })
    );
  });

  it("audita el borrado de un documento con su nombre de archivo", async () => {
    dbMocks.getDocumentById.mockResolvedValue({
      id: 9,
      userId: 1,
      fileName: "informe.pdf",
      mimeType: "application/pdf",
    });
    dbMocks.deleteDocument.mockResolvedValue(true);
    const caller = documentsRouter.createCaller(createContext());

    await caller.delete({ id: 9 });

    expect(dbMocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 1,
        action: "document.delete",
        entityType: "document",
        entityId: "9",
        changes: { fileName: "informe.pdf", mimeType: "application/pdf" },
      })
    );
  });
});

describe("auditRouter sin escritura desde el cliente", () => {
  it("ya no expone logAction, pero mantiene las lecturas", () => {
    const procedures = (
      auditRouter as unknown as { _def: { procedures: Record<string, unknown> } }
    )._def.procedures;

    expect(procedures).not.toHaveProperty("logAction");
    expect(procedures).toHaveProperty("getLogs");
    expect(procedures).toHaveProperty("getUserLogs");
  });

  it("la lectura de logs de otro usuario sigue prohibida para no-admin", async () => {
    const caller = auditRouter.createCaller(
      createContext(makeUser({ id: 7, role: "user" }))
    );

    await expect(caller.getUserLogs({ userId: 1 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(dbMocks.getUserAuditLogs).not.toHaveBeenCalled();
  });
});
