#!/usr/bin/env python3
"""API Flask local para recibir escaneos ESP32 y persistirlos en MySQL/XAMPP."""

import json
import os
import re
import time
from datetime import datetime, timedelta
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

try:
    # Opcional: solo se usa si REDIS_URL está definida. Sin redis-py el
    # limitador de escaneos sigue funcionando en memoria (ver abajo).
    import redis as _redis_lib
except ImportError:
    _redis_lib = None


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


def _redact_redis_url(url: str) -> str:
    """Devuelve la URL de Redis sin la contraseña, para los logs."""
    try:
        parsed = urlparse(url)
        host = parsed.hostname or "?"
        port = f":{parsed.port}" if parsed.port else ""
        db = parsed.path or ""
        return f"{parsed.scheme}://{host}{port}{db}"
    except Exception:
        return "redis://<url-no-valida>"


class _ScanRateLimiter:
    """Rate limiting por dispositivo: máximo 1 escaneo aceptado cada 10 s.

    Backend Redis (auditoría final 2026-12-07, "Rate limiting en
    memoria"): si REDIS_URL está definida y redis-py está instalado, el
    contador vive en Redis (clave ``scan-limit:<dispositivo>`` con TTL de
    10 s, creada con SET NX) y se comparte entre procesos/instancias.
    Si no hay REDIS_URL, no hay redis-py o Redis no responde, se usa el
    diccionario en memoria de antes (un solo proceso) y se registra un
    warning; el límite sigue aplicándose, solo que por proceso. Solo los
    escaneos aceptados consumen cuota: los rechazados por validación o
    autenticación no cuentan.
    """

    def __init__(self) -> None:
        self._memory: dict[str, float] = {}
        self._client = None
        self._warned_redis_down = False
        url = os.getenv("REDIS_URL", "").strip()
        if not url:
            app.logger.warning(
                "REDIS_URL no está definida: rate limiting de escaneos en "
                "memoria (por proceso). Con varias instancias los contadores "
                "no se comparten. Define REDIS_URL (p. ej. "
                "redis://redis:6379/0 en Docker Compose) para compartirlos."
            )
        elif _redis_lib is None:
            app.logger.warning(
                "REDIS_URL está definida pero redis-py no está instalado: "
                "rate limiting de escaneos en memoria (por proceso). "
                "Instala redis con: pip install -r requirements.txt"
            )
        else:
            try:
                self._client = _redis_lib.Redis.from_url(
                    url, socket_connect_timeout=1.0, socket_timeout=1.0,
                    decode_responses=True,
                )
                self._client.ping()
                app.logger.info(
                    "Rate limiting de escaneos con Redis (%s): contador "
                    "compartido entre instancias.", _redact_redis_url(url)
                )
            except Exception as error:
                app.logger.warning(
                    "No se pudo conectar a Redis (%s): rate limiting de "
                    "escaneos en memoria (por proceso). Error: %s",
                    _redact_redis_url(url), error,
                )
                self._client = None

    def _memory_wait(self, device_key: str) -> float | None:
        now = time.monotonic()
        if len(self._memory) > 1000:
            for key, seen_at in list(self._memory.items()):
                if now - seen_at > SCAN_MIN_INTERVAL_SECONDS:
                    del self._memory[key]
        last = self._memory.get(device_key)
        if last is not None and now - last < SCAN_MIN_INTERVAL_SECONDS:
            return SCAN_MIN_INTERVAL_SECONDS - (now - last)
        self._memory[device_key] = now
        return None

    def wait(self, device_key: str) -> float | None:
        """Segundos que faltan para poder escanear, o None si puede."""
        if self._client is not None:
            redis_key = f"scan-limit:{device_key}"
            try:
                # SET NX EX: solo el primer proceso/instancia consigue la
                # clave; el resto ve que ya existe y recibe el TTL.
                if self._client.set(
                    redis_key, "1",
                    nx=True, ex=int(SCAN_MIN_INTERVAL_SECONDS),
                ):
                    return None
                ttl = self._client.ttl(redis_key)
                return float(ttl) if ttl and ttl > 0 else SCAN_MIN_INTERVAL_SECONDS
            except Exception as error:
                if not self._warned_redis_down:
                    self._warned_redis_down = True
                    app.logger.warning(
                        "Redis no responde: rate limiting de escaneos "
                        "degradado a memoria (por proceso). Error: %s", error
                    )
                return self._memory_wait(device_key)
        return self._memory_wait(device_key)

    def reset(self, device_key: str | None = None) -> None:
        """Limpia el contador (solo para tests)."""
        if device_key is None:
            self._memory.clear()
            return
        self._memory.pop(device_key, None)
        if self._client is not None:
            try:
                self._client.delete(f"scan-limit:{device_key}")
            except Exception:
                pass


