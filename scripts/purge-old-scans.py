#!/usr/bin/env python3
"""Purga de escaneos WiFi antiguos de Enterprise Dashboard (retención 90 días).

Qué hace: borra de MySQL los escaneos WiFi con más de N días (90 por
defecto) y todas sus filas dependientes:

  - wifi_scans       (el escaneo, por su columna timestamp)
  - wifi_channels    (por scanId -> wifi_scans.id; no tiene timestamp propio)
  - wifi_alerts      (por su columna timestamp; cubre también las huérfanas
                      con scanId NULL)
  - wifi_predictions (por su columna timestamp; no tiene scanId)

Los hijos se borran antes que wifi_scans porque sus claves foráneas no
tienen ON DELETE CASCADE. Todo el borrado va en una sola transacción:
si algo falla, se hace rollback y no queda nada a medias.

Por qué existe: un escaneo cada 30 s escribe ~1 fila en wifi_scans + 13 en
wifi_channels + alertas + predicción (~40.000 escrituras/día por ESP32;
~1,2 M de filas/mes). Sin purga, wifi_channels crece sin límite
(auditoría de ingeniería 2026-12-07, hallazgo A8).

Conexión: usa DATABASE_URL del entorno, con el mismo formato que app.py:
    mysql://usuario:clave@127.0.0.1:3306/empresa
    mysql+pymysql://usuario:clave@127.0.0.1:3306/empresa
Requiere PyMySQL (ya está en requirements.txt):
    pip install -r requirements.txt

Uso:
    # Ver qué se borraría, sin tocar nada (modo por defecto):
    python scripts/purge-old-scans.py
    python scripts/purge-old-scans.py --days 180

    # Borrar de verdad:
    python scripts/purge-old-scans.py --apply
    python scripts/purge-old-scans.py --apply --days 180

    # Programarlo (cron del host, domingos 04:00, con el .env cargado):
    0 4 * * 0 cd /ruta/a/enterprise-dashboard && \
        set -a && . .env && set +a && \
        python scripts/purge-old-scans.py --apply >> logs/purge.log 2>&1

    # Con Docker Compose (el contenedor db ya tiene el cliente):
    docker compose exec -T flask python scripts/purge-old-scans.py --apply

Seguridad: --dry-run es el modo por defecto; sin --apply el script solo
cuenta filas y no ejecuta ningún DELETE. La contraseña viaja solo en la
variable de entorno DATABASE_URL, nunca en la línea de comandos.

Nota sobre la hora: el corte se calcula con la hora local del host
(datetime.now() - N días), la misma referencia que usa app.py
(datetime.now()) al guardar los escaneos en MySQL.

Códigos de salida: 0 = OK (o dry-run sin errores), 1 = error al borrar,
2 = error de configuración/conexión (falta DATABASE_URL, URL inválida,
falta PyMySQL o MySQL no responde).
"""

import argparse
import os
import sys
from datetime import datetime, timedelta
from urllib.parse import unquote, urlparse

DEFAULT_RETENTION_DAYS = 90

# DELETEs en orden: primero los hijos (claves foráneas sin CASCADE),
# wifi_scans el último. Los COUNT de --dry-run usan los mismos WHERE.
TABLE_QUERIES = [
    (
        "wifi_channels",
        "DELETE FROM wifi_channels "
        "WHERE scanId IN (SELECT id FROM wifi_scans WHERE timestamp < %s)",
        "SELECT COUNT(*) FROM wifi_channels "
        "WHERE scanId IN (SELECT id FROM wifi_scans WHERE timestamp < %s)",
    ),
    (
        "wifi_alerts",
        "DELETE FROM wifi_alerts WHERE timestamp < %s",
        "SELECT COUNT(*) FROM wifi_alerts WHERE timestamp < %s",
    ),
    (
        "wifi_predictions",
        "DELETE FROM wifi_predictions WHERE timestamp < %s",
        "SELECT COUNT(*) FROM wifi_predictions WHERE timestamp < %s",
    ),
    (
        "wifi_scans",
        "DELETE FROM wifi_scans WHERE timestamp < %s",
        "SELECT COUNT(*) FROM wifi_scans WHERE timestamp < %s",
    ),
]


