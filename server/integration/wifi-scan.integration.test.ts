/**
 * Integración real: escaneo ESP32 -> Flask -> MySQL -> Node.
 *
 * Flask REAL (`app.py`, puerto 5000) con PyMySQL contra la BD de test,
 * y Node REAL (tRPC `wifi.*`) leyendo de Flask. Sin mocks: el POST
 * `/api/scan` debe persistir `wifi_scans` + 13 `wifi_channels` +
 * `wifi_predictions` en MySQL, y el dashboard de Node debe devolver ese
 * mismo escaneo.
 *
 * Nota de ritmo: Flask limita a 1 escaneo cada 10 s por dispositivo, así
 * que cada test usa un `device_id` único.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  queryDb,
  registerUser,
  resetTestDb,
  startFlask,
  startTestServer,
  uniqueDeviceId,
  TEST_ESP32_API_KEY,
  TEST_FLASK_URL,
  type FlaskProcess,
  type TestServer,
} from "./testEnv";

let server: TestServer;
let flask: FlaskProcess;

beforeAll(async () => {
  server = await startTestServer();
  // El dueño de los escaneos es el admin (WIFI_OWNER_EMAIL): se crea
  // antes de levantar Flask, que lo resuelve en cada persistencia.
  await registerUser(server.url, {
    name: "Admin Test",
    email: process.env.ADMIN_EMAIL ?? "admin-test@enterprise.local",
  });
  flask = await startFlask();
}, 120_000);

afterAll(async () => {
  await flask?.stop();
  await server?.close();
});

beforeEach(async () => {
  await resetTestDb();
  // El reset borra al admin: se recrea para que Flask pueda resolver el
  // dueño del escaneo (WIFI_OWNER_EMAIL).
  await registerUser(server.url, {
    name: "Admin Test",
    email: process.env.ADMIN_EMAIL ?? "admin-test@enterprise.local",
  });
});

function scanPayload(deviceId: string, channels: number[] = [1, 6, 11]) {
  return {
    device_id: deviceId,
    rssi_connected: -52,
    networks: channels.map((channel, i) => ({
      ssid: `Red-${channel}`,
      bssid: `AA:BB:CC:DD:EE:${String(i + 1).padStart(2, "0")}`,
      rssi: -60 - i,
      channel,
    })),
  };
}

describe("escaneo ESP32 -> Flask -> MySQL -> Node", () => {
  it("POST /api/scan sin token devuelve 401 y no persiste nada", async () => {
    const response = await fetch(`${TEST_FLASK_URL}/api/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(scanPayload(uniqueDeviceId())),
    });
    expect(response.status).toBe(401);

    const rows = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM wifi_scans",
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it("POST /api/scan con token persiste el escaneo, los 13 canales y la predicción en MySQL", async () => {
    const deviceId = uniqueDeviceId();
    const response = await fetch(`${TEST_FLASK_URL}/api/scan`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-ESP32-Key": TEST_ESP32_API_KEY,
      },
      body: JSON.stringify(scanPayload(deviceId)),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { scan_id: number; received: number };
    expect(body.received).toBe(3);

    const scans = await queryDb<{
      id: number;
      totalRedes: number;
      canalOptimo: number;
      userId: number;
    }>("SELECT id, totalRedes, canalOptimo, userId FROM wifi_scans WHERE id = ?", [
      body.scan_id,
    ]);
    expect(scans).toHaveLength(1);
    expect(scans[0].totalRedes).toBe(3);
    expect([1, 6, 11]).toContain(scans[0].canalOptimo);
    // El escaneo pertenece al admin (dueño configurado por WIFI_OWNER_EMAIL).
    const admin = await queryDb<{ id: number }>(
      "SELECT id FROM users WHERE email = ?",
      [process.env.ADMIN_EMAIL ?? "admin-test@enterprise.local"],
    );
    expect(scans[0].userId).toBe(admin[0].id);

    const channels = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM wifi_channels WHERE scanId = ?",
      [body.scan_id],
    );
    expect(Number(channels[0].n)).toBe(13);

    const predictions = await queryDb<{ canalOptimoPredicho: number }>(
      "SELECT canalOptimoPredicho FROM wifi_predictions WHERE userId = ?",
      [admin[0].id],
    );
    expect(predictions).toHaveLength(1);
    expect(predictions[0].canalOptimoPredicho).toBe(scans[0].canalOptimo);
  });

  it("Node lee el escaneo de Flask: wifi.getDashboard/getHistory/getLastScan lo devuelven", async () => {
    const deviceId = uniqueDeviceId();
    const post = await fetch(`${TEST_FLASK_URL}/api/scan`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-ESP32-Key": TEST_ESP32_API_KEY,
      },
      body: JSON.stringify(scanPayload(deviceId)),
    });
    expect(post.status).toBe(201);
    const { scan_id } = (await post.json()) as { scan_id: number };

    const { api } = await registerUser(server.url, { name: "Lector WiFi" });

    const dashboard = await api.client.wifi.getDashboard.query();
    expect(dashboard.sin_datos).toBe(false);
    expect(dashboard.ultimo_escaneo?.id).toBe(scan_id);
    expect(dashboard.ultimo_escaneo?.total_redes).toBe(3);
    expect(dashboard.canales).toHaveLength(13);
    expect(dashboard.redes.map((r) => r.ssid).sort()).toEqual([
      "Red-1",
      "Red-11",
      "Red-6",
    ]);

    const lastScan = await api.client.wifi.getLastScan.query();
    expect(lastScan?.total_redes).toBe(3);

    const history = await api.client.wifi.getHistory.query({ timeRange: "24h" });
    expect(history.some((h) => h.id === scan_id)).toBe(true);
  });

  it("payload inválido (canal fuera de rango) devuelve 400 y no persiste", async () => {
    const response = await fetch(`${TEST_FLASK_URL}/api/scan`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-ESP32-Key": TEST_ESP32_API_KEY,
      },
      body: JSON.stringify({
        device_id: uniqueDeviceId(),
        networks: [{ ssid: "Mala", bssid: "AA:BB:CC:DD:EE:FF", rssi: -60, channel: 99 }],
      }),
    });
    expect(response.status).toBe(400);
    const rows = await queryDb<{ n: number }>(
      "SELECT COUNT(*) AS n FROM wifi_scans",
    );
    expect(Number(rows[0].n)).toBe(0);
  });

  it("el limitador de Flask rechaza un segundo escaneo del mismo dispositivo antes de 10 s (429)", async () => {
    const deviceId = uniqueDeviceId();
    const headers = {
      "content-type": "application/json",
      "X-ESP32-Key": TEST_ESP32_API_KEY,
    };
    const first = await fetch(`${TEST_FLASK_URL}/api/scan`, {
      method: "POST",
      headers,
      body: JSON.stringify(scanPayload(deviceId)),
    });
    expect(first.status).toBe(201);

    const second = await fetch(`${TEST_FLASK_URL}/api/scan`, {
      method: "POST",
      headers,
      body: JSON.stringify(scanPayload(deviceId)),
    });
    expect(second.status).toBe(429);
  });
});
