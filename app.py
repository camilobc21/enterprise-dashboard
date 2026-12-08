#!/usr/bin/env python3
"""API Flask local para recibir escaneos ESP32 y persistirlos en MySQL/XAMPP."""

import json
import os
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from flask import Flask, jsonify, request
from flask_cors import CORS

try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).with_name(".env"))
except ImportError:
    pass

try:
    import pymysql
    from pymysql.cursors import DictCursor
except ImportError:
    pymysql = None
    DictCursor = None


app = Flask(__name__)

# Límite de cuerpo (auditoría 2026-12-07, hallazgo I1/A6): un escaneo con
# 50 redes ocupa pocos KB; 1 MB deja margen de sobra y frena envíos
# gigantes. Flask responde 413 automáticamente si se supera (ver el
# manejador de error más abajo).
app.config["MAX_CONTENT_LENGTH"] = 1 * 1024 * 1024

# Validación de entrada y rate limiting (auditoría 2026-12-07, I1/I2).
MAX_NETWORKS = 50
SCAN_MIN_INTERVAL_SECONDS = 10.0
_BSSID_RE = re.compile(r"^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$")
# Último escaneo aceptado por dispositivo (clave: device_id o IP).
# En memoria: se pierde al reiniciar Flask y no se comparte entre
# procesos. Suficiente para un ESP32 por red local; si se escala a
# varios procesos, mover a Redis.
_last_scan_at: dict[str, float] = {}

# CORS restringido (auditoría 2026-12-07, hallazgo C2): solo el origen del
# dashboard, configurable con DASHBOARD_ORIGINS (lista separada por comas).
_dashboard_origins = [
    origin.strip()
    for origin in os.getenv(
        "DASHBOARD_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
    ).split(",")
    if origin.strip()
]
CORS(app, origins=_dashboard_origins)

latest_scan: dict[str, Any] | None = None


def _require_api_key() -> tuple[dict[str, Any], int] | None:
    """Exige el token compartido (auditoría 2026-12-07, hallazgo C1).

    El cliente debe enviar el encabezado ``X-ESP32-Key`` con el valor de
    ``ESP32_API_KEY`` del ``.env``. Si el servidor no tiene clave
    configurada, rechaza todo: fallar cerrado, nunca abierto.
    Devuelve None si la clave es válida, o (cuerpo, código) si no lo es.
    """
    expected = os.getenv("ESP32_API_KEY", "").strip()
    provided = request.headers.get("X-ESP32-Key", "").strip()
    if not expected or provided != expected:
        return jsonify({"ok": False, "error": "No autorizado"}), 401
    return None


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_scan_payload(payload: dict[str, Any]) -> list[str]:
    """Valida un escaneo del ESP32 (auditoría 2026-12-07, hallazgo I1).

    Reglas: canal 1-13 (2.4 GHz), RSSI entre -100 y 0 dBm, BSSID con
    formato MAC válido, SSID de máximo 32 caracteres y como máximo
    ``MAX_NETWORKS`` redes por escaneo. Devuelve la lista de errores;
    vacía significa que el payload es válido.
    """
    errors: list[str] = []

    device_id = payload.get("device_id")
    if device_id is not None and (
        not isinstance(device_id, str) or not device_id.strip() or len(device_id) > 128
    ):
        errors.append("device_id debe ser un texto no vacío de máximo 128 caracteres.")

    rssi_connected = payload.get("rssi_connected")
    if rssi_connected is not None and (
        not _is_number(rssi_connected) or not -100 <= rssi_connected <= 0
    ):
        errors.append("rssi_connected debe estar entre -100 y 0.")

    networks = payload.get("networks", payload.get("redes", []))
    if not isinstance(networks, list):
        errors.append("networks debe ser una lista.")
        return errors

    if len(networks) > MAX_NETWORKS:
        errors.append(f"networks admite como máximo {MAX_NETWORKS} redes por escaneo.")

    for index, network in enumerate(networks):
        if not isinstance(network, dict):
            errors.append(f"networks[{index}] debe ser un objeto.")
            continue
        channel = network.get("channel", network.get("canal"))
        if channel is not None and (
            not isinstance(channel, int) or isinstance(channel, bool) or not 1 <= channel <= 13
        ):
            errors.append(f"networks[{index}].channel debe ser un entero entre 1 y 13.")
        rssi = network.get("rssi")
        if rssi is not None and (not _is_number(rssi) or not -100 <= rssi <= 0):
            errors.append(f"networks[{index}].rssi debe estar entre -100 y 0.")
        bssid = network.get("bssid")
        if bssid is not None and (not isinstance(bssid, str) or not _BSSID_RE.match(bssid)):
            errors.append(
                f"networks[{index}].bssid debe tener formato MAC válido (AA:BB:CC:DD:EE:FF)."
            )
        ssid = network.get("ssid")
        if ssid is not None and (not isinstance(ssid, str) or len(ssid) > 32):
            errors.append(f"networks[{index}].ssid debe ser un texto de máximo 32 caracteres.")

    return errors