_scan_limiter = _ScanRateLimiter()

# Tenant por defecto (migración 0008): id 1, slug "default". Es el tenant
# al que pertenecen los datos existentes tras el backfill y el que usa
# Flask cuando el usuario dueño no tiene tenant asignado.
DEFAULT_TENANT_ID = 1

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

    # Mediciones reales del firmware (valores reales, 2026-12-08, ver
    # docs/mediciones-reales.md). Son opcionales: un firmware antiguo no
    # las envía y el escaneo sigue siendo válido. Si vienen, deben estar
    # en rango; si no, el escaneo se rechaza como cualquier otro campo
    # inválido. Un valor null significa "sin medida en este ciclo".
    latencia = payload.get("latencia_ms")
    if latencia is not None and (
        not _is_number(latencia) or latencia < 0 or latencia > 60_000
    ):
        errors.append("latencia_ms debe ser un número >= 0 o null.")
    perdida_medida = payload.get("perdida_paquetes_medida")
    if perdida_medida is not None and (
        not _is_number(perdida_medida) or not 0 <= perdida_medida <= 100
    ):
        errors.append("perdida_paquetes_medida debe estar entre 0 y 100 o ser null.")
    ocupacion_medida = payload.get("ocupacion_canal_pct")
    if ocupacion_medida is not None and (
        not _is_number(ocupacion_medida) or not 0 <= ocupacion_medida <= 100
    ):
        errors.append("ocupacion_canal_pct debe estar entre 0 y 100 o ser null.")
    canal_medido = payload.get("canal_medido")
    if canal_medido is not None and (
        not isinstance(canal_medido, int)
        or isinstance(canal_medido, bool)
        or not 1 <= canal_medido <= 13
    ):
        errors.append("canal_medido debe ser un entero entre 1 y 13 o null.")
    for field in ("paquetes_por_canal", "bytes_por_canal"):
        mapa = payload.get(field)
        if mapa is not None:
            if not isinstance(mapa, dict):
                errors.append(f"{field} debe ser un objeto canal->valor.")
            else:
                for key, value in mapa.items():
                    if key not in {str(channel) for channel in range(1, 14)} or (
                        not isinstance(value, int)
                        or isinstance(value, bool)
                        or value < 0
                    ):
                        errors.append(
                            f"{field} debe tener claves '1'-'13' con enteros >= 0."
                        )
                        break
    throughput = payload.get("throughput_subida_kbps")
    if throughput is not None and (
        not _is_number(throughput) or throughput < 0
    ):
        errors.append("throughput_subida_kbps debe ser un número >= 0 o null.")
    for field in ("pings_enviados", "pings_respondidos"):
        value = payload.get(field)
        if value is not None and (
            not isinstance(value, int) or isinstance(value, bool) or value < 0
        ):
            errors.append(f"{field} debe ser un entero >= 0.")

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
    validación o autenticación no cuentan. El contador vive en Redis si
    REDIS_URL está definida (ver _ScanRateLimiter); si no, en memoria.
    """
    return _scan_limiter.wait(device_key)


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


def _measured_number(value: Any, minimum: float, maximum: float) -> float | None:
    """Un valor medido del firmware (valores reales, 2026-12-08).

    Devuelve el número si es válido y está en rango, o None si el campo
    falta, es null o no es un número válido. None significa "sin medida en
    este ciclo", NO cero: 0 es una medida válida (p. ej. pérdida 0%).
    """
    if value is None or isinstance(value, bool) or not _is_number(value):
        return None
    number = float(value)
    if not minimum <= number <= maximum:
        return None
    return number


def _resolve_owner(cursor) -> tuple[int, int]:
    """Resuelve el dueño de los escaneos y su tenant (multi-tenant, 2026-12-07).

    Devuelve (owner_id, tenant_id). El tenant es el del usuario dueño
    (columna `tenantId` de `users`, migración 0008). Si el usuario no tiene
    tenant (fila anterior a la migración sin backfill), se usa el tenant
    por defecto (id 1). Requiere la migración 0008 aplicada: sin la columna
    `tenantId` la consulta falla y el escaneo se rechaza con 503.
    """
    configured_email = os.getenv("WIFI_OWNER_EMAIL", "").strip()
    if configured_email:
        cursor.execute(
            "SELECT id, COALESCE(tenantId, 1) AS tenantId FROM users WHERE email = %s LIMIT 1",
            (configured_email,),
        )
        user = cursor.fetchone()
        if user:
            return _to_int(user["id"]), _to_int(user["tenantId"], DEFAULT_TENANT_ID)
        raise PersistenceError("WIFI_OWNER_EMAIL no corresponde a un usuario registrado.")

    cursor.execute(
        "SELECT id, COALESCE(tenantId, 1) AS tenantId FROM users WHERE role = 'admin' ORDER BY id LIMIT 1"
    )
    user = cursor.fetchone()
    if not user:
        raise PersistenceError("No hay una cuenta administradora en la tabla users.")
    return _to_int(user["id"]), _to_int(user["tenantId"], DEFAULT_TENANT_ID)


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

    # Mediciones reales del firmware (valores reales, 2026-12-08, ver
    # docs/mediciones-reales.md). Ausente o null = sin medida en este
    # ciclo, no cero. Un firmware antiguo no envía estos campos y todo
    # sigue funcionando con las fórmulas de antes, marcadas como
    # estimación. La ocupación medida solo cubre el canal actual: nunca
    # se extrapola a los demás canales.
    mediciones: dict[str, Any] = {
        "latencia_ms": _measured_number(payload.get("latencia_ms"), 0, 60_000),
        "perdida_paquetes_medida": _measured_number(
            payload.get("perdida_paquetes_medida"), 0, 100
        ),
        "ocupacion_canal_pct": _measured_number(
            payload.get("ocupacion_canal_pct"), 0, 100
        ),
        "canal_medido": payload.get("canal_medido")
        if isinstance(payload.get("canal_medido"), int)
        and not isinstance(payload.get("canal_medido"), bool)
        and 1 <= payload.get("canal_medido") <= 13
        else None,
        "paquetes_por_canal": payload.get("paquetes_por_canal")
        if isinstance(payload.get("paquetes_por_canal"), dict)
        else None,
        "bytes_por_canal": payload.get("bytes_por_canal")
        if isinstance(payload.get("bytes_por_canal"), dict)
        else None,
        "throughput_subida_kbps": _measured_number(
            payload.get("throughput_subida_kbps"), 0, 1_000_000
        ),
        "ventana_escucha_ms": payload.get("ventana_escucha_ms")
        if isinstance(payload.get("ventana_escucha_ms"), int)
        and not isinstance(payload.get("ventana_escucha_ms"), bool)
        else None,
        "ping_destino": payload.get("ping_destino")
        if isinstance(payload.get("ping_destino"), str)
        else None,
    }
    ocupacion_medida = mediciones["ocupacion_canal_pct"]
    canal_medido = mediciones["canal_medido"]
    perdida_medida = mediciones["perdida_paquetes_medida"]

    channels = []
    alerts = []
    for channel, count in channel_counts.items():
        # El canal medido usa la ocupación observada en el aire (medido);
        # los demás siguen con la fórmula por conteo de redes (estimación).
        # "medido" en cada canal dice cuál es cuál, para que la UI nunca
        # presente una estimación como medida.
        medido = (
            canal_medido is not None
            and channel == canal_medido
            and ocupacion_medida is not None
        )
        channel_data = {
            "canal": channel,
            "cantidad_redes": count,
            "saturacion": round(ocupacion_medida, 2)
            if medido
            else round(min(100.0, count * 15.0), 2),
            "ocupacion_espectral": round(ocupacion_medida, 2)
            if medido
            else round(min(100.0, count * 20.0), 2),
            "interferencia_adyacente": round(count * 5.2, 2),
            "perdida_paquetes": round(count * 1.5, 2),
            "riesgo_anomalia": round(count * 12.0, 2),
            "anomalia": 1 if count > 4 else 0,
            "medido": medido,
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
    # Excepción: la pérdida de paquetes usa la medida real del ping
    # cuando el firmware la envía (perdida_paquetes_origen = "medido").
    # La saturación general sigue siendo estimación: solo se mide un
    # canal por ciclo y no se puede extrapolar a todo el espectro.
    scan_summary = {
        "dispositivo": payload.get("device_id", "esp32-scanner"),
        "total_redes": total_networks,
        "canal_optimo": recommended_channel,
        "saturacion_general": round(saturation, 2),
        "ocupacion_espectral": round(min(100.0, saturation * 1.2), 2),
        "perdida_paquetes": round(perdida_medida, 2)
        if perdida_medida is not None
        else round(max(0.0, _to_float(payload.get("rssi_connected"), -60) * -0.1), 2),
        "perdida_paquetes_origen": "medido"
        if perdida_medida is not None
        else "estimacion",
        "tendencia_ia": 1 if total_networks < 10 else 2,
        "timestamp": timestamp.isoformat(),
        "mediciones": mediciones,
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
            # Multi-tenant (migración 0008): el escaneo, sus alertas y su
            # predicción quedan guardados con el tenant del dueño, para que
            # ningún otro tenant los vea. Antes todo quedaba sin tenant y
            # los datos WiFi se compartían entre usuarios.
            owner_id, tenant_id = _resolve_owner(cursor)
            summary = snapshot["scan_summary"]
            mediciones = summary.get("mediciones") or {}
            cursor.execute(
                """
                INSERT INTO wifi_scans
                  (userId, tenantId, timestamp, saturacionGeneral, ocupacionEspectral, perdidaPaquetes, totalRedes, tendenciaIA, canalOptimo,
                   latenciaMs, perdidaPaquetesMedida, ocupacionCanalPct, canalMedido, throughputSubidaKbps)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    owner_id,
                    tenant_id,
                    snapshot["observed_at"],
                    summary["saturacion_general"],
                    summary["ocupacion_espectral"],
                    summary["perdida_paquetes"],
                    summary["total_redes"],
                    summary["tendencia_ia"],
                    summary["canal_optimo"],
                    mediciones.get("latencia_ms"),
                    mediciones.get("perdida_paquetes_medida"),
                    mediciones.get("ocupacion_canal_pct"),
                    mediciones.get("canal_medido"),
                    mediciones.get("throughput_subida_kbps"),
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
                    INSERT INTO wifi_alerts (userId, tenantId, scanId, timestamp, tipo, descripcion, severidad, metadata)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        owner_id,
                        tenant_id,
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
                  (userId, tenantId, timestamp, saturacionPredicha, riesgoAnomalia, canalOptimoPredicho, analisisPrediccion, confianza)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    owner_id,
                    tenant_id,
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


