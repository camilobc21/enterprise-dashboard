import os
import sys
import unittest
from datetime import datetime, timedelta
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


class HistoryFakeCursor:
    """Cursor falso para fetch_scan_history: devuelve filas de escaneos y canales.

    `fetchall` decide qué devolver según la última sentencia ejecutada, así
    el mismo cursor sirve para persist_scan (fetchone del dueño) y para las
    dos consultas del histórico, en cualquier orden y tantas veces como se
    llame a /api/dashboard.
    """

    def __init__(self, scans, channels, owner_row=None):
        self.scans = scans
        self.channels = channels
        self.owner_row = owner_row if owner_row is not None else {"id": 1, "tenantId": 1}
        self.statements = []
        self.lastrowid = 77

    def execute(self, sql, params=None):
        self.statements.append((sql, params))

    def fetchone(self):
        return self.owner_row

    def fetchall(self):
        sql = self.statements[-1][0] if self.statements else ""
        if "wifi_channels" in sql:
            return self.channels
        return self.scans

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _history_scan_rows():
    """Tres escaneos falsos (ids 10-12) con timestamps crecientes."""
    now = datetime.now()
    return [
        {
            "id": 10, "timestamp": now - timedelta(days=2),
            "saturacionGeneral": 15.0, "ocupacionEspectral": 18.0,
            "perdidaPaquetes": 5.2, "totalRedes": 2, "tendenciaIA": 1, "canalOptimo": 6,
        },
        {
            "id": 11, "timestamp": now - timedelta(hours=5),
            "saturacionGeneral": 30.0, "ocupacionEspectral": 36.0,
            "perdidaPaquetes": 6.0, "totalRedes": 4, "tendenciaIA": 1, "canalOptimo": 1,
        },
        {
            "id": 12, "timestamp": now - timedelta(minutes=30),
            "saturacionGeneral": 7.5, "ocupacionEspectral": 9.0,
            "perdidaPaquetes": 5.0, "totalRedes": 1, "tendenciaIA": 1, "canalOptimo": 11,
        },
    ]


def _history_channel_rows():
    return [
        {"scanId": 10, "canal": 6, "saturacion": 15.0, "ocupacionEspectral": 20.0,
         "interferencia": 5.2, "perdidaPaquetes": 1.5, "riesgoAnomalia": 12.0},
        {"scanId": 11, "canal": 1, "saturacion": 30.0, "ocupacionEspectral": 40.0,
         "interferencia": 10.4, "perdidaPaquetes": 3.0, "riesgoAnomalia": 24.0},
        {"scanId": 12, "canal": 11, "saturacion": 7.5, "ocupacionEspectral": 10.0,
         "interferencia": 2.6, "perdidaPaquetes": 0.8, "riesgoAnomalia": 6.0},
    ]