def _scan_rate_limit_wait(device_key: str) -> float | None:
    """Rate limiting por dispositivo (auditoría 2026-12-07, hallazgo I2).

    Máximo 1 escaneo aceptado por dispositivo cada 10 s. Devuelve los
    segundos que faltan para poder escanear, o None si puede escanear.
    Solo los escaneos aceptados consumen cuota: los rechazados por
    validación o autenticación no cuentan.
    """
    now = time.monotonic()
    if len(_last_scan_at) > 1000:
        for key, seen_at in list(_last_scan_at.items()):
            if now - seen_at > SCAN_MIN_INTERVAL_SECONDS:
                del _last_scan_at[key]
    last = _last_scan_at.get(device_key)
    if last is not None and now - last < SCAN_MIN_INTERVAL_SECONDS:
        return SCAN_MIN_INTERVAL_SECONDS - (now - last)
    _last_scan_at[device_key] = now
    return None


@app.errorhandler(413)
def _request_entity_too_large(error):
    return jsonify({"ok": False, "error": "Cuerpo demasiado grande (máximo 1 MB)."}), 413


class PersistenceError(RuntimeError):
    """Error controlado al guardar o consultar datos WiFi."""


def _database_settings() -> dict[str, Any]:
    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        raise PersistenceError("Falta DATABASE_URL en el archivo .env.")

    parsed = urlparse(database_url)
    if parsed.scheme not in {"mysql", "mysql+pymysql"} or not parsed.hostname or not parsed.path.lstrip("/"):
        raise PersistenceError("DATABASE_URL debe usar el formato mysql://usuario:clave@127.0.0.1:3306/empresa.")

    return {
        "host": parsed.hostname,
        "port": parsed.port or 3306,
        "user": unquote(parsed.username or ""),
        "password": unquote(parsed.password or ""),
        "database": parsed.path.lstrip("/"),
        "charset": "utf8mb4",
        "cursorclass": DictCursor,
        "autocommit": False,
    }


def _connect_db():
    if pymysql is None:
        raise PersistenceError("Falta PyMySQL. Ejecuta: pip install -r requirements.txt")
    try:
        return pymysql.connect(**_database_settings())
    except Exception as error:
        raise PersistenceError(f"No se pudo conectar a MySQL/XAMPP: {error}") from error


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _resolve_owner_id(cursor) -> int:
    configured_email = os.getenv("WIFI_OWNER_EMAIL", "").strip()
    if configured_email:
        cursor.execute("SELECT id FROM users WHERE email = %s LIMIT 1", (configured_email,))
        user = cursor.fetchone()
        if user:
            return _to_int(user["id"])
        raise PersistenceError("WIFI_OWNER_EMAIL no corresponde a un usuario registrado.")

    cursor.execute("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")
    user = cursor.fetchone()
    if not user:
        raise PersistenceError("No hay una cuenta administradora en la tabla users.")
    return _to_int(user["id"])


