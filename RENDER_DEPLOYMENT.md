# Render Deployment Guide

Esta guía te ayudará a desplegar el Enterprise Dashboard en Render.

## Paso 1: Crear una cuenta en Render

1. Ve a https://render.com
2. Click en "Sign up"
3. Usa tu email o GitHub para registrarte

## Paso 2: Conectar tu repositorio GitHub

1. En el dashboard de Render, click en "New +"
2. Selecciona "Web Service"
3. Click en "Connect account" para conectar GitHub
4. Autoriza a Render para acceder a tus repositorios
5. Selecciona `camilobc21/enterprise-dashboard`

## Paso 3: Configurar el servicio web

En la página de configuración del servicio:

| Campo | Valor |
|-------|-------|
| **Name** | enterprise-dashboard |
| **Environment** | Node |
| **Region** | Elige la más cercana a ti (ej: Ohio, Frankfurt) |
| **Branch** | main |
| **Build Command** | `pnpm install && pnpm build` |
| **Start Command** | `pnpm start` |
| **Plan** | Starter (gratuito con limitaciones) |

## Paso 4: Configurar variables de entorno

Haz click en "Environment" y añade las siguientes variables (o usa el
`render.yaml` del repositorio, que ya las declara todas):

```
NODE_ENV=production
PORT=3000
DATABASE_URL=<url-de-tu-mysql-externo>   # ver Paso 6: Render no ofrece MySQL
JWT_SECRET=<genera_una_clave_aleatoria_aqui>
ESP32_API_KEY=<misma-clave-que-en-flask-y-en-el-ino>
FLASK_API_URL=https://enterprise-dashboard-flask.onrender.com
DASHBOARD_ORIGINS=https://enterprise-dashboard.onrender.com
VITE_APP_ID=<tu_app_id>
OAUTH_SERVER_URL=https://api.manus.im
VITE_OAUTH_PORTAL_URL=https://portal.manus.im
OWNER_OPEN_ID=<tu_open_id>
OWNER_NAME=<tu_nombre>
BUILT_IN_FORGE_API_URL=https://api.manus.im
BUILT_IN_FORGE_API_KEY=<tu_api_key>
VITE_FRONTEND_FORGE_API_KEY=<tu_frontend_api_key>
VITE_FRONTEND_FORGE_API_URL=https://api.manus.im
VITE_ANALYTICS_ENDPOINT=<tu_analytics_endpoint>
VITE_ANALYTICS_WEBSITE_ID=<tu_website_id>
```

## Paso 5: Desplegar

1. Haz click en "Create Web Service"
2. Render comenzará a construir tu aplicación
3. Puedes ver el progreso en la pestaña "Logs"
4. Una vez completado, tu aplicación estará disponible en `https://<nombre-del-servicio>.onrender.com`

## Paso 6: Conectar la base de datos MySQL (externa)

**IMPORTANTE:** este proyecto usa MySQL (`mysql2` / Drizzle MySQL) y
Render **no ofrece MySQL gestionado** (solo PostgreSQL, que es
incompatible con el código). No crees una base PostgreSQL en Render:
`DATABASE_URL` debe apuntar a un MySQL externo, por ejemplo Aiven,
PlanetScale, AWS RDS o tu propio servidor MySQL. Crea la base
`enterprise_dashboard` y aplica el esquema con `pnpm db:push` desde tu
máquina, apuntando `DATABASE_URL` a ese MySQL externo.

## Paso 7: El servicio Flask (módulo WiFi)

El `render.yaml` del repositorio ya incluye un segundo servicio web,
`enterprise-dashboard-flask`, con el backend Flask (`app.py`). Sin él,
el módulo WiFi no funciona en Render: Node arranca, pero las páginas
WiFi no reciben datos. Configura en ese servicio el mismo `DATABASE_URL`
y el mismo `ESP32_API_KEY` que en el servicio web, y apunta el ESP32 a
su URL pública (`https://enterprise-dashboard-flask.onrender.com`)
para los escaneos (`/api/scan`).

En el servicio web, `FLASK_API_URL` debe ser esa misma URL pública del
servicio Flask. Si decides no desplegar Flask, el resto del dashboard
funciona, pero el módulo WiFi queda desactivado.

## Paso 8: Backups y purga programados (Cron Jobs)

Los scripts ya existen (`scripts/backup-mysql.sh`, retención 7 días, y
`scripts/purge-old-scans.py`, retención 90 días), pero un Web Service de
Render no ejecuta cron: hacen falta Cron Jobs aparte (plan de pago; el
plan gratuito no los incluye).

1. **Purga de sesiones revocadas: ya cubierta, sin hacer nada.** Corre
   dentro del servicio web Node cada 24 h
   (`server/_core/sessionCleanup.ts`): borra de `revoked_sessions` las
   filas cuya sesión ya caducó. Ninguna fila sobrevive más de 7 días
   + 24 h.
2. **Backup diario 03:00 y purga de escaneos domingos 04:00:** crea dos
   Cron Jobs (*New + → Cron Job*) con la imagen de mantenimiento del
   repo. En `render.yaml` hay un bloque comentado al final con la
   definición lista para descomentar (servicios
   `enterprise-dashboard-backup` y `enterprise-dashboard-purge-scans`,
   `env: docker`, `dockerfilePath: ./Dockerfile.maintenance`). Ambos
   necesitan las mismas `DATABASE_URL`, `MYSQL_HOST`, `MYSQL_USER`,
   `MYSQL_PASSWORD` y `MYSQL_DATABASE` que los servicios web.
3. **Ojo con dónde queda el backup en Render:** los Cron Jobs no
   comparten disco con el Web Service y su `BACKUP_DIR` es efímero. Un
   dump que solo vive en el Cron Job no es una copia de seguridad: súbelo
   a un almacenamiento externo (p. ej. un bucket S3) o activa los backups
   automáticos del propio proveedor MySQL (Aiven, PlanetScale y RDS los
   ofrecen). En Docker Compose este problema no existe porque `./backups`
   es un montaje del host (ver `docs/backups-y-purga.md`).

## Troubleshooting

### Error: "Build failed"
- Revisa los logs en Render
- Asegúrate de que todas las variables de entorno están configuradas
- Verifica que `pnpm` está instalado correctamente

### Error: "Port already in use"
- Render asigna automáticamente el puerto, no necesitas configurarlo

### Error: "Cannot connect to database"
- Verifica que la connection string de DATABASE_URL es correcta
- Asegúrate de que la base de datos es accesible desde Render

## Notas importantes

- Render proporciona un dominio gratuito: `<nombre>.onrender.com`
- Los servicios gratuitos se duermen después de 15 minutos de inactividad
- Para un servicio siempre activo, necesitas un plan pagado
- Render reinicia automáticamente los servicios cada hora

## Próximos pasos

1. Despliega el proyecto en Render
2. Verifica que funciona correctamente
3. Actualiza tu Flask API para que use la URL pública de Render
4. Configura un dominio personalizado si lo deseas
