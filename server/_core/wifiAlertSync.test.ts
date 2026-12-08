import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Server as SocketIOServer } from "socket.io";
import type { WiFiAlert } from "../../drizzle/schema";

// Sincronización alertas WiFi → notificaciones (bloque C, 2026-12-08), con
// la capa de datos y Socket.IO mockeadas: verifica que una alerta genera
// una notificación + emisión en vivo, y que la misma condición activa no
// se duplica en el siguiente escaneo.

const dbMocks = vi.hoisted(() => ({
  getWifiAlertsByTenant: vi.fn(),
  getUserNotifications: vi.fn(),
  createNotification: vi.fn(),
}));
vi.mock("../db", () => dbMocks);

const socketMocks = vi.hoisted(() => ({
  notifyUser: vi.fn(),
}));
vi.mock("./socket", () => socketMocks);

import {
  buildWifiAlertKey,
  parseCanalFromDescripcion,
  syncWifiAlertNotifications,
  WIFI_ALERT_NOTIFICATION_COOLDOWN_MS,
} from "./wifiAlertSync";

const NOW = new Date("2026-12-08T10:00:00.000Z");

function makeAlert(overrides: Partial<WiFiAlert> = {}): WiFiAlert {
  return {
    id: 1,
    userId: 7,
    tenantId: 1,
    scanId: 42,
    timestamp: new Date(NOW.getTime() - 60_000),
    tipo: "saturacion",
    descripcion: "Canal 6 presenta alta densidad con 6 redes detectadas.",
    severidad: "critical",
    resuelta: false,
    metadata: null,
    createdAt: new Date(NOW.getTime() - 60_000),
    ...overrides,
  };
}

function makeNotification(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    userId: 7,
    tenantId: 1,
    title: "Alerta crítica WiFi — canal 6",
    message: "Canal 6 presenta alta densidad con 6 redes detectadas.",
    type: "error",
    actionUrl: "/wifi-analysis",
    isRead: false,
    metadata: { wifiAlertKey: "wifi:saturacion:6:critical" },
    createdAt: new Date(NOW.getTime() - 60_000),
    readAt: null,
    ...overrides,
  };
}

const fakeIo = {} as unknown as SocketIOServer;

describe("parseCanalFromDescripcion / buildWifiAlertKey", () => {
  it("extrae el canal de la descripción de Flask", () => {
    expect(parseCanalFromDescripcion("Canal 6 presenta alta densidad con 6 redes detectadas.")).toBe(6);
    expect(parseCanalFromDescripcion("sin canal aquí")).toBeNull();
  });

  it("la clave de dedupe es tipo + canal + severidad", () => {
    expect(buildWifiAlertKey({ tipo: "saturacion", severidad: "critical", canal: 6 })).toBe(
      "wifi:saturacion:6:critical",
    );
  });
});