def build_scan_snapshot(payload: dict[str, Any]) -> dict[str, Any]:
    networks = payload.get("networks", payload.get("redes", []))
    if not isinstance(networks, list):
        raise PersistenceError("El campo networks debe ser una lista.")

    total_networks = len(networks)
    saturation = min(100.0, total_networks * 7.5)
    channel_counts = {channel: 0 for channel in range(1, 14)}
    for network in networks:
        if isinstance(network, dict):
            channel = _to_int(network.get("channel", network.get("canal")), 0)
            if channel in channel_counts:
                channel_counts[channel] += 1

    recommended_channel = min((1, 6, 11), key=lambda channel: channel_counts[channel])
    timestamp = datetime.now()
    channels = []
    alerts = []
    for channel, count in channel_counts.items():
        channel_data = {
            "canal": channel,
            "cantidad_redes": count,
            "saturacion": round(min(100.0, count * 15.0), 2),
            "ocupacion_espectral": round(min(100.0, count * 20.0), 2),
            "interferencia_adyacente": round(count * 5.2, 2),
            "perdida_paquetes": round(count * 1.5, 2),
            "riesgo_anomalia": round(count * 12.0, 2),
            "anomalia": 1 if count > 4 else 0,
        }
        channels.append(channel_data)
        if count >= 4:
            alerts.append({
                "canal": channel,
                "tipo": "saturacion",
                "severidad": "critical" if count >= 6 else "warning",
                "descripcion": f"Canal {channel} presenta alta densidad con {count} redes detectadas.",
                "metadata": {"cantidad_redes": count, "fuente": "esp32"},
            })

    # Estimación, no medición (auditoría 2026-12-07, hallazgo C3): estos
    # valores se calculan a partir de la densidad de redes observada, no
    # son medidas del aire ni salida de un modelo de IA. La "confianza"
    # crece con la muestra observada y nunca se presenta como certeza.
    scan_summary = {
        "dispositivo": payload.get("device_id", "esp32-scanner"),
        "total_redes": total_networks,
        "canal_optimo": recommended_channel,
        "saturacion_general": round(saturation, 2),
        "ocupacion_espectral": round(min(100.0, saturation * 1.2), 2),
        "perdida_paquetes": round(max(0.0, _to_float(payload.get("rssi_connected"), -60) * -0.1), 2),
        "tendencia_ia": 1 if total_networks < 10 else 2,
        "timestamp": timestamp.isoformat(),
    }
    prediction = {
        "canal_predicho": recommended_channel,
        "confianza": round(min(0.95, 0.50 + total_networks * 0.02), 2),
        "score_espectral": round(max(10.0, 100.0 - saturation), 2),
        "tipo": "estimacion",
        "detalle": "Estimación del canal óptimo basada en la densidad de redes de la observación actual. No es una medición del espectro ni una predicción de un modelo de IA.",
    }
    return {
        "scan_summary": scan_summary,
        "networks": networks,
        "channels": channels,
        "alerts": alerts,
        "prediction": prediction,
        "observed_at": timestamp,
    }


def persist_scan(snapshot: dict[str, Any]) -> int:
    connection = _connect_db()
    try:
        with connection.cursor() as cursor:
            owner_id = _resolve_owner_id(cursor)
            summary = snapshot["scan_summary"]
            cursor.execute(
                """
                INSERT INTO wifi_scans
                  (userId, timestamp, saturacionGeneral, ocupacionEspectral, perdidaPaquetes, totalRedes, tendenciaIA, canalOptimo)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    owner_id,
                    snapshot["observed_at"],
                    summary["saturacion_general"],
                    summary["ocupacion_espectral"],
                    summary["perdida_paquetes"],
                    summary["total_redes"],
                    summary["tendencia_ia"],
                    summary["canal_optimo"],
                ),
            )
            scan_id = cursor.lastrowid

            for channel in snapshot["channels"]:
                cursor.execute(
                    """
                    INSERT INTO wifi_channels
                      (scanId, canal, saturacion, ocupacionEspectral, interferencia, perdidaPaquetes, riesgoAnomalia)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        scan_id,
                        channel["canal"],
                        channel["saturacion"],
                        channel["ocupacion_espectral"],
                        channel["interferencia_adyacente"],
                        channel["perdida_paquetes"],
                        channel["riesgo_anomalia"],
                    ),
                )

            for alert in snapshot["alerts"]:
                cursor.execute(
                    """
                    INSERT INTO wifi_alerts (userId, scanId, timestamp, tipo, descripcion, severidad, metadata)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        owner_id,
                        scan_id,
                        snapshot["observed_at"],
                        alert["tipo"],
                        alert["descripcion"],
                        alert["severidad"],
                        json.dumps(alert["metadata"]),
                    ),
                )

            prediction = snapshot["prediction"]
            cursor.execute(
                """
                INSERT INTO wifi_predictions
                  (userId, timestamp, saturacionPredicha, riesgoAnomalia, canalOptimoPredicho, analisisPrediccion, confianza)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    owner_id,
                    snapshot["observed_at"],
                    summary["saturacion_general"],
                    max((channel["riesgo_anomalia"] for channel in snapshot["channels"]), default=0),
                    prediction["canal_predicho"],
                    prediction["detalle"],
                    prediction["confianza"],
                ),
            )

        connection.commit()
        return _to_int(scan_id)
    except PersistenceError:
        connection.rollback()
        raise
    except Exception as error:
        connection.rollback()
        raise PersistenceError(f"No se pudo guardar el escaneo: {error}") from error
    finally:
        connection.close()


