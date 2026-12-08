#!/usr/bin/env bash
# Backup de la base de datos MySQL de Enterprise Dashboard.
#
# Qué hace: mysqldump de la base completa + compresión gzip + rotación
# (conserva los últimos 7 días por defecto).
#
# Uso:
#   # 1. Configura las variables (o cárgalas desde el .env del proyecto):
#   export MYSQL_HOST=127.0.0.1 MYSQL_PORT=3306
#   export MYSQL_USER=dashboard MYSQL_PASSWORD='tu-contraseña'
#   export MYSQL_DATABASE=enterprise_dashboard
#   export BACKUP_DIR="$PWD/backups"        # opcional, por defecto ./backups
#   export RETENTION_DAYS=7                 # opcional, por defecto 7
#
#   # 2. Ejecuta:
#   bash scripts/backup-mysql.sh
#
#   # Con Docker Compose (el contenedor db ya tiene el cliente mysql):
#   docker compose exec -T db sh -c \
#     'MYSQL_PWD="$MYSQL_PASSWORD" mysqldump -u "$MYSQL_USER" --single-transaction --quick "$MYSQL_DATABASE"' \
#     | gzip > "backups/enterprise_dashboard-$(date +%F_%H%M).sql.gz"
#
#   # 3. Programa una copia diaria (cron del host, 03:00):
#   0 3 * * * cd /ruta/a/enterprise-dashboard && bash scripts/backup-mysql.sh >> logs/backup.log 2>&1
#
# Restaurar (¡pruébalo en local antes de necesitarlo!):
#   gunzip -c backups/enterprise_dashboard-AAAA-MM-DD_HHMM.sql.gz \
#     | mysql -h 127.0.0.1 -u dashboard -p enterprise_dashboard
#   # Con Docker Compose:
#   gunzip -c backups/enterprise_dashboard-AAAA-MM-DD_HHMM.sql.gz \
#     | docker compose exec -T db mysql -u dashboard -p enterprise_dashboard
#
# Seguridad: la contraseña se pasa por la variable de entorno MYSQL_PWD
# (el cliente mysql la lee) para que no aparezca en la línea de comandos
# ni en el historial de procesos.
set -euo pipefail

MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:?Falta MYSQL_USER (usuario MySQL de la app)}"
MYSQL_PASSWORD="${MYSQL_PASSWORD:?Falta MYSQL_PASSWORD (contraseña MySQL de la app)}"
MYSQL_DATABASE="${MYSQL_DATABASE:-enterprise_dashboard}"
BACKUP_DIR="${BACKUP_DIR:-$(pwd)/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date +%F_%H%M)"
BACKUP_FILE="$BACKUP_DIR/${MYSQL_DATABASE}-${TIMESTAMP}.sql.gz"

export MYSQL_PWD="$MYSQL_PASSWORD"

mysqldump \
  --host="$MYSQL_HOST" \
  --port="$MYSQL_PORT" \
  --user="$MYSQL_USER" \
  --single-transaction \
  --quick \
  --routines \
  --events \
  "$MYSQL_DATABASE" \
  | gzip > "$BACKUP_FILE"

unset MYSQL_PWD

# Rotación: borra backups más antiguos que RETENTION_DAYS días.
find "$BACKUP_DIR" -name "${MYSQL_DATABASE}-*.sql.gz" -type f -mtime +"$RETENTION_DAYS" -delete

echo "Backup creado: $BACKUP_FILE"
echo "Backups conservados (últimos $RETENTION_DAYS días):"
ls -lh "$BACKUP_DIR"/"${MYSQL_DATABASE}"-*.sql.gz
