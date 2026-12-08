import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerStorageProxy } from "./storageProxy";
import { startRevokedSessionCleanup } from "./sessionCleanup";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { setupSocketIO } from "./socket";
import { getLanUrls } from "./lan";
import { validateEnv } from "./env";
import {
  createExpressRateLimitStore,
  getRateLimitBackend,
} from "./rateLimit";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

// C-E9 (auditoría de ingeniería 2026-12-07; también §4.8 empresarial):
// antes, si el puerto preferido estaba ocupado, el servidor arrancaba en
// silencio en otro puerto (`findAvailablePort`) y dos instancias podían
// convivir por accidente. Ahora falla con un error claro: hay que liberar
// el puerto o definir otro con PORT.
async function assertPortAvailable(port: number): Promise<void> {
  if (!(await isPortAvailable(port))) {
    throw new Error(
      `El puerto ${port} ya está ocupado por otro proceso. Libéralo o define otro con la variable PORT. El servidor no arranca en otro puerto por sí solo.`
    );
  }
}

async function startServer() {
  // C-E7: validar las variables de entorno antes de hacer nada; aborta con
  // un mensaje claro y código de salida 1 si falta una obligatoria.
  validateEnv();

  const app = express();
  const server = createServer(app);

  // Defensas perimetrales (auditoría empresarial 2026-12-07, §4.8; A6):
  // cabeceras de seguridad. En desarrollo se desactiva el CSP para no
  // romper el HMR de Vite; en producción se aplica el CSP por defecto de
  // helmet (la app no carga recursos externos: los enlaces a Google Fonts
  // de client/index.html están dentro de un comentario HTML).
  app.use(
    helmet({
      contentSecurityPolicy:
        process.env.NODE_ENV === "production" ? undefined : false,
    })
  );

  // Detrás de Render/nginx la IP real del cliente viene en
  // X-Forwarded-For; sin esto el limitador vería siempre la IP del proxy.
  // Solo se confía en el primer proxy, y solo en producción.
  if (process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
  }

  // Setup Socket.io
  const io = setupSocketIO(server);
  app.locals.io = io;
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  // Make io accessible in tRPC context
  app.use((req, res, next) => {
    (req as any).io = io;
    next();
  });

  registerStorageProxy(app);

  // A6: límite general de la API: 100 peticiones/min por IP.
  // Store compartido (server/_core/rateLimit.ts): con REDIS_URL definida
  // el contador vive en Redis y se comparte entre instancias; sin ella,
  // se usa memoria por proceso y se registra un warning al arrancar.
  // Cada limitador necesita su propia instancia de store, con prefijo
  // distinto, para que los contadores no se mezclen.
  const rateLimitBackend = getRateLimitBackend();
  const apiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 100,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    store: createExpressRateLimitStore(rateLimitBackend, {
      keyPrefix: "api:",
    }),
    message: {
      error:
        "Demasiadas peticiones. Espera un minuto e inténtalo de nuevo.",
    },
  });

  // A6: login: 5 intentos/min por IP. El router de auth ya tiene además un
  // limitador en memoria (server/routers/auth.ts, §4.6); este es la defensa
  // perimetral a nivel HTTP, antes de llegar a tRPC.
  const loginLimiter = rateLimit({
    windowMs: 60_000,
    limit: 5,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    store: createExpressRateLimitStore(rateLimitBackend, {
      keyPrefix: "login:",
    }),
    message: {
      error:
        "Demasiados intentos de inicio de sesión. Espera un minuto e inténtalo de nuevo.",
    },
  });

  app.use("/api/trpc/auth.login", loginLimiter);
  app.use("/api/trpc", apiLimiter);

  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );

  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    // C-E8: si no existe dist/public, serveStatic lanza y el arranque falla
    // en vez de servir el código fuente con express.static(".").
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000", 10);
  if (
    !Number.isSafeInteger(preferredPort) ||
    preferredPort <= 0 ||
    preferredPort > 65535
  ) {
    throw new Error(
      `PORT no es un puerto válido: "${process.env.PORT ?? "3000"}". Define un número entre 1 y 65535.`
    );
  }
  await assertPortAvailable(preferredPort);

  const port = preferredPort;
  // La comprobación de arriba y el listen no son atómicos: si otro proceso
  // toma el puerto entre medias, listen falla y el arranque aborta en vez
  // de quedarse colgado o cambiar de puerto en silencio.
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      reject(
        new Error(
          `No se pudo escuchar en el puerto ${port}: ${error.message}`
        )
      );
    };
    server.once("error", onError);
    server.listen(port, "0.0.0.0", () => {
      server.removeListener("error", onError);
      resolve();
    });
  });

  console.log(`Server running on http://localhost:${port}/`);
  // Purga programada de sesiones revocadas caducadas (auditoría final
  // 2026-12-07, P1-5/A8): sin esto `revoked_sessions` crecía sin límite.
  // Primera purga a los 30 s, luego cada 24 h (o lo que diga
  // REVOKED_SESSION_PURGE_INTERVAL_MS). Ver server/_core/sessionCleanup.ts.
  startRevokedSessionCleanup();
  for (const lanUrl of getLanUrls(port)) {
    console.log(`LAN access available at ${lanUrl}/`);
  }
}

startServer().catch((error) => {
  console.error("[Server] No se pudo arrancar:", error);
  process.exit(1);
});