def _empty_dashboard():
    return {
        "ok": True,
        "sin_datos": True,
        "ultimo_escaneo": None,
        "canales": [],
        "redes": [],
        "alertas": [],
        "prediccion": None,
        "historico": [],
        "anomalias_futuras": [],
    }


def _build_dashboard(snapshot: dict[str, Any], scan_id: int, history: list[dict[str, Any]] | None = None):
    summary = {"id": scan_id, **snapshot["scan_summary"]}
    return {
        "ok": True,
        "sin_datos": False,
        "ultimo_escaneo": summary,
        "redes": snapshot["networks"],
        "canales": snapshot["channels"],
        "alertas": snapshot["alerts"],
        "prediccion": snapshot["prediction"],
        "historico": history or [summary],
        "anomalias_futuras": [],
    }


# Versionado (auditoría de ingeniería 2026-12-07, A5): las rutas /api/v1/*
# son alias de las rutas sin versión, que se mantienen por compatibilidad
# con el firmware y el cliente Node actuales. El próximo cambio
# incompatible debe crear /api/v2/* y dejar /api/v1/* funcionando.
@app.route("/api/health", methods=["GET"])
@app.route("/api/v1/health", methods=["GET"])
def health():
    try:
        connection = _connect_db()
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
        connection.close()
        database_state = "connected"
    except PersistenceError as error:
        database_state = "disconnected"
        return jsonify({"ok": False, "db": database_state, "status": str(error)}), 503

    return jsonify({"ok": True, "db": database_state, "status": "running", "timestamp": datetime.now().isoformat()})


@app.route("/api/scan", methods=["POST"])
@app.route("/api/esp_scan", methods=["POST"])
@app.route("/api/v1/scan", methods=["POST"])
def receive_scan():
    global latest_scan
    unauthorized = _require_api_key()
    if unauthorized is not None:
        return unauthorized
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "JSON inválido"}), 400

    validation_errors = validate_scan_payload(payload)
    if validation_errors:
        return jsonify({"ok": False, "error": "Payload inválido", "details": validation_errors}), 400

    device_key = payload.get("device_id") or request.remote_addr or "unknown"
    wait_seconds = _scan_rate_limit_wait(str(device_key))
    if wait_seconds is not None:
        response = jsonify(
            {
                "ok": False,
                "error": "Demasiados escaneos: máximo 1 cada 10 segundos por dispositivo.",
                "retry_after_seconds": round(wait_seconds, 1),
            }
        )
        response.headers["Retry-After"] = str(max(1, int(wait_seconds + 0.5)))
        return response, 429

    try:
        snapshot = build_scan_snapshot(payload)
        scan_id = persist_scan(snapshot)
        latest_scan = _build_dashboard(snapshot, scan_id)
    except PersistenceError as error:
        app.logger.error("No se guardó el escaneo: %s", error)
        return jsonify({"ok": False, "error": str(error)}), 503

    app.logger.info("Escaneo %s guardado desde %s: %s redes.", scan_id, payload.get("device_id"), len(snapshot["networks"]))
    return jsonify({"ok": True, "scan_id": scan_id, "received": len(snapshot["networks"]), "device_id": payload.get("device_id")}), 201


@app.route("/api/dashboard", methods=["GET"])
@app.route("/api/v1/dashboard", methods=["GET"])
def get_dashboard():
    unauthorized = _require_api_key()
    if unauthorized is not None:
        return unauthorized
    return jsonify(latest_scan or _empty_dashboard())


@app.route("/api/metrics", methods=["GET"])
@app.route("/api/v1/metrics", methods=["GET"])
def get_metrics():
    return jsonify({"metrics": {"active_scans": 1 if latest_scan else 0, "status": "healthy"}})


if __name__ == "__main__":
    print("==================================================")
    print(" FLASK LOCAL - ENTERPRISE DASHBOARD + MYSQL       ")
    print(" URL: http://0.0.0.0:5000                         ")
    print("==================================================")
    app.run(host="0.0.0.0", port=5000, debug=False)