class DashboardHistoryTest(unittest.TestCase):
    """Histórico real (bloque A, 2026-12-08): /api/dashboard lee MySQL.

    Sin MySQL: el dashboard cae de forma honesta al punto único con
    "historico_completo": false. Con MySQL (simulada con un cursor falso):
    devuelve los escaneos ordenados por tiempo, con sus canales, y el
    parámetro de rango filtra por tiempo.
    """

    def setUp(self):
        self.client = app.test_client()
        self._previous_api_key = os.environ.get("ESP32_API_KEY")
        os.environ["ESP32_API_KEY"] = TEST_API_KEY
        self.auth_headers = {"X-ESP32-Key": TEST_API_KEY}

    def tearDown(self):
        if self._previous_api_key is None:
            os.environ.pop("ESP32_API_KEY", None)
        else:
            os.environ["ESP32_API_KEY"] = self._previous_api_key

    def _post_scan(self, device):
        response = self.client.post(
            "/api/scan",
            json={"device_id": device, "networks": []},
            headers=self.auth_headers,
        )
        self.assertEqual(response.status_code, 201)
        return response.get_json()

    def test_dashboard_sin_mysql_devuelve_un_punto_y_flag_false(self):
        # MySQL no disponible: persistir funciona (mock) pero leer el
        # histórico falla; el dashboard responde igual, con el punto único
        # y el flag que lo indica, sin inventar puntos.
        with patch("app.persist_scan", return_value=41), patch(
            "app.fetch_scan_history",
            side_effect=PersistenceError("No se pudo conectar a MySQL/XAMPP"),
        ):
            self._post_scan("esp32-hist-1")
            response = self.client.get("/api/dashboard", headers=self.auth_headers)

        self.assertEqual(response.status_code, 200)
        data = response.get_json()
        self.assertFalse(data["historico_completo"])
        self.assertEqual(len(data["historico"]), 1)
        self.assertEqual(data["historico"][0], data["ultimo_escaneo"])

    def test_dashboard_con_mysql_devuelve_varios_puntos_con_canales(self):
        cursor = HistoryFakeCursor(_history_scan_rows(), _history_channel_rows())
        with patch("app._connect_db", return_value=FakeConnection(cursor)):
            self._post_scan("esp32-hist-2")
            response = self.client.get("/api/dashboard", headers=self.auth_headers)

        self.assertEqual(response.status_code, 200)
        data = response.get_json()
        self.assertTrue(data["historico_completo"])
        history = data["historico"]
        self.assertEqual([point["id"] for point in history], [10, 11, 12])
        # Ordenados por tiempo ascendente.
        timestamps = [datetime.fromisoformat(point["timestamp"]) for point in history]
        self.assertEqual(timestamps, sorted(timestamps))
        # Cada punto trae sus métricas y sus canales (por-canal).
        self.assertEqual(history[0]["total_redes"], 2)
        self.assertEqual(history[0]["canal_optimo"], 6)
        self.assertEqual(history[0]["saturacion_general"], 15.0)
        self.assertEqual(len(history[0]["canales"]), 1)
        self.assertEqual(history[0]["canales"][0]["canal"], 6)
        self.assertEqual(history[1]["canales"][0]["canal"], 1)
        self.assertEqual(history[2]["canales"][0]["canal"], 11)
        # El último escaneo sigue siendo el recién recibido.
        self.assertEqual(data["ultimo_escaneo"]["id"], 77)

    def test_dashboard_filtro_por_rango_llega_a_mysql(self):
        cursor = HistoryFakeCursor(_history_scan_rows(), _history_channel_rows())
        with patch("app._connect_db", return_value=FakeConnection(cursor)):
            self._post_scan("esp32-hist-3")
            for query, expected_hours in (("rango=24h", 24), ("rango=7d", 24 * 7), ("horas=48", 48)):
                response = self.client.get(
                    f"/api/dashboard?{query}", headers=self.auth_headers
                )
                self.assertEqual(response.status_code, 200, query)
                data = response.get_json()
                self.assertTrue(data["historico_completo"], query)
                self.assertEqual(len(data["historico"]), 3, query)
                # La consulta a wifi_scans llevó el corte de tiempo pedido.
                scan_query = next(
                    params
                    for sql, params in reversed(cursor.statements)
                    if "FROM wifi_scans" in sql
                )
                since = scan_query[0]
                expected = datetime.now() - timedelta(hours=expected_hours)
                self.assertLess(abs((expected - since).total_seconds()), 120, query)

    def test_dashboard_limite_llega_a_mysql(self):
        cursor = HistoryFakeCursor(_history_scan_rows(), _history_channel_rows())
        with patch("app._connect_db", return_value=FakeConnection(cursor)):
            self._post_scan("esp32-hist-4")
            response = self.client.get("/api/dashboard?limite=2", headers=self.auth_headers)

        self.assertEqual(response.status_code, 200)
        scan_query = next(
            params
            for sql, params in reversed(cursor.statements)
            if "FROM wifi_scans" in sql
        )
        self.assertEqual(scan_query[-1], 2)

    def test_dashboard_rango_invalido_devuelve_400(self):
        with patch("app.persist_scan", return_value=41), patch(
            "app.fetch_scan_history", return_value=[]
        ):
            self._post_scan("esp32-hist-5")
            response = self.client.get("/api/dashboard?rango=1y", headers=self.auth_headers)

        self.assertEqual(response.status_code, 400)
        self.assertFalse(response.get_json()["ok"])
        self.assertIn("rango", response.get_json()["error"])

    def test_parse_history_range(self):
        from app import _parse_history_range

        since, limit = _parse_history_range({})
        self.assertIsNone(since)
        self.assertEqual(limit, 200)

        since, limit = _parse_history_range({"rango": "24h"})
        self.assertLess(abs((datetime.now() - timedelta(hours=24) - since).total_seconds()), 5)
        self.assertEqual(limit, 200)

        since, limit = _parse_history_range({"horas": "48", "limite": "50"})
        self.assertLess(abs((datetime.now() - timedelta(hours=48) - since).total_seconds()), 5)
        self.assertEqual(limit, 50)

        for bad in ({"rango": "1y"}, {"horas": "abc"}, {"horas": "0"}, {"limite": "0"}, {"limite": "99999"}):
            with self.assertRaises(ValueError, msg=str(bad)):
                _parse_history_range(bad)

    def test_build_dashboard_marca_el_flag_segun_el_historico(self):
        from app import _build_dashboard

        snapshot = _scan_snapshot_with_alerts()
        with_history = _build_dashboard(snapshot, 41, history=[{"id": 1}, {"id": 2}])
        self.assertTrue(with_history["historico_completo"])
        self.assertEqual(len(with_history["historico"]), 2)

        without_history = _build_dashboard(snapshot, 41)
        self.assertFalse(without_history["historico_completo"])
        self.assertEqual(without_history["historico"], [without_history["ultimo_escaneo"]])