# `anomalias_futuras` se eliminó del payload (bloque C, 2026-12-08):
# siempre era `[]` y no hay forma real de predecir anomalías futuras con
# los datos del escaneo (la "predicción" que sí existe es solo una
# estimación del canal óptimo a partir de la densidad observada).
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
        # Sin datos no hay histórico completo que ofrecer (ver _build_dashboard).
        "historico_completo": False,
    }


# Histórico real (bloque A, 2026-12-08): /api/dashboard devolvía solo el
# último escaneo en memoria (`historico: [summary]`), así que tendencias,
# selector 24h/7d/30d y CSV histórico estaban rotos aunque MySQL ya guarda
# cada escaneo en wifi_scans/wifi_channels. Estas funciones leen ese
# histórico de MySQL; si la base no responde, el dashboard cae de forma
# honesta a [summary] con "historico_completo": false (ver _build_dashboard
# y get_dashboard), sin inventar puntos.
HISTORY_DEFAULT_LIMIT = 200
HISTORY_MAX_LIMIT = 1000
HISTORY_RANGE_HOURS = {"24h": 24, "7d": 24 * 7, "30d": 24 * 30}


def _parse_history_range(args) -> tuple[datetime | None, int]:
    """Parámetros de rango de /api/dashboard (?rango=24h|7d|30d o ?horas=N).

    Devuelve (since, limit): `since` es la fecha/hora mínima (None = sin
    filtro de tiempo, se devuelven los últimos `limit` escaneos) y `limit`
    el máximo de escaneos (200 por defecto, tope 1000, con ?limite=N).
    `?horas` tiene prioridad sobre `?rango` si vienen los dos. Lanza
    ValueError si algún parámetro es inválido.
    """
    limit = HISTORY_DEFAULT_LIMIT
    raw_limit = args.get("limite")
    if raw_limit is not None:
        try:
            limit = int(raw_limit)
        except (TypeError, ValueError):
            raise ValueError("El parámetro 'limite' debe ser un entero.")
        if not 1 <= limit <= HISTORY_MAX_LIMIT:
            raise ValueError(
                f"El parámetro 'limite' debe estar entre 1 y {HISTORY_MAX_LIMIT}."
            )

    raw_hours = args.get("horas")
    if raw_hours is not None:
        try:
            hours = int(raw_hours)
        except (TypeError, ValueError):
            raise ValueError("El parámetro 'horas' debe ser un entero.")
        if not 1 <= hours <= 24 * 90:
            raise ValueError("El parámetro 'horas' debe estar entre 1 y 2160.")
        return datetime.now() - timedelta(hours=hours), limit

    raw_range = args.get("rango")
    if raw_range is not None:
        if raw_range not in HISTORY_RANGE_HOURS:
            raise ValueError("El parámetro 'rango' debe ser 24h, 7d o 30d.")
        return (
            datetime.now() - timedelta(hours=HISTORY_RANGE_HOURS[raw_range]),
            limit,
        )

    return None, limit


