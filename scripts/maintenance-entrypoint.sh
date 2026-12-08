#!/usr/bin/env bash
# Entrypoint del servicio `maintenance` (ver Dockerfile.maintenance).
#
# Genera /app/.cron-env (variables del contenedor, en formato shell) y el
# crontab de /etc/cron.d, y arranca cron en primer plano.
#
# Por qué se genera al arrancar: los trabajos de cron corren con un
# entorno mínimo y NO heredan las variables del demonio cron. Como el
# valor de una variable en un crontab no admite comillas (cron las deja
# como parte del valor), las credenciales van en un archivo aparte
# (/app/.cron-env, con `export CLAVE='valor'` escapado para bash) que
# cada trabajo carga con `. /app/.cron-env` antes de correr.
# Ambos archivos se escriben con permiso 600 y solo existen dentro del
# contenedor; nunca se versionan ni se copian fuera de él.
#
# Horarios (hora del contenedor, UTC salvo que se fije TZ):
#   03:00 todos los días  backup de MySQL (retención 7 días por defecto)
#   04:00 los domingos    purga de escaneos WiFi de más de 90 días
# El backup va antes que la purga en la semana para que el backup del
# domingo todavía contenga los escaneos que la purga va a borrar: si la
# purga borra algo que no debía, el backup de esa misma noche lo tiene.
# Los dos trabajos escriben su salida en /app/logs.
set -euo pipefail

ENV_FILE="/app/.cron-env"
CRON_FILE="/etc/cron.d/enterprise-dashboard"

# Escapa un valor para usarlo entre comillas simples en shell:
# ' -> '\'' (cierra comilla, comilla escapada, reabre comilla).
shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

{
  echo "# Variables del servicio maintenance (generado al arrancar)."
  echo "# NO editar a mano: lo regenera scripts/maintenance-entrypoint.sh"
  echo "# con las variables de entorno del contenedor en cada arranque."
  echo "export DATABASE_URL=$(shell_quote "${DATABASE_URL:-}")"
  echo "export MYSQL_HOST=$(shell_quote "${MYSQL_HOST:-db}")"
  echo "export MYSQL_PORT=$(shell_quote "${MYSQL_PORT:-3306}")"
  echo "export MYSQL_USER=$(shell_quote "${MYSQL_USER:?Falta MYSQL_USER en el entorno del servicio maintenance}")"
  echo "export MYSQL_PASSWORD=$(shell_quote "${MYSQL_PASSWORD:?Falta MYSQL_PASSWORD en el entorno del servicio maintenance}")"
  echo "export MYSQL_DATABASE=$(shell_quote "${MYSQL_DATABASE:-enterprise_dashboard}")"
  echo "export BACKUP_DIR=$(shell_quote "${BACKUP_DIR:-/app/backups}")"
  echo "export RETENTION_DAYS=$(shell_quote "${RETENTION_DAYS:-7}")"
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

{
  echo "# Enterprise Dashboard — trabajos programados (generado al arrancar)."
  echo "# NO editar a mano: lo regenera scripts/maintenance-entrypoint.sh"
  echo "# con las variables de entorno del contenedor en cada arranque."
  echo "SHELL=/bin/bash"
  echo "PATH=/usr/local/bin:/usr/bin:/bin"
  echo "0 3 * * * root set -a; . /app/.cron-env; set +a; cd /app && bash scripts/backup-mysql.sh >> /app/logs/backup.log 2>&1"
  echo "0 4 * * 0 root set -a; . /app/.cron-env; set +a; cd /app && python3 scripts/purge-old-scans.py --apply >> /app/logs/purge.log 2>&1"
} > "$CRON_FILE"
chmod 600 "$CRON_FILE"

mkdir -p /app/backups /app/logs

echo "[maintenance] cron programado: backup diario 03:00, purga de escaneos domingos 04:00 (hora del contenedor)."
echo "[maintenance] Logs en /app/logs/backup.log y /app/logs/purge.log."

exec cron -f
