/**
 * E2E crítico: login -> dashboard -> logout invalida la sesión.
 *
 * Se ejecuta contra el servidor de PRODUCCIÓN real (`pnpm build` +
 * `node dist/index.js`, levantado por `webServer` en playwright.config.ts)
 * y MySQL real (BD de test). El usuario es el del seed del repo
 * (admin@enterprise.local / Admin1234!, solo BD de test).
 *
 * POR QUÉ ESTE TEST USA HTTP EN VEZ DE UN NAVEGADOR:
 * Playwright sí arranca Chromium en este entorno, pero el Chromium
 * disponible no puede navegar a un servidor local:
 * - `playwright install chromium` está bloqueado por la política de
 *   egreso (403 policy_denied) y hay que usar el Chromium del sistema.
 * - El Chromium sandboxed (`/opt/hatch/bin/hatch-chromium-sandbox`)
 *   corre en su propio namespace de red (`--unshare-net`) y no alcanza
 *   127.0.0.1 ni la IP LAN del host (ERR_CONNECTION_REFUSED /
 *   ERR_INTERNET_DISCONNECTED).
 * - El Chromium sin sandbox (`/opt/meta-chromium/chrome`) arranca con
 *   los flags de política WebGL del sistema, pero bloquea la navegación
 *   a 127.0.0.1/localhost con ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS
 *   (política Local Network Access de Chrome 158; ni
 *   `--disable-features=LocalNetworkAccessChecks` ni el permiso
 *   `local-network-access` de Playwright lo levantan en este build).
 *
 * Así que el flujo E2E se verifica con peticiones HTTP reales contra el
 * servidor de producción: login (cookie httpOnly), dashboard (métricas
 * reales por API + HTML de la app), logout (revoca) y comprobación de
 * que la cookie vieja ya no resuelve sesión. Lo único que este test no
 * cubre es la interacción DOM (rellenar el formulario, pulsar "Sign
 * out"); esos selectores están verificados contra el código fuente
 * (`client/src/pages/Auth.tsx`, `DashboardLayout.tsx`) y el flujo con
 * navegador queda guardado en el test `test.skip` de abajo, listo para
 * correr donde Chromium sí alcance localhost
 * (`E2E_BROWSER=1 pnpm exec playwright test --project=browser` no
 * existe aún: basta quitar el skip en ese entorno).
 */
import { expect, test, type APIRequestContext } from "@playwright/test";

const ADMIN_EMAIL = "admin@enterprise.local";
const ADMIN_PASSWORD = "Admin1234!";

type TrpcResult = {
  result?: { data?: { json?: unknown } };
  error?: { json?: { message?: string; data?: { code?: string } } };
};

async function trpc(
  request: APIRequestContext,
  path: string,
  input: unknown,
  cookie?: string,
): Promise<{ status: number; body: TrpcResult; setCookie: string | null }> {
  const response = await request.post(`/api/trpc/${path}`, {
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    data: { json: input ?? undefined },
  });
  const body = (await response.json()) as TrpcResult;
  const setCookie =
    response.headers()["set-cookie"]?.match(/app_session_id=[^;]*/)?.[0] ??
    null;
  return { status: response.status(), body, setCookie };
}

async function trpcGet(
  request: APIRequestContext,
  path: string,
  cookie?: string,
): Promise<{ status: number; body: TrpcResult }> {
  const response = await request.get(`/api/trpc/${path}`, {
    headers: cookie ? { cookie } : {},
  });
  return { status: response.status(), body: (await response.json()) as TrpcResult };
}