def fetch_scan_history(
    since: datetime | None = None, limit: int = HISTORY_DEFAULT_LIMIT
) -> list[dict[str, Any]]:
    """Lee el histórico real de escaneos desde MySQL.

    Devuelve los últimos `limit` escaneos (los más recientes), ordenados
    por tiempo ascendente, cada uno con timestamp, total_redes,
    saturacion_general, canal_optimo y sus canales (`canales`, desde
    wifi_channels). Si `since` no es None, solo incluye escaneos con
    timestamp >= since. Lanza PersistenceError si MySQL no está
    disponible o falla la consulta; nunca inventa puntos.
    """
    connection = _connect_db()
    try:
        with connection.cursor() as cursor:
            params: list[Any] = []
            where = ""
            if since is not None:
                where = "WHERE timestamp >= %s"
                params.append(since)
            params.append(limit)
            cursor.execute(
                f"""
                SELECT id, timestamp, saturacionGeneral, ocupacionEspectral,
                       perdidaPaquetes, totalRedes, tendenciaIA, canalOptimo,
                       latenciaMs, perdidaPaquetesMedida, ocupacionCanalPct,
                       canalMedido, throughputSubidaKbps
                FROM (
                    SELECT id, timestamp, saturacionGeneral, ocupacionEspectral,
                           perdidaPaquetes, totalRedes, tendenciaIA, canalOptimo,
                           latenciaMs, perdidaPaquetesMedida, ocupacionCanalPct,
                           canalMedido, throughputSubidaKbps
                    FROM wifi_scans
                    {where}
                    ORDER BY timestamp DESC, id DESC
                    LIMIT %s
                ) AS recientes
                ORDER BY timestamp ASC, id ASC
                """,
                tuple(params),
            )
            scans = cursor.fetchall() or []
            if not scans:
                return []
            scan_ids = [_to_int(row.get("id")) for row in scans]
            placeholders = ", ".join(["%s"] * len(scan_ids))
            cursor.execute(
                f"""
                SELECT scanId, canal, saturacion, ocupacionEspectral,
                       interferencia, perdidaPaquetes, riesgoAnomalia
                FROM wifi_channels
                WHERE scanId IN ({placeholders})
                ORDER BY scanId ASC, canal ASC
                """,
                tuple(scan_ids),
            )
            channels = cursor.fetchall() or []
    except PersistenceError:
        raise
    except Exception as error:
        raise PersistenceError(
            f"No se pudo leer el histórico: {error}"
        ) from error
    finally:
        connection.close()

    channels_by_scan: dict[int, list[dict[str, Any]]] = {}
    for channel in channels:
        channels_by_scan.setdefault(_to_int(channel.get("scanId")), []).append(
            {
                "canal": _to_int(channel.get("canal")),
                "saturacion": _to_float(channel.get("saturacion")),
                "ocupacion_espectral": _to_float(channel.get("ocupacionEspectral")),
                "interferencia_adyacente": _to_float(channel.get("interferencia")),
                "perdida_paquetes": _to_float(channel.get("perdidaPaquetes")),
                "riesgo_anomalia": _to_float(channel.get("riesgoAnomalia")),
            }
        )

    history: list[dict[str, Any]] = []
    for row in scans:
        timestamp = row.get("timestamp")
        # Las mediciones son NULL cuando el firmware no las envió en ese
        # ciclo: se devuelven como null (sin medida), nunca como 0.
        perdida_medida = row.get("perdidaPaquetesMedida")
        history.append(
            {
                "id": _to_int(row.get("id")),
                "timestamp": timestamp.isoformat()
                if isinstance(timestamp, datetime)
                else str(timestamp),
                "total_redes": _to_int(row.get("totalRedes")),
                "saturacion_general": _to_float(row.get("saturacionGeneral")),
                "ocupacion_espectral": _to_float(row.get("ocupacionEspectral")),
                "perdida_paquetes": _to_float(row.get("perdidaPaquetes")),
                "perdida_paquetes_origen": "medido"
                if perdida_medida is not None
                else "estimacion",
                "tendencia_ia": _to_int(row.get("tendenciaIA")),
                "canal_optimo": _to_int(row.get("canalOptimo")),
                "mediciones": {
                    "latencia_ms": _to_float(row.get("latenciaMs"))
                    if row.get("latenciaMs") is not None
                    else None,
                    "perdida_paquetes_medida": _to_float(perdida_medida)
                    if perdida_medida is not None
                    else None,
                    "ocupacion_canal_pct": _to_float(row.get("ocupacionCanalPct"))
                    if row.get("ocupacionCanalPct") is not None
                    else None,
                    "canal_medido": _to_int(row.get("canalMedido"))
                    if row.get("canalMedido") is not None
                    else None,
                    "throughput_subida_kbps": _to_float(row.get("throughputSubidaKbps"))
                    if row.get("throughputSubidaKbps") is not None
                    else None,
                },
                "canales": channels_by_scan.get(_to_int(row.get("id")), []),
            }
        )
    return history


