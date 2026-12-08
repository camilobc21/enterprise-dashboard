import os
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app import PersistenceError, app

# Clave compartida Node <-> Flask (auditoría 2026-12-07, hallazgo C1):
# Flask exige el encabezado X-ESP32-Key con el valor de ESP32_API_KEY en
# /api/scan y /api/dashboard, y responde 401 sin él.
TEST_API_KEY = "clave-de-prueba"


class FlaskScanApiTest(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()
        # Fijar la clave que Flask espera y restaurarla al terminar, para no
        # contaminar otros tests ni depender del .env del entorno.
        self._previous_api_key = os.environ.get("ESP32_API_KEY")
        os.environ["ESP32_API_KEY"] = TEST_API_KEY
        self.auth_headers = {"X-ESP32-Key": TEST_API_KEY}

    def tearDown(self):
        if self._previous_api_key is None:
            os.environ.pop("ESP32_API_KEY", None)
        else:
            os.environ["ESP32_API_KEY"] = self._previous_api_key

    def test_scan_is_accepted_after_the_database_persistence_succeeds(self):
        payload = {
            "device_id": "esp32-test",
            "rssi_connected": -52,
            "networks": [{"ssid": "Lab", "bssid": "AA:BB:CC:DD:EE:FF", "rssi": -60, "channel": 6}],
        }
        with patch("app.persist_scan", return_value=41):
            response = self.client.post("/api/scan", json=payload, headers=self.auth_headers)

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.get_json()["scan_id"], 41)
        self.assertEqual(response.get_json()["received"], 1)

    def test_scan_returns_an_actionable_error_when_mysql_persistence_fails(self):
        with patch("app.persist_scan", side_effect=PersistenceError("No se pudo conectar a MySQL/XAMPP")):
            response = self.client.post("/api/scan", json={"networks": []}, headers=self.auth_headers)

        self.assertEqual(response.status_code, 503)
        self.assertIn("MySQL/XAMPP", response.get_json()["error"])

    def test_scan_rechazado_sin_token(self):
        # Sin el encabezado X-ESP32-Key Flask responde 401 antes de tocar
        # la base de datos (no se llega a persist_scan).
        with patch("app.persist_scan", return_value=41) as persist_mock:
            response = self.client.post("/api/scan", json={"networks": []})

        self.assertEqual(response.status_code, 401)
        self.assertFalse(response.get_json()["ok"])
        persist_mock.assert_not_called()

    def test_health_connects_to_the_configured_mysql_database(self):
        with patch("app._connect_db", return_value=MagicMock()):
            response = self.client.get("/api/health")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["db"], "connected")

    def test_scan_segundo_escaneo_rapido_devuelve_429(self):
        # Rate limiting (auditoría 2026-12-07, I2): 1 escaneo cada 10 s
        # por dispositivo. El segundo escaneo inmediato es 429 con
        # Retry-After, y no llega a persist_scan.
        payload = {
            "device_id": "esp32-ratelimit-1",
            "rssi_connected": -52,
            "networks": [{"ssid": "Lab", "bssid": "AA:BB:CC:DD:EE:FF", "rssi": -60, "channel": 6}],
        }
        with patch("app.persist_scan", return_value=41) as persist_mock:
            first = self.client.post("/api/scan", json=payload, headers=self.auth_headers)
            second = self.client.post("/api/scan", json=payload, headers=self.auth_headers)

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 429)
        self.assertFalse(second.get_json()["ok"])
        self.assertIn("retry_after_seconds", second.get_json())
        self.assertGreater(second.get_json()["retry_after_seconds"], 0)
        self.assertLessEqual(second.get_json()["retry_after_seconds"], 10)
        self.assertIn("Retry-After", second.headers)
        self.assertEqual(persist_mock.call_count, 1)

    def test_scan_rechazos_no_consumen_cuota(self):
        # Solo los escaneos aceptados consumen cuota: un payload inválido
        # (400) no impide el escaneo válido siguiente del mismo dispositivo.
        device = "esp32-ratelimit-2"
        invalid = self.client.post(
            "/api/scan",
            json={"device_id": device, "networks": [{"ssid": "Lab", "rssi": 999, "channel": 6}]},
            headers=self.auth_headers,
        )
        self.assertEqual(invalid.status_code, 400)
        with patch("app.persist_scan", return_value=42):
            valid = self.client.post(
                "/api/scan",
                json={"device_id": device, "networks": []},
                headers=self.auth_headers,
            )
        self.assertEqual(valid.status_code, 201)

    def test_scan_limite_es_por_dispositivo(self):
        # El límite de un dispositivo no bloquea a otro.
        with patch("app.persist_scan", return_value=43):
            first = self.client.post(
                "/api/scan", json={"device_id": "esp32-ratelimit-3a", "networks": []},
                headers=self.auth_headers,
            )
            second = self.client.post(
                "/api/scan", json={"device_id": "esp32-ratelimit-3b", "networks": []},
                headers=self.auth_headers,
            )
        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)


