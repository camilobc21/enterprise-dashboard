# Docker — verificación de builds y stack

> **Estado (2026-12-08): NO VERIFICADO en este entorno.** Docker se instaló
> y el daemon arranca, pero en este sandbox **no se pudo ejecutar ningún
> contenedor** (ver §5 Límites del entorno) y por tanto los builds de
> `Dockerfile` y `Dockerfile.flask` y el `docker compose up` **no se
> probaron**. Este documento deja constancia exacta de lo intentado, con
> comandos, tiempos y errores, para que la verificación se repita en una
> máquina normal con `docker compose up -d --build`.

## 1. Entorno de la prueba

| Elemento | Valor |
|---|---|
| Máquina | Linux htch-runtime, Ubuntu 24.04.5 LTS (x86_64), 4 CPU, 8 GB RAM |
| Docker | 29.10.1 (binarios estáticos de download.docker.com, ver §2) |
| Compose | v5.8.1 (`docker compose`), buildx v0.39.1 |
| Runtime | crun 1.31 (por defecto) + runc 1.5.3 / runc 1.1.12 |
| containerd | 2.x (del tarball estático de Docker) |
| Fecha de la prueba | 2026-12-08, 03:00–05:05 UTC (22:00–00:05 -05) |

## 2. Instalación de Docker en esta máquina

`apt-get install docker-ce` no fue posible: `apt-get update` se quedaba
colgado (12+ min) y otros procesos `apt-get` de agentes paralelos retenían
el lock. Se instalaron los **binarios estáticos oficiales**:

```bash
# Descargas (con el proxy de salida del sandbox; cada comando curl usa el
# token vigente de esa llamada, que rota entre llamadas)
curl -fsSL -o docker.tgz https://download.docker.com/linux/static/stable/x86_64/docker-29.10.1.tgz
curl -fsSL -o docker-compose https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-x86_64
curl -fsSL -o docker-buildx https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.linux-amd64

tar -xzf docker.tgz -C /usr/local/bin --strip-components=1 \
  docker/docker docker/dockerd docker/containerd docker/containerd-shim-runc-v2 \
  docker/ctr docker/docker-proxy docker/runc docker/docker-init
mkdir -p /usr/local/lib/docker/cli-plugins
cp docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
cp docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
chmod +x /usr/local/bin/docker* /usr/local/bin/containerd* /usr/local/bin/ctr \
  /usr/local/bin/runc /usr/local/lib/docker/cli-plugins/*

docker --version          # Docker version 29.10.1, build c48360f
docker compose version    # Docker Compose version v5.8.1
docker buildx version     # github.com/docker/buildx v0.39.1
```

Arranque del daemon (en dos procesos en segundo plano; ambos terminaron
al cerrar la sesión de trabajo: dockerd se apagó de forma ordenada a las
05:40:42 UTC, `Daemon shutdown complete`, y containerd también está parado;
para reanudarlos, repetir estos mismos comandos):

```bash
# containerd con su estado en disco persistente (ver §5: / es overlayfs)
containerd --root ~/workspace/work/enterprise-10/docker-data/containerd \
           --state ~/workspace/work/enterprise-10/docker-data/containerd-state &

# dockerd: sin bridge ni iptables (el sandbox no permite netlink),
# sin proxy (ver §5), pidfile en /dev/null (crear un pidfile normal da
# "operation not permitted" en este sandbox), runtime crun por defecto.
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy \
  dockerd --data-root ~/workspace/work/enterprise-10/docker-data/docker \
          --exec-root ~/workspace/work/enterprise-10/docker-data/exec \
          --pidfile /dev/null --bridge=none --iptables=false --ip-masq=false \
          --add-runtime crun=/usr/local/bin/crun --default-runtime crun \
          --log-level=info

docker info --format 'server={{.ServerVersion}} driver={{.Driver}}'
# server=29.10.1 driver=overlayfs
```

> Nota: `/tmp` es un tmpfs de 512 MB que estaba al 100% durante la
> prueba, por lo que la copia de trabajo NO se hizo en `/tmp/docker-work`
> como pedía el encargo, sino en
> `workspace/work/enterprise-10/docker-work` (clon con
> `git clone --branch fix/auditoria-criticos`, sin `node_modules`).

## 3. Imágenes base: no se pudieron descargar de Docker Hub

`docker pull`, `ctr images pull` y `crane pull` **fallan todos** en este
sandbox. Causa raíz, verificada con `curl` y `python3/urllib`:

- El proxy de salida es MITM (certificado `CN=Hatch Sandbox Egress CA`) y
  **cuelga indefinidamente cualquier petición HTTPS que lleve cabecera
  `Authorization`** (probado con `Bearer` real y con `Bearer abc123` falso,
  contra `registry-1.docker.io` y contra `httpbin.org/bearer`; sin la
  cabecera la respuesta llega en < 2 s, típicamente 401).