def parse_database_url(database_url: str) -> dict:
    """Convierte DATABASE_URL en los parámetros de conexión de PyMySQL.

    Mismo formato y validación que app.py (_database_settings).
    """
    parsed = urlparse(database_url)
    if (
        parsed.scheme not in {"mysql", "mysql+pymysql"}
        or not parsed.hostname
        or not parsed.path.lstrip("/")
    ):
        raise ValueError(
            "DATABASE_URL debe usar el formato "
            "mysql://usuario:clave@127.0.0.1:3306/empresa."
        )
    return {
        "host": parsed.hostname,
        "port": parsed.port or 3306,
        "user": unquote(parsed.username or ""),
        "password": unquote(parsed.password or ""),
        "database": parsed.path.lstrip("/"),
        "charset": "utf8mb4",
    }


def connect(settings: dict):
    """Conecta a MySQL. Falla con un mensaje claro si falta PyMySQL."""
    try:
        import pymysql
    except ImportError:
        print(
            "Error: falta PyMySQL. Ejecuta: pip install -r requirements.txt",
            file=sys.stderr,
        )
        raise SystemExit(2)
    try:
        return pymysql.connect(**settings)
    except Exception as error:
        print(f"Error: no se pudo conectar a MySQL: {error}", file=sys.stderr)
        raise SystemExit(2)


def count_old_rows(cursor, cutoff: datetime) -> dict[str, int]:
    """Cuenta, por tabla, las filas más antiguas que el corte (sin borrar)."""
    counts = {}
    for table, _delete_sql, count_sql in TABLE_QUERIES:
        cursor.execute(count_sql, (cutoff,))
        counts[table] = int(cursor.fetchone()[0])
    return counts


def delete_old_rows(cursor, cutoff: datetime) -> dict[str, int]:
    """Borra las filas antiguas en una transacción; devuelve filas por tabla."""
    deleted = {}
    for table, delete_sql, _count_sql in TABLE_QUERIES:
        deleted[table] = cursor.execute(delete_sql, (cutoff,))
    return deleted


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Borra escaneos WiFi de más de N días de MySQL "
        "(dry-run por defecto; --apply para borrar de verdad)."
    )
    parser.add_argument(
        "--days",
        type=int,
        default=DEFAULT_RETENTION_DAYS,
        help=f"Días de retención (por defecto: {DEFAULT_RETENTION_DAYS}).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Solo muestra qué se borraría, sin ejecutar ningún DELETE "
        "(es el comportamiento por defecto).",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Borra de verdad. Sin este flag no se modifica nada.",
    )
    args = parser.parse_args(argv)

    if args.days < 1:
        print("Error: --days debe ser al menos 1.", file=sys.stderr)
        return 2
    if args.dry_run and args.apply:
        print("Error: --dry-run y --apply son excluyentes.", file=sys.stderr)
        return 2

    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        print(
            "Error: falta DATABASE_URL en el entorno "
            "(formato mysql://usuario:clave@127.0.0.1:3306/empresa).",
            file=sys.stderr,
        )
        return 2
    try:
        settings = parse_database_url(database_url)
    except ValueError as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2

    cutoff = datetime.now() - timedelta(days=args.days)
    apply = args.apply
    print(
        f"Retención: {args.days} días "
        f"(corte: {cutoff.strftime('%Y-%m-%d %H:%M:%S')}, hora local del host)."
    )
    print(f"Base de datos: {settings['database']} en {settings['host']}:{settings['port']}")

    connection = connect(settings)
    try:
        with connection.cursor() as cursor:
            counts = count_old_rows(cursor, cutoff)
            total = sum(counts.values())
            if not apply:
                print("Modo DRY-RUN: no se borra nada (usa --apply para borrar).")
                for table, _delete_sql, _count_sql in TABLE_QUERIES:
                    print(f"  {table}: {counts[table]} filas se borrarían")
                print(f"Total que se borraría: {total} filas.")
                return 0

            deleted = delete_old_rows(cursor, cutoff)
            connection.commit()
            total_deleted = sum(deleted.values())
            print("Borrado aplicado (commit OK):")
            for table, _delete_sql, _count_sql in TABLE_QUERIES:
                print(f"  {table}: {deleted[table]} filas borradas")
            print(f"Total borrado: {total_deleted} filas.")
            return 0
    except SystemExit:
        raise
    except Exception as error:
        connection.rollback()
        print(f"Error al borrar (rollback aplicado): {error}", file=sys.stderr)
        return 1
    finally:
        connection.close()


if __name__ == "__main__":
    raise SystemExit(main())