describe("syncWifiAlertNotifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.createNotification.mockResolvedValue({ insertId: 99 });
    dbMocks.getUserNotifications.mockResolvedValue([]);
  });

  it("una alerta crítica genera una notificación de tipo error y la emite por Socket.IO", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([makeAlert()]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result).toEqual({ created: 1, skipped: 0 });
    expect(dbMocks.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        tenantId: 1,
        title: "Alerta crítica WiFi — canal 6",
        message: "Canal 6 presenta alta densidad con 6 redes detectadas.",
        type: "error",
        actionUrl: "/wifi-analysis",
        isRead: false,
        metadata: expect.objectContaining({
          wifiAlertKey: "wifi:saturacion:6:critical",
          wifiAlertId: 1,
          scanId: 42,
          severidad: "critical",
        }),
      }),
    );
    expect(socketMocks.notifyUser).toHaveBeenCalledWith(
      fakeIo,
      7,
      expect.objectContaining({
        id: 99,
        userId: 7,
        title: "Alerta crítica WiFi — canal 6",
        type: "error",
        isRead: false,
      }),
    );
  });

  it("una alerta warning genera una notificación de tipo warning", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([
      makeAlert({ id: 2, severidad: "warning", descripcion: "Canal 1 presenta alta densidad con 4 redes detectadas." }),
    ]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result.created).toBe(1);
    expect(dbMocks.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: "warning", metadata: expect.objectContaining({ wifiAlertKey: "wifi:saturacion:1:warning" }) }),
    );
  });

  it("no duplica: la misma condición activa en el siguiente escaneo no crea otra notificación", async () => {
    const alert = makeAlert();
    const alertAgain = makeAlert({ id: 2, scanId: 43 });
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([alertAgain, alert]);
    // Primera pasada: sin notificaciones previas.
    dbMocks.getUserNotifications.mockResolvedValueOnce([]);
    // Segunda pasada: la notificación sin leer de la primera pasada.
    dbMocks.getUserNotifications.mockResolvedValueOnce([makeNotification()]);

    const first = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });
    expect(first.created).toBe(1);

    const second = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });
    expect(second).toEqual({ created: 0, skipped: 2 });
    expect(dbMocks.createNotification).toHaveBeenCalledTimes(1);
    expect(socketMocks.notifyUser).toHaveBeenCalledTimes(1);
  });

  it("dos condiciones distintas (otro canal) sí generan dos notificaciones", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([
      makeAlert({ id: 1 }),
      makeAlert({ id: 2, descripcion: "Canal 11 presenta alta densidad con 5 redes detectadas.", severidad: "warning" }),
    ]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result).toEqual({ created: 2, skipped: 0 });
  });

  it("si la condición reaparece después del enfriamiento y la anterior ya se leyó, notifica de nuevo", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([makeAlert()]);
    dbMocks.getUserNotifications.mockResolvedValue([
      makeNotification({
        isRead: true,
        createdAt: new Date(NOW.getTime() - WIFI_ALERT_NOTIFICATION_COOLDOWN_MS - 60_000),
      }),
    ]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result.created).toBe(1);
  });

  it("una alerta leída hace poco (dentro del enfriamiento) no se renotifica", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([makeAlert()]);
    dbMocks.getUserNotifications.mockResolvedValue([
      makeNotification({ isRead: true, createdAt: new Date(NOW.getTime() - 60_000) }),
    ]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result).toEqual({ created: 0, skipped: 1 });
    expect(dbMocks.createNotification).not.toHaveBeenCalled();
  });

  it("ignora alertas resueltas y alertas viejas (más de 24 h)", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([
      makeAlert({ id: 1, resuelta: true }),
      makeAlert({ id: 2, timestamp: new Date(NOW.getTime() - 25 * 60 * 60 * 1000) }),
    ]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result).toEqual({ created: 0, skipped: 2 });
    expect(dbMocks.createNotification).not.toHaveBeenCalled();
  });

  it("notifica al dueño de la fila, no solo a quien dispara la lectura", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([makeAlert({ userId: 9 })]);

    await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(dbMocks.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 9, tenantId: 1 }),
    );
    expect(socketMocks.notifyUser).toHaveBeenCalledWith(fakeIo, 9, expect.anything());
  });

  it("sin Socket.IO crea la fila igual y solo omite la emisión en vivo", async () => {
    dbMocks.getWifiAlertsByTenant.mockResolvedValue([makeAlert()]);

    const result = await syncWifiAlertNotifications({ tenantId: 1, now: NOW });

    expect(result.created).toBe(1);
    expect(socketMocks.notifyUser).not.toHaveBeenCalled();
  });

  it("un fallo al leer wifi_alerts no lanza y devuelve cero creadas", async () => {
    dbMocks.getWifiAlertsByTenant.mockRejectedValue(new Error("MySQL caído"));

    const result = await syncWifiAlertNotifications({ tenantId: 1, io: fakeIo, now: NOW });

    expect(result).toEqual({ created: 0, skipped: 0 });
    expect(dbMocks.createNotification).not.toHaveBeenCalled();
  });
});