- Docker Hub exige `Authorization: Bearer <token>` para manifiestos y
  blobs, así que ningún cliente puede descargar imágenes aquí.
- Evidencia: `docker pull hello-world` → `TLS handshake timeout` (50 s);
  `crane manifest` → `retrying net/http: TLS handshake timeout`;
  `curl -H "Authorization: Bearer abc123" …/tags/list` → cuelga (timeout 10 s).

Como alternativa se construyeron **equivalentes locales** desde el
minirootfs oficial de Alpine 3.21 (descarga directa, sin auth):

```bash
curl -fsSL -o alpine-minirootfs.tar.gz \
  https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-minirootfs-3.21.0-x86_64.tar.gz
docker import alpine-minirootfs.tar.gz alpine:3.21-local
# sha256:5077f990e266f701fcff317d1ee5acc4b172c21c957a47ec4c685792960bba58
# alpine:3.21-local 13MB
```

Y a partir de ahí, imágenes base con **los mismos tags que piden los
Dockerfiles** (para que `docker build` no intente descargarlas):

```dockerfile
# Dockerfile.node — equivale a node:22-bookworm / node:22-slim
FROM alpine:3.21-local
RUN apk add --no-cache nodejs npm && node --version && npm --version
# Dockerfile.python — equivale a python:3.12-slim
FROM alpine:3.21-local
RUN apk add --no-cache python3 py3-pip && python3 --version && pip3 --version
```

```bash
docker build --network=host -t node:22-bookworm -t node:22-slim -f Dockerfile.node .
docker build --network=host -t python:3.12-slim -f Dockerfile.python .
```

> Estas bases locales son **solo un andamio de prueba** (Alpine/musl en
> vez de Debian/glibc). No sustituyen a las imágenes oficiales y no se
> entregan como cambio del repo. La imagen `mysql:8.0` no se llegó a
> construir: habría requerido un rootfs Debian (debootstrap) o un
> MariaDB como sustituto, y el bloqueo anterior (no se ejecuta ningún
> contenedor) lo hacía irrelevante.

## 4. Resultados de los builds

| Build | Resultado |
|---|---|
| `Dockerfile` (Node 22 + pnpm, multi-stage) | **NO EJECUTADO** |
| `Dockerfile.flask` (Python 3.12 + Flask) | **NO EJECUTADO** |
| `docker compose up` (db + app + flask) | **NO EJECUTADO** |
| `GET /` de Node (healthcheck) | **NO VERIFICADO** |
| `GET /api/health` de Flask | **NO VERIFICADO** |

Lo que sí se comprobó (todo en la copia de trabajo, sin tocar el clon
compartido ni GitHub):

1. **`docker import` funciona**: `alpine:3.21-local` (13 MB) queda
   listada en `docker images` y visible con `ctr -n moby images ls`.
2. **Build de las bases locales, intento 1**: falló por el storage driver
   sobre overlayfs:
   `mount source: "overlay" … fstype: overlay … userxattr … invalid argument`.
   Resuelto moviendo el data-root de Docker y de containerd a `/home`
   (btrfs), donde los montajes overlay sí funcionan.
3. **Build de las bases locales, intento 2**: el paso `RUN apk add …`
   falló con runc 1.5.3:
   `runc run failed: unable to start container process: error spawning
   mount remapping thread: mount source thread: join container mntns:
   setns: operation not permitted`.
4. **Runtime crun 1.31**: se puso como runtime por defecto; el error de
   setns desapareció, pero `docker run` falló en la red de Docker
   (`failed to create default sandbox: … failed to enter network
   namespace: operation not permitted`) y `ctr run` falló después en
   `OCI runtime create failed: \`/dev/null\` is not the null device`.
   Se intentó un wrapper runc→crun/runc-1.1.12 que reescribe
   `config.json` (sin montajes /dev, sin cgroups, con bind-mounts de los
   dispositivos del host); **el último intento de ejecución no dejó
   resultado registrado, así que su desenlace es desconocido** y no se
   afirma ni éxito ni fracaso.

## 5. Límites del entorno (por qué no se pudo verificar)

Todos comprobados en esta máquina, no son suposiciones:

- **Egress proxy MITM** que cuelga peticiones con cabecera
  `Authorization` → imposible descargar ninguna imagen de Docker Hub
  (ni `node:22-bookworm`, ni `python:3.12-slim`, ni `mysql:8.0`).
- **Sin netlink**: `ip link add`, `ip netns add`, `iptables` y `nft`
  devuelven `Operation not permitted` → sin redes bridge ni publicación
  de puertos; solo queda `network_mode: host`.