def _build_dashboard(snapshot: dict[str, Any], scan_id: int, history: list[dict[str, Any]] | None = None):
    summary = {"id": scan_id, **snapshot["scan_summary"]}
    # Sin histórico real (MySQL no disponible al recibir el escaneo), el
    # dashboard cae de forma honesta al punto único y lo indica con
    # "historico_completo": false, sin inventar puntos.
    complete = bool(history)
    return {
        "ok": True,
        "sin_datos": False,
        "ultimo_escaneo": summary,
        "redes": snapshot["networks"],
        "canales": snapshot["channels"],
        "alertas": snapshot["alerts"],
        "prediccion": snapshot["prediction"],
        "historico": history if complete else [summary],
        "historico_completo": complete,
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
    except PersistenceError as error:
        app.logger.error("No se guardó el escaneo: %s", error)
        return jsonify({"ok": False, "error": str(error)}), 503

    # El escaneo ya está guardado: el histórico se lee aparte y, si MySQL
    # falla justo ahora, el dashboard queda con el punto único y el flag
    # "historico_completo": false (no se pierde el escaneo ni se devuelve
    # un 503 por un fallo de lectura).
    try:
        history = fetch_scan_history(limit=HISTORY_DEFAULT_LIMIT)
        latest_scan = _build_dashboard(snapshot, scan_id, history=history)
    except PersistenceError as error:
        app.logger.warning(
            "Escaneo %s guardado pero el histórico no se pudo leer: %s",
            scan_id,
            error,
        )
        latest_scan = _build_dashboard(snapshot, scan_id)

    app.logger.info("Escaneo %s guardado desde %s: %s redes.", scan_id, payload.get("device_id"), len(snapshot["networks"]))
    return jsonify({"ok": True, "scan_id": scan_id, "received": len(snapshot["networks"]), "device_id": payload.get("device_id")}), 201


@app.route("/api/dashboard", methods=["GET"])
@app.route("/api/v1/dashboard", methods=["GET"])
def get_dashboard():
    unauthorized = _require_api_key()
    if unauthorized is not None:
        return unauthorized
    try:
        since, limit = _parse_history_range(request.args)
    except ValueError as error:
        return jsonify({"ok": False, "error": str(error)}), 400
    if latest_scan is None:
        return jsonify(_empty_dashboard())
    # El histórico se relee de MySQL en cada llamada para que el rango
    # (?rango=24h|7d|30d o ?horas=N) filtre de verdad; el resto del
    # dashboard (último escaneo, redes, canales, alertas, predicción)
    # sigue saliendo de la memoria del proceso.
    try:
        history = fetch_scan_history(since=since, limit=limit)
    except PersistenceError as error:
        app.logger.warning("No se pudo leer el histórico desde MySQL: %s", error)
        fallback = dict(latest_scan)
        fallback["historico"] = [latest_scan["ultimo_escaneo"]]
        fallback["historico_completo"] = False
        return jsonify(fallback)
    response = dict(latest_scan)
    response["historico"] = history if history else [latest_scan["ultimo_escaneo"]]
    response["historico_completo"] = bool(history)
    return jsonify(response)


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