@unittest.skipUnless(
    os.getenv("TEST_MYSQL_URL"), "Sin TEST_MYSQL_URL: el histórico real con MySQL no se prueba."
)
class DashboardHistoryMySQLTest(unittest.TestCase):
    """Histórico real contra MySQL de verdad.

    Se ejecuta con, p. ej.:
        TEST_MYSQL_URL=mysql://usuario:clave@127.0.0.1:3306/empresa python -m unittest discover tests
    Inserta 3 escaneos propios (uno de hace 10 días) y sus canales,
    comprueba fetch_scan_history y el filtro por rango, y borra sus filas.
    """

    def test_fetch_scan_history_lee_varios_puntos_y_filtra_por_rango(self):
        from app import _connect_db, fetch_scan_history

        previous = os.environ.get("DATABASE_URL")
        os.environ["DATABASE_URL"] = os.environ["TEST_MYSQL_URL"]
        try:
            connection = _connect_db()
            try:
                now = datetime.now()
                rows = [
                    (now - timedelta(days=10), 15.0, 2, 6),
                    (now - timedelta(hours=5), 30.0, 4, 1),
                    (now - timedelta(minutes=30), 7.5, 1, 11),
                ]
                scan_ids = []
                with connection.cursor() as cursor:
                    for timestamp, saturation, total, channel in rows:
                        cursor.execute(
                            """
                            INSERT INTO wifi_scans
                              (userId, tenantId, timestamp, saturacionGeneral, ocupacionEspectral,
                               perdidaPaquetes, totalRedes, tendenciaIA, canalOptimo)
                            VALUES (1, 1, %s, %s, %s, 0, %s, 1, %s)
                            """,
                            (timestamp, saturation, saturation, total, channel),
                        )
                        scan_ids.append(cursor.lastrowid)
                        cursor.execute(
                            """
                            INSERT INTO wifi_channels
                              (scanId, canal, saturacion, ocupacionEspectral, interferencia,
                               perdidaPaquetes, riesgoAnomalia)
                            VALUES (%s, %s, %s, %s, 0, 0, 0)
                            """,
                            (cursor.lastrowid, channel, saturation, saturation),
                        )
                connection.commit()

                history = fetch_scan_history()
                own = [point for point in history if point["id"] in scan_ids]
                self.assertEqual([point["id"] for point in own], scan_ids)
                self.assertEqual(own[0]["total_redes"], 2)
                self.assertEqual(own[0]["canal_optimo"], 6)
                self.assertEqual(len(own[0]["canales"]), 1)
                self.assertEqual(own[0]["canales"][0]["canal"], 6)

                recent = fetch_scan_history(since=now - timedelta(days=7))
                recent_own = [point for point in recent if point["id"] in scan_ids]
                self.assertEqual([point["id"] for point in recent_own], scan_ids[1:])

                latest = fetch_scan_history(limit=1)
                self.assertEqual(len(latest), 1)
            finally:
                with connection.cursor() as cursor:
                    cursor.execute(
                        "DELETE FROM wifi_channels WHERE scanId IN (%s, %s, %s)", tuple(scan_ids)
                    )
                    cursor.execute(
                        "DELETE FROM wifi_scans WHERE id IN (%s, %s, %s)", tuple(scan_ids)
                    )
                connection.commit()
                connection.close()
        finally:
            if previous is None:
                os.environ.pop("DATABASE_URL", None)
            else:
                os.environ["DATABASE_URL"] = previous


