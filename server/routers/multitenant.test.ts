import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "../_core/context";

// Test de aislamiento multi-tenant (migración 0008), a nivel de router con
// la capa de datos mockeada: verifica que cada router pasa el `tenantId`
// del contexto a la capa de datos y que un usuario del tenant B no puede
// leer ni modificar datos del tenant A. El aislamiento a nivel de SQL
// (que las consultas no devuelvan filas de otro tenant) se verifica con
// `scripts/verify-multitenant-isolation.sql` contra un MySQL real, porque
// en este entorno no hay servidor MySQL.

const dbMocks = vi.hoisted(() => ({
  getUserCRUDRecords: vi.fn(),
  getCRUDRecordById: vi.fn(),
  createCRUDRecord: vi.fn(),
  updateCRUDRecord: vi.fn(),
  deleteCRUDRecord: vi.fn(),
  getUserDashboardMetrics: vi.fn(),
  createDashboardMetric: vi.fn(),
  getDashboardMetricById: vi.fn(),
  updateDashboardMetric: vi.fn(),
  getUserNotifications: vi.fn(),
  getUnreadNotifications: vi.fn(),
  createNotification: vi.fn(),
  getNotificationById: vi.fn(),
  markNotificationAsRead: vi.fn(),
  getUserDocuments: vi.fn(),
  getDocumentById: vi.fn(),
  createDocument: vi.fn(),
  deleteDocument: vi.fn(),
}));

vi.mock("../db", () => dbMocks);
vi.mock("../storage", () => ({ storagePut: vi.fn() }));

import { crudRouter } from "./crud";
import { dashboardRouter } from "./dashboard";
import { notificationsRouter } from "./notifications";
import { documentsRouter } from "./documents";

function makeUser(overrides: Partial<NonNullable<TrpcContext["user"]>> = {}) {
  return {
    id: 1,
    openId: "local:test-user",
    name: "Test User",
    email: "user@example.com",
    role: "user" as const,
    tenantId: 1,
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

describe("aislamiento multi-tenant: el tenant B no ve datos del tenant A", () => {
  it("filtra los registros CRUD por tenant del que llama", async () => {
    dbMocks.getUserCRUDRecords.mockResolvedValue([]);
    const callerB = crudRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await callerB.getRecords({ recordType: "tarea", limit: 50, offset: 0 });

    expect(dbMocks.getUserCRUDRecords).toHaveBeenCalledWith(9, 2, "tarea", 50, 0);
    expect(dbMocks.getUserCRUDRecords).not.toHaveBeenCalledWith(9, 1, "tarea", 50, 0);
  });

  it("rechaza leer un registro CRUD de otro tenant aunque se conozca su id", async () => {
    dbMocks.getCRUDRecordById.mockResolvedValue({ id: 5, userId: 1, tenantId: 1 });
    const callerB = crudRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await expect(callerB.getRecord({ id: 5 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rechaza borrar un registro CRUD de otro tenant", async () => {
    dbMocks.getCRUDRecordById.mockResolvedValue({ id: 5, userId: 1, tenantId: 1 });
    const callerB = crudRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await expect(callerB.delete({ id: 5 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.deleteCRUDRecord).not.toHaveBeenCalled();
  });

  it("crea los registros CRUD con el tenant del que llama", async () => {
    dbMocks.createCRUDRecord.mockResolvedValue(undefined);
    const callerB = crudRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await callerB.create({ recordType: "tarea", title: "X", data: {}, priority: "low" });

    expect(dbMocks.createCRUDRecord).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 9, tenantId: 2 }),
    );
  });

  it("filtra las métricas del dashboard por tenant", async () => {
    dbMocks.getUserDashboardMetrics.mockResolvedValue([]);
    const callerB = dashboardRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await callerB.getMetrics();

    expect(dbMocks.getUserDashboardMetrics).toHaveBeenCalledWith(9, 2);
  });

  it("rechaza modificar una métrica de otro tenant", async () => {
    dbMocks.getDashboardMetricById.mockResolvedValue({ id: 3, userId: 1, tenantId: 1 });
    const callerB = dashboardRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await expect(callerB.updateMetric({ id: 3, value: "1" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.updateDashboardMetric).not.toHaveBeenCalled();
  });

  it("filtra las notificaciones por tenant", async () => {
    dbMocks.getUserNotifications.mockResolvedValue([]);
    dbMocks.getUnreadNotifications.mockResolvedValue([]);
    const callerB = notificationsRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await callerB.getNotifications({ limit: 20, offset: 0 });
    await callerB.getUnread();

    expect(dbMocks.getUserNotifications).toHaveBeenCalledWith(9, 2, 20, 0);
    expect(dbMocks.getUnreadNotifications).toHaveBeenCalledWith(9, 2);
  });

  it("rechaza marcar como leída una notificación de otro tenant", async () => {
    dbMocks.getNotificationById.mockResolvedValue({ id: 4, userId: 1, tenantId: 1 });
    const callerB = notificationsRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await expect(callerB.markAsRead({ notificationId: 4 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.markNotificationAsRead).not.toHaveBeenCalled();
  });

  it("crea las notificaciones con el tenant del que llama", async () => {
    dbMocks.createNotification.mockResolvedValue(undefined);
    const callerB = notificationsRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await callerB.create({ title: "Aviso", message: "Hola", type: "info" });

    expect(dbMocks.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 9, tenantId: 2 }),
    );
  });

  it("filtra los documentos por tenant", async () => {
    dbMocks.getUserDocuments.mockResolvedValue([]);
    const callerB = documentsRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await callerB.getDocuments({ limit: 50, offset: 0 });

    expect(dbMocks.getUserDocuments).toHaveBeenCalledWith(9, 2, 50, 0);
  });

  it("rechaza leer un documento de otro tenant aunque se conozca su id", async () => {
    dbMocks.getDocumentById.mockResolvedValue({ id: 6, userId: 1, tenantId: 1 });
    const callerB = documentsRouter.createCaller(createContext(makeUser({ id: 9, tenantId: 2 })));

    await expect(callerB.getDocument({ id: 6 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.deleteDocument).not.toHaveBeenCalled();
  });
});