@unittest.skipUnless(
    os.getenv("TEST_REDIS_URL"), "Sin TEST_REDIS_URL: solo se prueba el limitador en memoria."
)
class FlaskScanRateLimitRedisTest(unittest.TestCase):
    """Rate limiting de escaneos con Redis real (docs/rate-limiting.md).

    Se ejecuta con, p. ej.:
        TEST_REDIS_URL=redis://127.0.0.1:6380/0 python -m unittest discover tests
    """

    def test_dos_instancias_comparten_el_contador(self):
        from app import _ScanRateLimiter

        previous = os.environ.get("REDIS_URL")
        os.environ["REDIS_URL"] = os.environ["TEST_REDIS_URL"]
        try:
            device = f"esp32-redis-{os.getpid()}"
            instancia_a = _ScanRateLimiter()
            instancia_b = _ScanRateLimiter()
            try:
                self.assertIsNone(instancia_a.wait(device))
                # La segunda instancia ve el escaneo de la primera: 429.
                wait = instancia_b.wait(device)
                self.assertIsNotNone(wait)
                self.assertGreater(wait, 0)
                self.assertLessEqual(wait, 10)
            finally:
                instancia_a.reset(device)
                instancia_b.reset(device)
            self.assertIsNone(instancia_a.wait(device))
            instancia_a.reset(device)
        finally:
            if previous is None:
                os.environ.pop("REDIS_URL", None)
            else:
                os.environ["REDIS_URL"] = previous


class FakeCursor:
    """Cursor falso que registra cada INSERT y resuelve el dueño."""

    def __init__(self, owner_row):
        self.owner_row = owner_row
        self.statements = []
        self.lastrowid = 77

    def execute(self, sql, params=None):
        self.statements.append((sql, params))

    def fetchone(self):
        return self.owner_row

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeConnection:
    def __init__(self, cursor):
        self._cursor = cursor
        self.committed = False

    def cursor(self):
        return self._cursor

    def commit(self):
        self.committed = True

    def rollback(self):
        pass

    def close(self):
        pass


def _scan_snapshot_with_alerts():
    """Snapshot de ejemplo con 5 redes en el canal 6 (genera 1 alerta)."""
    from app import build_scan_snapshot

    return build_scan_snapshot(
        {
            "device_id": "esp32-test",
            "rssi_connected": -52,
            "networks": [
                {"ssid": f"Red{i}", "bssid": f"AA:BB:CC:DD:EE:0{i}", "rssi": -60, "channel": 6}
                for i in range(5)
            ],
        }
    )


class PersistScanTenantTest(unittest.TestCase):
    """Multi-tenant (migración 0008): persist_scan guarda el tenant del dueño.

    Sin MySQL real: se sustituye `_connect_db` por una conexión falsa y se
    comprueba que los INSERT de wifi_scans, wifi_alerts y wifi_predictions
    incluyen el `tenantId` del dueño, no un valor fijo ni nulo.
    """

    def _run_persist(self, owner_row, owner_email=None):
        from app import persist_scan

        cursor = FakeCursor(owner_row)
        connection = FakeConnection(cursor)
        previous = os.environ.pop("WIFI_OWNER_EMAIL", None)
        try:
            if owner_email is not None:
                os.environ["WIFI_OWNER_EMAIL"] = owner_email
            with patch("app._connect_db", return_value=connection):
                scan_id = persist_scan(_scan_snapshot_with_alerts())
        finally:
            os.environ.pop("WIFI_OWNER_EMAIL", None)
            if previous is not None:
                os.environ["WIFI_OWNER_EMAIL"] = previous
        return scan_id, cursor, connection

    def test_persist_scan_guarda_el_tenant_del_dueno_configurado(self):
        scan_id, cursor, connection = self._run_persist(
            {"id": 3, "tenantId": 2}, owner_email="dueno@empresa.local"
        )

        self.assertEqual(scan_id, 77)
        self.assertTrue(connection.committed)
        inserts = [
            (sql, params)
            for sql, params in cursor.statements
            if sql.strip().upper().startswith("INSERT INTO")
        ]
        tables = [sql.split("INTO")[1].split()[0].strip() for sql, _ in inserts]
        self.assertIn("wifi_scans", tables)
        self.assertIn("wifi_alerts", tables)
        self.assertIn("wifi_predictions", tables)
        for sql, params in inserts:
            if "wifi_channels" in sql:
                continue
            self.assertIn("tenantId", sql, f"falta tenantId en: {sql[:80]}")
            # tenantId es el segundo parámetro en los tres INSERT.
            self.assertEqual(params[1], 2, f"tenant incorrecto en: {sql[:80]}")

    def test_persist_scan_usa_el_tenant_del_primer_admin_sin_wifi_owner_email(self):
        scan_id, cursor, _ = self._run_persist({"id": 1, "tenantId": 1})

        self.assertEqual(scan_id, 77)
        scan_insert = next(
            params
            for sql, params in cursor.statements
            if "INSERT INTO wifi_scans" in sql
        )
        self.assertEqual(scan_insert[0], 1)  # ownerId
        self.assertEqual(scan_insert[1], 1)  # tenantId del admin

    def test_persist_scan_usa_el_tenant_por_defecto_si_el_dueno_no_tiene(self):
        scan_id, cursor, _ = self._run_persist(
            {"id": 3, "tenantId": None}, owner_email="dueno@empresa.local"
        )

        self.assertEqual(scan_id, 77)
        scan_insert = next(
            params
            for sql, params in cursor.statements
            if "INSERT INTO wifi_scans" in sql
        )
        self.assertEqual(scan_insert[1], 1)  # tenant por defecto


if __name__ == "__main__":
    unittest.main()

