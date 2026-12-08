# Tests de integración (MySQL real) y E2E

Cierra el hallazgo **A2** de la auditoría final (2026-12-07, §2 Testing 4/6):
antes había 51 tests Node + 4 Flask, **todos unitarios con mocks**, cero
integración/E2E y sin cobertura medida. Ahora hay, además:

- **17 tests de integración** contra MySQL 8.0 real + Flask real
  (`server/integration/`, `pnpm test:integration`).
- **2 tests E2E** contra el servidor de producción real + MySQL real
  (`tests/e2e/`, `pnpm test:e2e`; flujo con navegador guardado como
  `test.skip` con el motivo documentado — ver abajo).
- **Cobertura medida** con `@vitest/coverage-v8` (`pnpm test:coverage`,
  `pnpm test:integration:coverage`).

## 1. Requisitos

- **MySQL 8.0 real** (o MariaDB 10.6+ — ver nota sobre la migración 0006
  abajo) en local, con una **base de datos de test separada**.
  Nunca apuntar a la BD de producción: los tests borran todas las tablas
  de la BD que indica `TEST_DATABASE_URL`.
- **Python 3.12 + Flask** (venv con `requirements.txt`) para el test de
  escaneo: el propio test levanta `app.py` contra la BD de test.
- **Node 20+ y pnpm** (el repo ya los exige).

En el entorno donde se verificó este bloque (VM sin Docker ni MySQL
instalado) se usó el tarball binario oficial de MySQL 8.0.42
(`mysql-8.0.42-linux-glibc2.28-x86_64`, puerto **3307**, BD
`enterprise_test`, usuario `test`/`testpass`) y un venv en
`../flask-venv`. No hay Docker instalado: `docker compose` sigue sin
probarse (fuera de este bloque).

## 2. Preparar la BD de test

```bash
# 1. Crear la BD y el usuario de test (ejemplo con mysql 8.0 local):
mysql -uroot -e "CREATE DATABASE enterprise_test CHARACTER SET utf8mb4;
  CREATE USER 'test'@'127.0.0.1' IDENTIFIED BY 'testpass';
  CREATE USER 'test'@'localhost' IDENTIFIED BY 'testpass';
  GRANT ALL PRIVILEGES ON enterprise_test.* TO 'test'@'127.0.0.1';
  GRANT ALL PRIVILEGES ON enterprise_test.* TO 'test'@'localhost';"

# 2. Aplicar las migraciones (8/8, 0000-0007):
DATABASE_URL='mysql://test:testpass@127.0.0.1:3307/enterprise_test' pnpm drizzle-kit migrate

# 3. (Solo E2E) Sembrar el usuario del seed en la BD de test:
DATABASE_URL='mysql://test:testpass@127.0.0.1:3307/enterprise_test' node scripts/seed.mjs
# El E2E ya lo hace solo en su globalSetup; este paso es solo manual.
```

> **Hallazgo al aplicar las migraciones:** `drizzle/0006_rich_naoko.sql`
> (versión original) **no corría en MySQL 8.0**: usaba
> `ADD COLUMN IF NOT EXISTS` y `CREATE INDEX IF NOT EXISTS`, sintaxis
> solo de MariaDB, y además duplicaba el `ADD isActive` de su primera
> línea. Se corrigió en este bloque (ver MANIFEST): sin esa corrección,
> `drizzle-kit migrate` abortaba en 0006 y la BD quedaba a medias
> (0007 `revoked_sessions` sin aplicar). La corrección es fiel a la
> intención original: añadir la columna y el índice una sola vez.

## 3. Variables de entorno (tests)

| Variable | Por defecto en los tests | Uso |
|---|---|---|
| `TEST_DATABASE_URL` | `mysql://test:testpass@127.0.0.1:3307/enterprise_test` | MySQL de test (BD separada) |
| `TEST_JWT_SECRET` | secreto fijo solo-para-tests | Firma de JWT en los tests |
| `TEST_ADMIN_EMAIL` | `admin-test@enterprise.local` | Correo que nace admin |
| `TEST_ESP32_API_KEY` | `clave-test-esp32-solo-tests` | Clave Node <-> Flask en tests |
| `TEST_FLASK_URL` | `http://127.0.0.1:5000` | Flask de test |
| `TEST_FLASK_PYTHON` | `../flask-venv/bin/python` o `python3` | Intérprete con Flask+PyMySQL |

`server/integration/setupEnv.ts` las vuelca a `DATABASE_URL`,
`JWT_SECRET`, `ADMIN_EMAIL`, `ESP32_API_KEY` y `FLASK_API_URL` antes de
importar el servidor. Todas son valores de test; **ningún secreto real**.

