# Rate limiting con Redis

> Auditoría final 2026-12-07, "Rate limiting en memoria": Express y Flask
> limitaban por proceso; con dos instancias el contador no se compartía.
> Este documento describe la corrección (diciembre 2026).

## Qué se limita

| Limitador | Límite | Dónde | Clave |
|---|---|---|---|
| API general | 100 req/min por IP | `server/_core/index.ts` (`apiLimiter`) | `ratelimit:api:<ip>` |
| Login HTTP | 5 req/min por IP | `server/_core/index.ts` (`loginLimiter`) | `ratelimit:login:<ip>` |
| Login/registro tRPC | 5 intentos/min por IP | `server/routers/auth.ts` | `ratelimit:auth:<ip>` |
| Escaneos ESP32 | 1 escaneo/10 s por dispositivo | `app.py` (`_ScanRateLimiter`) | `scan-limit:<device_id o IP>` |

Los tres limitadores de Node comparten el mismo backend
(`server/_core/rateLimit.ts`): con Redis, un intento fallido de login
cuenta en todas las instancias a la vez, tanto a nivel HTTP como tRPC.

## Cómo funciona

- **Con `REDIS_URL` definida**: el contador vive en Redis. Node usa
  `ioredis` con un script Lua atómico (`INCR` + `PEXPIRE` en una sola
  operación); Flask usa `redis-py` con `SET NX EX`. Las claves caducan
  solas con la ventana, así que Redis no crece.
- **Sin `REDIS_URL`**: backend en memoria por proceso, con un warning
  claro al arrancar (`REDIS_URL no está definida: rate limiting en
  memoria (por proceso)...`). Sigue limitando; solo no se comparte.
- **Si Redis cae**: el backend de Node degrada a memoria por petición
  (warning como mucho una vez por minuto) y vuelve a Redis solo cuando
  responde. Flask hace lo mismo. Nunca se deja de limitar por un fallo
  de Redis, y nunca se tumba el servidor por él.

## Configuración

Variable única, sin secretos por defecto:

```bash
REDIS_URL=redis://redis:6379/0        # Docker Compose (servicio redis)
REDIS_URL=redis://localhost:6379/0    # desarrollo local con Redis
# REDIS_URL con contraseña: redis://:clave@host:6379/0 (nunca al repo)
```

- **Docker Compose**: el servicio `redis` (Redis 7 Alpine, sin puerto
  publicado, solo visible en la red interna) ya está en
  `docker-compose.yml`, con `REDIS_URL` en `app` y `flask` y
  `depends_on` con healthcheck. `docker compose up -d` basta.
- **Render**: opcional y de pago. En `render.yaml` está comentado el
  servicio `keyvalue` y las dos variables `REDIS_URL` (una por
  servicio). Sin Redis, no hay que tocar nada.
- **Local sin Docker**: levanta un Redis (`redis-server`) y define
  `REDIS_URL` en el `.env`, o no la definas y usa memoria.

`REDIS_URL` se valida al arrancar Node (`server/_core/env.ts`): si está
definida y no es `redis://` o `rediss://`, el servidor no arranca.

## Verificación

Tests (sin Redis, usan memoria y un Redis falso en memoria):

```bash
pnpm test -- server/_core/rateLimit.test.ts   # Node: memoria + Express + auth
python -m unittest discover tests             # Flask: 429 tras 2 escaneos
```

Tests con Redis real (requieren un Redis en local):

```bash
redis-server --port 6380 --daemonize yes
TEST_REDIS_URL=redis://127.0.0.1:6380/0 pnpm test -- server/_core/rateLimit.test.ts
TEST_REDIS_URL=redis://127.0.0.1:6380/0 python -m unittest discover tests
```

Prueba manual (dos instancias compartiendo contador):

```bash
# Terminal 1 y 2: mismo REDIS_URL, distinto puerto
REDIS_URL=redis://127.0.0.1:6379/0 PORT=3000 pnpm start
REDIS_URL=redis://127.0.0.1:6379/0 PORT=3001 pnpm start
# 3 intentos de login en :3000 + 3 en :3001 con la misma IP -> el 6º
# responde 429 aunque ningún servidor haya visto 6 intentos solo.
```

## Límites conocidos

- Ventana fija, no deslizante: al cambiar la ventana, el contador se
  reinicia de golpe (igual que antes; no se cambió la semántica).
- El `loginLimiter` HTTP y el limitador tRPC de auth cuentan por
  separado: un atacante que agote uno aún tiene el otro, pero ambos
  comparten Redis, así que 5 intentos fallidos bloquean en los dos.
- Sin Redis, cada instancia tiene su contador: con N instancias, el
  límite efectivo es N veces el configurado.
