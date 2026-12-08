import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "../_core/context";

vi.mock("../_core/flaskClient", () => ({
  getDashboardData: vi.fn(), getLastScan: vi.fn(), getChannels: vi.fn(),
  getAlerts: vi.fn(), getPredictions: vi.fn(), getHistory: vi.fn(),
  getDetectedNetworks: vi.fn(),
  hasData: vi.fn(), healthCheck: vi.fn(),
}));
vi.mock("../_core/wifiAlertSync", () => ({
  syncWifiAlertNotifications: vi.fn(),
}));
import { healthCheck, hasData, getAlerts, getDashboardData } from "../_core/flaskClient";
import { syncWifiAlertNotifications } from "../_core/wifiAlertSync";
import { wifiRouter } from "./wifi";

const caller = () => wifiRouter.createCaller({
  user: { id: 7, tenantId: 1 },
  req: {},
} as unknown as TrpcContext);

describe("WiFi connection status", () => {
  beforeEach(() => vi.clearAllMocks());
  it("reports a failed Flask connection without claiming success", async () => {
    vi.mocked(healthCheck).mockResolvedValue({ ok: false, connected: false });
    await expect(caller().healthCheck()).resolves.toEqual({ ok: false, connected: false, hasData: false });
    expect(hasData).not.toHaveBeenCalled();
  });
  it("distinguishes a connected empty database from an offline service", async () => {
    vi.mocked(healthCheck).mockResolvedValue({ ok: true, connected: true });
    vi.mocked(hasData).mockResolvedValue(false);
    await expect(caller().healthCheck()).resolves.toEqual({ ok: true, connected: true, hasData: false });
  });
});

describe("WiFi alerts → notifications sync (bloque C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(syncWifiAlertNotifications).mockResolvedValue({ created: 0, skipped: 0 });
  });

  it("getAlerts sincroniza las alertas guardadas con las notificaciones del tenant", async () => {
    vi.mocked(getAlerts).mockResolvedValue([
      { canal: 6, tipo: "saturacion", severidad: "critical", descripcion: "Canal 6 presenta alta densidad con 6 redes detectadas.", metadata: { cantidad_redes: 6, fuente: "esp32" } },
    ]);
    const result = await caller().getAlerts({ limit: 50 });
    expect(result).toHaveLength(1);
    expect(syncWifiAlertNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 1 }),
    );
  });

  it("un fallo de la sincronización no rompe la lectura de alertas", async () => {
    vi.mocked(getAlerts).mockResolvedValue([]);
    vi.mocked(syncWifiAlertNotifications).mockRejectedValue(new Error("MySQL caído"));
    await expect(caller().getAlerts({})).resolves.toEqual([]);
  });

  it("getDashboard ya no devuelve anomalias_futuras y también sincroniza", async () => {
    vi.mocked(getDashboardData).mockResolvedValue({
      ok: true,
      sin_datos: false,
      ultimo_escaneo: null,
      redes: [],
      canales: [],
      alertas: [],
      prediccion: null,
      historico: [],
    });
    const result = await caller().getDashboard();
    expect(result).not.toHaveProperty("anomalias_futuras");
    expect(syncWifiAlertNotifications).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 1 }),
    );
  });
});
