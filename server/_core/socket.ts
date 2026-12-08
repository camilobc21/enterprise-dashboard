import { Server as SocketIOServer } from "socket.io";
import { Server as HTTPServer } from "http";
import { getSessionTokenFromCookieHeader, verifySessionToken } from "../auth/session";


// Tipos para eventos
export interface NotificationEvent {
  id: number;
  userId: number;
  title: string;
  message: string;
  type: "info" | "success" | "warning" | "error";
  isRead: boolean;
  createdAt: Date;
}

export interface MetricEvent {
  id: number;
  name: string;
  value: string;
  unit: string;
  timestamp: Date;
}

export interface UserActivityEvent {
  userId: number;
  action: string;
  resource: string;
  timestamp: Date;
}

// Mapa de usuarios conectados
const connectedUsers = new Map<string, { userId: number; socketId: string }>();

// Orígenes permitidos para Socket.IO: los mismos del dashboard que ya usa
// Flask (DASHBOARD_ORIGINS, lista separada por comas; auditoría 2026-12-07,
// §4.4 y hallazgo C2). En desarrollo, localhost del cliente Vite y del
// propio servidor. En producción SIN DASHBOARD_ORIGINS no se permite ningún
// origen cruzado (fallar cerrado): el dashboard servido desde el mismo
// origen no necesita CORS. Nunca '*' ni undefined.
function getSocketAllowedOrigins(): string[] {
  const configured = (process.env.DASHBOARD_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (configured.length > 0) return configured;
  if (process.env.NODE_ENV === "production") return [];
  return [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ];
}

export function setupSocketIO(httpServer: HTTPServer) {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: getSocketAllowedOrigins(),
      methods: ["GET", "POST"],
      credentials: true,
    },
    transports: ["websocket", "polling"],
  });

  // Middleware de autenticación (auditoría 2026-12-07, §4.4): la identidad
  // NO se toma de `query.userId` (cualquiera podía declarar ser cualquier
  // usuario). Se verifica el JWT de sesión: primero `auth.token` del
  // handshake y, si no viene, la cookie de sesión httpOnly que el navegador
  // envía con `withCredentials: true`. Sin token válido, la conexión se
  // rechaza. El `userId` de la query se ignora por completo.
  io.use(async (socket, next) => {
    try {
      const authToken = typeof socket.handshake.auth?.token === "string" ? socket.handshake.auth.token : null;
      const cookieToken = getSessionTokenFromCookieHeader(socket.handshake.headers.cookie);
      const token = authToken ?? cookieToken;
      if (!token) {
        return next(new Error("Authentication error"));
      }
      const session = await verifySessionToken(token);
      if (!session) {
        return next(new Error("Authentication error"));
      }
      socket.data.userId = session.userId;
      next();
    } catch {
      next(new Error("Authentication error"));
    }
  });

  // Conexión
  io.on("connection", (socket) => {
    const userId = socket.data.userId;
    console.log(`[Socket.io] User ${userId} connected: ${socket.id}`);

    // Registrar usuario conectado
    connectedUsers.set(socket.id, { userId, socketId: socket.id });

    // Unirse a sala de usuario
    socket.join(`user:${userId}`);

    // Evento: Usuario conectado
    socket.emit("connected", {
      socketId: socket.id,
      userId,
      timestamp: new Date(),
    });

    // Broadcast a otros usuarios
    io.emit("user:online", {
      userId,
      timestamp: new Date(),
    });

    // Desconexión
    socket.on("disconnect", () => {
      connectedUsers.delete(socket.id);
      console.log(`[Socket.io] User ${userId} disconnected: ${socket.id}`);

      io.emit("user:offline", {
        userId,
        timestamp: new Date(),
      });
    });

    // Evento: Ping (para mantener conexión viva)
    socket.on("ping", () => {
      socket.emit("pong");
    });
  });

  return io;
}

// Funciones para emitir eventos desde el backend

export function notifyUser(io: SocketIOServer, userId: number, notification: NotificationEvent) {
  io.to(`user:${userId}`).emit("notification:new", notification);
  console.log(`[Socket.io] Notification sent to user ${userId}`);
}

export function notifyAllUsers(io: SocketIOServer, notification: NotificationEvent) {
  io.emit("notification:broadcast", notification);
  console.log(`[Socket.io] Notification broadcasted to all users`);
}

export function updateMetric(io: SocketIOServer, metric: MetricEvent) {
  io.emit("metric:updated", metric);
  console.log(`[Socket.io] Metric updated: ${metric.name}`);
}

export function broadcastActivity(io: SocketIOServer, activity: UserActivityEvent) {
  io.emit("activity:log", activity);
  console.log(`[Socket.io] Activity logged: ${activity.action}`);
}

export function notifyTyping(io: SocketIOServer, userId: number, conversationId: number, isTyping: boolean) {
  io.emit("chat:typing", {
    userId,
    conversationId,
    isTyping,
    timestamp: new Date(),
  });
}

export function broadcastChatMessage(
  io: SocketIOServer,
  conversationId: number,
  message: { role: string; content: string; timestamp: Date }
) {
  io.emit("chat:message", {
    conversationId,
    ...message,
  });
}

export function getConnectedUsers() {
  return Array.from(connectedUsers.values());
}

export function getConnectedUserCount() {
  return connectedUsers.size;
}
