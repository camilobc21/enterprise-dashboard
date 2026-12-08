# Backups y purga — Enterprise Dashboard

Cierre de los hallazgos P1-5, A8 y A9 de la auditoría final 2026-12-07:
los scripts de backup y purga existían, pero nada los programaba y el
restore nunca se había probado. Este documento es la referencia única de
los tres trabajos programados y de cómo verificarlos.

## Los tres trabajos

| Trabajo | Qué borra / guarda | Cuándo | Dónde se programa |
|---|---|---|---|
| Purga de sesiones revocadas | Filas de `revoked_sessions` con `expiresAt` pasado | Cada 24 h (primera a los 30 s del arranque) | Dentro del servidor Node (`server/_core/sessionCleanup.ts`, arrancado desde `server/_core/index.ts`) |
| Backup de MySQL | Dump completo gzip en `backups/`, retención 7 días | Diario, 03:00 | Servicio `maintenance` en `docker-compose.yml` (cron); en Render, Cron Job (ver abajo) |
| Purga de escaneos WiFi | `wifi_scans` y dependientes de más de 90 días | Domingos, 04:00 | Servicio `maintenance` en `docker-compose.yml` (cron); en Render, Cron Job (ver abajo) |

## Por qué estos horarios

- **Backup 03:00 diario:** hora de mínimo uso (el ESP32 escanea de día y
  el panel se usa en horario laboral). Retención de 7 días: suficiente
  para recuperar un borrado accidental o una migración fallida, sin
  acumular dumps en disco. Se cambia con `RETENTION_DAYS` (compose:
  `BACKUP_RETENTION_DAYS`).
- **Purga de escaneos domingos 04:00, después del backup:** el backup de
  esa misma noche todavía contiene los escaneos que la purga va a borrar.
  Si la purga borra algo que no debía, el backup del domingo lo tiene.
  Retención de 90 días: los escaneos antiguos no aportan nada al panel
  (el dashboard solo muestra el estado actual y el histórico reciente).
- **Purga de sesiones cada 24 h dentro de Node:** la tabla solo crece con
  cada logout y cada fila caduca sola a los 7 días (SESSION_TTL_MS), así
  que purgar más a menudo no gana nada. No se programa con cron porque
  depende del código de sesiones y porque el servidor Node ya está
  siempre corriendo en todos los despliegues (Docker y Render). La
  retención efectiva es: ninguna fila revocada sobrevive más de 7 días
  + 24 h. Intervalo configurable con
  `REVOKED_SESSION_PURGE_INTERVAL_MS` (mínimo 1 h; valor inválido o
  ausente = 24 h).

## Docker Compose (despliegue VPS / local con Docker)

`docker compose up -d` levanta además el servicio `maintenance`
(`Dockerfile.maintenance` + `scripts/maintenance-entrypoint.sh`), que
ejecuta los dos trabajos con cron. Sus credenciales llegan por las
mismas variables del `.env` que el resto de servicios
(`DB_USER`/`DB_PASSWORD`/`DB_NAME`); el entrypoint las escribe en el
crontab generado al arrancar (solo dentro del contenedor, permiso 600).

Comprobar que está programado:

```bash
docker compose exec maintenance crontab -l          # debe listar 03:00 y 04:00 domingos
docker compose exec maintenance ls -lh /app/backups # dumps generados
docker compose logs maintenance                     # arranque y confirmación de horarios
tail logs/backup.log logs/purge.log                 # salida de cada ejecución
```

Los backups quedan en `./backups/` (montaje del host): **cópialos fuera
del servidor** (el volumen `./backups` no es un backup si el disco muere
con él).

## Render (sin Docker)

Render no tiene cron dentro de un Web Service. Hay dos piezas:

1. **Purga de sesiones revocadas: ya cubierta.** Corre dentro del
   servicio web Node (cada 24 h), sin necesidad de nada más en Render.
2. **Backup + purga de escaneos: dos Cron Jobs** (plan de pago; el plan
   gratuito no incluye Cron Jobs). En el dashboard de Render: *New + →
   Cron Job*, con la misma `DATABASE_URL`, `MYSQL_USER`, `MYSQL_PASSWORD`
   y `MYSQL_DATABASE` que los servicios web. O en `render.yaml`
   (bloque comentado al final del archivo, listo para descomentar):