test("login -> dashboard -> logout invalida la sesión (HTTP real)", async ({
  request,
}) => {
  // 0. La página de login se sirve y contiene el formulario.
  const loginPage = await request.get("/login");
  expect(loginPage.status()).toBe(200);
  const loginHtml = await loginPage.text();
  expect(loginHtml).toContain('id="root"');
  expect(loginHtml).toContain("/assets/");

  // 1. Login con el usuario del seed: fija la cookie httpOnly.
  const login = await trpc(request, "auth.login", {
    email: ADMIN_EMAIL,
    password: ADMIN_PASSWORD,
  });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  const user = login.body.result?.data?.json as
    | { success: boolean; user: { id: number; email: string; role: string } }
    | undefined;
  expect(user?.success).toBe(true);
  expect(user?.user.email).toBe(ADMIN_EMAIL);
  expect(login.setCookie, "el login fija app_session_id").toBeTruthy();
  const cookie = login.setCookie as string;

  // 2. Con la sesión, el dashboard devuelve las métricas reales del admin.
  const me = await trpcGet(request, "auth.me", cookie);
  expect(me.status).toBe(200);
  expect(me.body.result?.data?.json).toMatchObject({ email: ADMIN_EMAIL });
  const metrics = await trpcGet(request, "dashboard.getMetrics", cookie);
  expect(metrics.status).toBe(200);
  expect(Array.isArray(metrics.body.result?.data?.json)).toBe(true);

  // El HTML del dashboard (SPA) se sirve con la sesión.
  const dashboardPage = await request.get("/dashboard", {
    headers: { cookie },
  });
  expect(dashboardPage.status()).toBe(200);

  // 3. Logout: revoca la sesión.
  const logout = await trpc(request, "auth.logout", undefined, cookie);
  expect(logout.status).toBe(200);
  expect(
    (logout.body.result?.data?.json as { success?: boolean } | undefined)
      ?.success,
  ).toBe(true);

  // 4. La cookie vieja ya no resuelve sesión (revocada en MySQL).
  const meAfter = await trpcGet(request, "auth.me", cookie);
  expect(meAfter.status).toBe(200);
  expect(meAfter.body.result?.data?.json).toBeNull();

  // 5. Sin sesión, las rutas protegidas exigen login.
  const metricsAnon = await trpcGet(request, "dashboard.getMetrics");
  expect(metricsAnon.status).toBe(401);
  expect(metricsAnon.body.error?.json?.data?.code).toBe("UNAUTHORIZED");
});

test("login con contraseña incorrecta devuelve UNAUTHORIZED", async ({
  request,
}) => {
  const login = await trpc(request, "auth.login", {
    email: ADMIN_EMAIL,
    password: "ClaveEquivocada1!",
  });
  expect(login.status).toBe(401);
  expect(login.body.error?.json?.data?.code).toBe("UNAUTHORIZED");
  expect(login.setCookie).toBeNull();
});

// Flujo con navegador real (login en /login, ver "Bienvenido, ...",
// menú de usuario -> "Sign out", redirección a /login y cookie vieja
// muerta). Saltado en este entorno: el Chromium disponible no alcanza
// localhost (ver cabecera del archivo). Para activarlo donde sí pueda,
// quitar el skip y usar los selectores ya verificados contra el código:
//  - #email / #password, botón "Iniciar sesión"
//  - heading /Bienvenido, Admin Desarrollo/
//  - botón con el correo del usuario -> menuitem "Sign out".
test.skip("login -> dashboard -> logout invalida la sesión (navegador)", async ({
  page,
  context,
  request,
}) => {
  await page.goto("/login");
  await page.getByLabel("Correo electrónico").fill(ADMIN_EMAIL);
  await page.getByLabel("Contraseña").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Iniciar sesión" }).click();

  await page.waitForURL("**/dashboard");
  await expect(
    page.getByRole("heading", { name: /Bienvenido, Admin Desarrollo/ }),
  ).toBeVisible();

  const cookies = await context.cookies();
  const sessionCookie = cookies.find((c) => c.name === "app_session_id");
  expect(sessionCookie).toBeDefined();
  const staleCookie = `app_session_id=${sessionCookie?.value}`;

  await page
    .getByRole("button", { name: new RegExp(ADMIN_EMAIL.replace(".", "\\.")) })
    .click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();

  await page.waitForURL("**/login");
  await expect(page.getByLabel("Correo electrónico")).toBeVisible();

  const meResponse = await request.get("/api/trpc/auth.me", {
    headers: { cookie: staleCookie },
  });
  expect(meResponse.ok()).toBe(true);
  const meBody = (await meResponse.json()) as TrpcResult;
  expect(meBody.result?.data?.json).toBeNull();

  await page.goto("/dashboard");
  await page.waitForURL("**/login");
});