## 4. Comandos

```bash
pnpm test                        # unitarios (51), sin infra
pnpm test:integration            # integración (17), requiere MySQL de test
pnpm test:coverage               # unitarios + cobertura (coverage/)
pnpm test:integration:coverage   # integración + cobertura (coverage-integration/)
pnpm build && pnpm test:e2e      # E2E (2 + 1 skip), requiere build + MySQL
```

Los tests de integración **no corren en `pnpm test`**: necesitan MySQL
y Flask reales. Cada archivo corre en su propio worker de vitest y
limpia las tablas en `beforeEach` (`DELETE`, no `TRUNCATE`: en este
entorno cada `TRUNCATE` tardaba ~1 s por el fsync y el reset se iba a
~19 s por test).

## 5. Qué cubren los 17 tests de integración

| Archivo | Tests | Qué verifica contra MySQL real |
|---|---|---|
| `auth.integration.test.ts` | 6 | Registro crea la fila con hash scrypt (nunca en claro) y fija la cookie `app_session_id`; `ADMIN_EMAIL` nace admin; duplicado → CONFLICT sin duplicar; login correcto → JWT válido y `auth.me`; login incorrecto → UNAUTHORIZED sin sesión; `me` sin cookie → null |
| `crud-isolation.integration.test.ts` | 3 | Cada usuario solo lista lo suyo; B no lee/actualiza/borra lo de A (FORBIDDEN, fila intacta); el filtro por tipo no cruza usuarios (regresión P0-3); métricas de dashboard aisladas igual |
| `session-revocation.integration.test.ts` | 3 | Logout inserta el `jti` en `revoked_sessions`; el token deja de verificar por HTTP y directo; login nuevo usa otro `jti` y el viejo sigue revocado; logout sin sesión no crea revocaciones |
| `wifi-scan.integration.test.ts` | 5 | Flask real: scan sin token → 401 sin persistir; scan con token → 201 y `wifi_scans` + 13 `wifi_channels` + `wifi_predictions` en MySQL, dueño = admin; Node lee el escaneo vía `wifi.getDashboard/getHistory/getLastScan`; payload inválido → 400; 2º escaneo del mismo dispositivo <10 s → 429 |

## 6. E2E (`tests/e2e/login-dashboard-logout.spec.ts`)

Flujo crítico contra el servidor de producción real:

1. `/login` sirve el formulario.
2. Login con el usuario del seed → cookie `app_session_id`.
3. `auth.me` y `dashboard.getMetrics` responden con la sesión.
4. Logout → revoca.
5. La cookie vieja devuelve `auth.me = null`.
6. Sin sesión, `dashboard.getMetrics` → 401 UNAUTHORIZED.

**Limitación honesta:** el flujo con navegador real está guardado como
`test.skip` en el mismo archivo. En este entorno Chromium no puede
navegar a un servidor local: `playwright install chromium` está
bloqueado por la política de egreso (403), el Chromium sandboxed corre
en su propio namespace de red sin acceso a 127.0.0.1, y el Chromium sin
sandbox bloquea localhost con
`ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS` (política Local Network
Access de Chrome 158). En una máquina donde Chromium sí alcance
localhost, basta quitar el skip. Lo que el test HTTP no cubre es la
interacción DOM (rellenar el formulario, pulsar "Sign out"); los
selectores están verificados contra `client/src/pages/Auth.tsx` y
`client/src/components/DashboardLayout.tsx`.

## 7. Cobertura medida (2026-12-08, este entorno)

| Suite | Tests | Stmts/Líneas | Ramas | Funciones |
|---|---|---|---|---|
| Unitarios (`pnpm test:coverage`) | 51/51 | 31,08 % | 66,66 % | 25,49 % |
| Integración (`pnpm test:integration:coverage`) | 17/17 | 36,92 % | 58,58 % | 35,29 % |

La integración cubre muy bien lo que toca: `server/routers/auth.ts`
95 %, `crud.ts` 97 %, `dashboard.ts` 94 %, `server/auth/session.ts`
89 %, `server/_core/context.ts` 100 %, `flaskClient.ts` 55 %,
`routers/wifi.ts` 51 %. El total es bajo porque `server/db.ts` (31 %)
y el resto de routers/servicios (AI, documentos, export, sockets,
storage) no tienen tests reales todavía: esa es la siguiente brecha,
no un fallo de estos tests. Ver `MANIFEST.md` en `tests-reales/` para
las salidas completas.