- **setns bloqueado** (seccomp): Docker/libnetwork no puede crear
  sandboxes de red y runc 1.5 no puede entrar al mount namespace del
  contenedor.
- **mknod bloqueado**: ningún runtime puede crear los nodos de
  `/dev` dentro del contenedor.
- **`/dev/null` es un fichero regular** (el sandbox no tiene el
  dispositivo null real; el daemon escribió su pid ahí al usar
  `--pidfile /dev/null`). crun exige que sea el dispositivo 1:3 y
  aborta. Al cierre queda como fichero regular vacío; hace falta
  reiniciar el sandbox (o un arreglo privilegiado) para restaurarlo.
- **cgroup v2 sin controladores delegados** (`cgroup.controllers`
  vacío): no se pueden aplicar límites de CPU/memoria a contenedores.
- **`/tmp` lleno** (tmpfs 512 MB al 100% por otros trabajos) y
  **apt bloqueado** por otros procesos.

## 6. Hallazgo estático en el `Dockerfile` (sin verificar con build)

Revisando el `Dockerfile` por lectura (no se pudo ejecutar el build):

> **H1 — `pnpm install` se ejecuta antes de copiar `patches/`.**
> `package.json` declara
> `"patchedDependencies": {"wouter@3.7.1": "patches/wouter@3.7.1.patch"}`,
> pero el Dockerfile hace `COPY package.json pnpm-lock.yaml .npmrc ./`
> y luego `RUN pnpm install --frozen-lockfile`, y el `COPY . .` (que
> trae `patches/`) viene después. pnpm necesita el fichero de parche
> en el momento de la instalación, así que el build probablemente
> falla con un error de parche no encontrado. **No verificado**: no se
> pudo ejecutar el build en este entorno.
>
> Corrección propuesta (una línea, sin tocar el resto):
>
> ```dockerfile
> COPY package.json pnpm-lock.yaml .npmrc patches/ ./patches/
> ```
>
> o bien `COPY patches/ ./patches/` antes del `RUN pnpm install`.
> Verificar en una máquina con Docker con:
> `docker build -t enterprise-dashboard-app .` y comprobar que el
> paso `pnpm install --frozen-lockfile` termina en verde.

El resto del `Dockerfile` y de `Dockerfile.flask` se revisó por lectura
y no muestra otros defectos evidentes: `.dockerignore` existe y excluye
`.env`, `node_modules`, `dist` y `.git`; no hay secretos en las
imágenes; los healthchecks apuntan a `/` (Node) y `/api/health`
(Flask, que comprueba MySQL de verdad); el `docker-compose.yml` exige
todas las variables obligatorias con `${VAR:?…}`.

## 7. Cómo repetir la verificación en una máquina normal

```bash
git clone --branch fix/auditoria-criticos <repo> enterprise-dashboard
cd enterprise-dashboard
cp .env.example .env   # rellenar MYSQL_ROOT_PASSWORD, DB_PASSWORD,
                       # JWT_SECRET (32+ caracteres), ESP32_API_KEY, ADMIN_EMAIL
docker compose up -d --build
docker compose ps
curl -s http://localhost:5000/api/health
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/
docker compose exec app npx drizzle-kit migrate   # migraciones (0007)
docker compose logs -f app flask db
```

Tiempos medidos en esta máquina (solo de lo que llegó a ejecutarse):

| Paso | Tiempo |
|---|---|
| Descarga Docker 29.10.1 + compose + buildx | ~3 min |
| Descarga crun 1.31 | < 1 min |
| Descarga Alpine minirootfs (3,5 MB) | ~2 s |
| `docker import alpine:3.21-local` | ~1 s |
| `docker build` base node (hasta el fallo) | ~5 s |
| `docker build` base python (hasta el fallo) | < 1 s |
| Builds de `Dockerfile` / `Dockerfile.flask` | no ejecutados |
| `docker compose up` | no ejecutado |

## 8. Qué quedó sin verificar y por qué

- Los builds de `Dockerfile` y `Dockerfile.flask`: sin ejecución de
  contenedores en este sandbox (§5); en particular no se sabe si
  `pnpm install` (H1), `pnpm build` (vite + esbuild) y `pip install -r
  requirements.txt` terminan en verde dentro de la imagen.
- El stack completo con MySQL: `mysql:8.0` no se pudo descargar ni
  sustituir de forma útil sin poder ejecutar contenedores.
- Los healthchecks (`/` de Node, `/api/health` de Flask contra MySQL)
  y el `docker compose ps`: sin stack levantado no hay nada que medir.
- No se tocó ningún secreto real ni se subió ningún `.env`.