class MeasuredValuesTest(unittest.TestCase):
    """Mediciones reales del firmware (valores reales, 2026-12-08).

    build_scan_snapshot prefiere la medida real a la fórmula cuando el
    firmware la envía; sin medida, todo sigue como antes (estimación).
    """

    def setUp(self):
        from app import build_scan_snapshot, validate_scan_payload

        self.build_scan_snapshot = build_scan_snapshot
        self.validate_scan_payload = validate_scan_payload
        self.networks = [
            {"ssid": "A", "bssid": "AA:BB:CC:DD:EE:01", "rssi": -50, "channel": 6},
            {"ssid": "B", "bssid": "AA:BB:CC:DD:EE:02", "rssi": -60, "channel": 6},
            {"ssid": "C", "bssid": "AA:BB:CC:DD:EE:03", "rssi": -70, "channel": 1},
        ]

    def _payload(self, **extra):
        payload = {"device_id": "esp32-medido", "networks": list(self.networks)}
        payload.update(extra)
        return payload

    def test_perdida_medida_reemplaza_la_formula(self):
        snapshot = self.build_scan_snapshot(
            self._payload(perdida_paquetes_medida=0, latencia_ms=2.35)
        )
        summary = snapshot["scan_summary"]
        self.assertEqual(summary["perdida_paquetes"], 0)
        self.assertEqual(summary["perdida_paquetes_origen"], "medido")
        self.assertEqual(summary["mediciones"]["latencia_ms"], 2.35)

    def test_sin_medida_se_usa_la_formula_y_se_marca_estimacion(self):
        snapshot = self.build_scan_snapshot(self._payload())
        summary = snapshot["scan_summary"]
        self.assertEqual(summary["perdida_paquetes_origen"], "estimacion")
        self.assertIsNone(summary["mediciones"]["latencia_ms"])
        self.assertIsNone(summary["mediciones"]["perdida_paquetes_medida"])

    def test_null_significa_sin_medida_no_cero(self):
        snapshot = self.build_scan_snapshot(
            self._payload(latencia_ms=None, perdida_paquetes_medida=None)
        )
        summary = snapshot["scan_summary"]
        self.assertEqual(summary["perdida_paquetes_origen"], "estimacion")
        self.assertIsNone(summary["mediciones"]["latencia_ms"])

    def test_canal_medido_usa_ocupacion_real_y_los_demas_formula(self):
        snapshot = self.build_scan_snapshot(
            self._payload(canal_medido=6, ocupacion_canal_pct=18.42)
        )
        channels = {c["canal"]: c for c in snapshot["channels"]}
        self.assertTrue(channels[6]["medido"])
        self.assertEqual(channels[6]["ocupacion_espectral"], 18.42)
        self.assertEqual(channels[6]["saturacion"], 18.42)
        self.assertFalse(channels[1]["medido"])
        self.assertNotEqual(channels[1]["ocupacion_espectral"], 18.42)

    def test_validacion_rechaza_medidas_fuera_de_rango(self):
        errors = self.validate_scan_payload(
            self._payload(perdida_paquetes_medida=150)
        )
        self.assertTrue(any("perdida_paquetes_medida" in e for e in errors))
        errors = self.validate_scan_payload(self._payload(canal_medido=99))
        self.assertTrue(any("canal_medido" in e for e in errors))
        errors = self.validate_scan_payload(
            self._payload(paquetes_por_canal={"6": -1})
        )
        self.assertTrue(any("paquetes_por_canal" in e for e in errors))

    def test_validacion_acepta_medidas_validas_y_firmware_antiguo(self):
        self.assertEqual(
            self.validate_scan_payload(
                self._payload(
                    latencia_ms=2.35,
                    perdida_paquetes_medida=0,
                    canal_medido=6,
                    ocupacion_canal_pct=18.42,
                    paquetes_por_canal={"6": 842},
                    bytes_por_canal={"6": 612340},
                    throughput_subida_kbps=1240.5,
                )
            ),
            [],
        )
        self.assertEqual(self.validate_scan_payload(self._payload()), [])


if __name__ == "__main__":
    unittest.main()