```yaml
  # Cron Job de backup diario (imagen de mantenimiento del repo).
  - type: cron
    name: enterprise-dashboard-backup
    env: docker
    dockerfilePath: ./Dockerfile.maintenance
    schedule: "0 3 * * *"
    envVars:
      - key: DATABASE_URL
        sync: false
      - key: MYSQL_HOST
        sync: false
      - key: MYSQL_USER
        sync: false
      - key: MYSQL_PASSWORD
        sync: false
      - key: MYSQL_DATABASE
        value: enterprise_dashboard
      - key: BACKUP_DIR
        value: /app/backups
      - key: RETENTION_DAYS
        value: "7"

  # Cron Job de purga semanal de escaneos (misma imagen, otro comando).
  - type: cron
    name: enterprise-dashboard-purge-scans
    env: docker
    dockerfilePath: ./Dockerfile.maintenance
    schedule: "0 4 * * 0"
    envVars:
      - key: DATABASE_URL
        sync: false
```

   Alternativa sin Cron Jobs de Render: activar los backups
   automáticos del propio proveedor MySQL (Aiven, PlanetScale y RDS
   los ofrecen) y ejecutar la purga de escaneos a mano una vez al mes
   (`python scripts/purge-old-scans.py --apply`).

   Ojo: en Render los Cron Jobs no comparten disco con el Web Service,
   así que el dump del backup debe subirse a un almacenamiento externo
   (p. ej. un bucket S3) o no sirve como copia de seguridad: el
   `BACKUP_DIR` de un Cron Job de Render es efímero. En Docker Compose
   el problema no existe porque `./backups` es un montaje del host.

## Probar el restore (hacerlo al menos una vez)

Nunca des por hecho que un backup funciona hasta haberlo restaurado.
Procedimiento (en local, con MySQL corriendo):

```bash
# 1. Backup de la base real (o de una base de prueba con datos).
MYSQL_HOST=127.0.0.1 MYSQL_USER=dashboard MYSQL_PASSWORD='...' \
  MYSQL_DATABASE=enterprise_dashboard bash scripts/backup-mysql.sh

# 2. Restaurar en una base temporal y comparar conteos.
mysql -u root -e "CREATE DATABASE enterprise_dashboard_restore;"
gunzip -c backups/enterprise_dashboard-AAAA-MM-DD_HHMM.sql.gz \
  | mysql -u dashboard -p enterprise_dashboard_restore
mysql -u dashboard -p -e \
  "SELECT COUNT(*) FROM enterprise_dashboard.users; \
   SELECT COUNT(*) FROM enterprise_dashboard_restore.users;"
# Los conteos de cada tabla deben coincidir; si no, el backup no vale.

# 3. Borrar la base temporal.
mysql -u root -e "DROP DATABASE enterprise_dashboard_restore;"
```

La prueba de restore de esta pasada (2026-12-08) NO pudo ejecutarse:
la instalación de MySQL/MariaDB en el entorno de trabajo quedó pendiente
de aprobación (ver `workspace/work/enterprise-10/purga-backup/MANIFEST.md`,
sección "Qué quedó sin verificar"). El procedimiento de arriba es el que
hay que correr en cuanto haya un MySQL disponible; hasta entonces, el
restore sigue sin probar, como ya señalaba la auditoría final.

## Verificación rápida tras desplegar

```bash
# La purga de sesiones corre: en los logs de Node debe aparecer al arrancar:
#   "Limpieza de sesiones revocadas programada" { intervalMs: 86400000 }
# y 30 s después (si había filas caducadas):
#   "Purga de sesiones revocadas: filas caducadas borradas" { deletedRows: N }
docker compose logs app | grep -i 'sesiones revocadas'

# El backup corre: al día siguiente debe haber un archivo nuevo en ./backups.
ls -lt backups/ | head -3

# La purga de escaneos corre: los domingos, en logs/purge.log debe verse
# "Borrado aplicado (commit OK)" con el conteo por tabla.
tail logs/purge.log
```
