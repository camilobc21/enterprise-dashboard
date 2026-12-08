# syntax=docker/dockerfile:1
# Enterprise Dashboard — imagen de producción (Node 22 + pnpm).
#
# Build multi-stage:
#   1. build: instala dependencias con pnpm y compila el cliente (Vite)
#      y el servidor (esbuild) con `pnpm build` (vite build + esbuild).
#   2. runtime: solo Node + dist/ + node_modules; arranca `node dist/index.js`.
#
# Secretos: NUNCA se copian .env ni secretos a la imagen. Las variables
# (DATABASE_URL, JWT_SECRET, ESP32_API_KEY, ...) se inyectan en runtime
# con docker-compose.yml o con el orquestador que se use.
# Las variables VITE_* se incrustan en el cliente en tiempo de build;
# se pasan como build args (ver docker-compose.yml).

# ---------- Etapa 1: build ----------
FROM node:22-bookworm AS build

WORKDIR /app

# pnpm es el gestor del proyecto (ver "packageManager" en package.json).
RUN corepack enable && corepack prepare pnpm@10.4.1 --activate

# Instalar dependencias primero (capa cacheable) y compilar después.
# patches/ debe copiarse ANTES de pnpm install: package.json declara
# patchedDependencies bajo la clave "pnpm" (pnpm 10 solo lo lee ahi) y el
# parche wouter@3.7.1 no se aplica si el fichero no existe al instalar
# (hallazgo H1, verificado con build: sin esto el wouter instalado queda
# sin parchear en silencio).
COPY package.json pnpm-lock.yaml .npmrc ./
COPY patches/ ./patches/
RUN pnpm install --frozen-lockfile

COPY . .

# Variables VITE_* (opcionales): se incrustan en el bundle del cliente.
# Sin ellas el cliente se compila igual; las funciones que las necesitan
# (OAuth Manus / Forge) quedan desactivadas en runtime.
ARG VITE_APP_ID=""
ARG VITE_OAUTH_PORTAL_URL=""
ARG VITE_FRONTEND_FORGE_API_URL=""
ARG VITE_FRONTEND_FORGE_API_KEY=""
ENV VITE_APP_ID=${VITE_APP_ID} \
    VITE_OAUTH_PORTAL_URL=${VITE_OAUTH_PORTAL_URL} \
    VITE_FRONTEND_FORGE_API_URL=${VITE_FRONTEND_FORGE_API_URL} \
    VITE_FRONTEND_FORGE_API_KEY=${VITE_FRONTEND_FORGE_API_KEY}

# Genera dist/public (cliente Vite) y dist/index.js (servidor esbuild).
RUN pnpm build

# ---------- Etapa 2: runtime ----------
FROM node:22-slim AS runtime

ENV NODE_ENV=production \
    PORT=3000

WORKDIR /app

# Usuario no root.
RUN groupadd -r app && useradd -r -g app app

# Solo lo necesario para arrancar: el build, el manifiesto y las
# dependencias (se copia node_modules completo para que también funcione
# `docker compose exec app npx drizzle-kit migrate`).
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules

# Directorio de almacenamiento local de documentos (si se activa
# LOCAL_STORAGE_DIR) y de logs; pertenece al usuario de la app.
RUN mkdir -p /app/local-storage /app/logs && chown -R app:app /app

USER app

EXPOSE 3000

# La app no expone un /health HTTP propio; la raíz sirve el index.html
# del build en producción (200) y falla si el servidor no responde.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
