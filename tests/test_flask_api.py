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


if __name__ == "__main__":
    unittest.main()
