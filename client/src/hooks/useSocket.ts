import { useEffect, useRef, useState, useCallback } from "react";
import { io, Socket } from "socket.io-client";
import { useAuth } from "@/_core/hooks/useAuth";

export interface SocketEvents {
  "notification:new": (notification: any) => void;
  "notification:broadcast": (notification: any) => void;
  "metric:updated": (metric: any) => void;
  "activity:log": (activity: any) => void;
  "chat:typing": (data: any) => void;
  "chat:message": (data: any) => void;
  "user:online": (data: any) => void;
  "user:offline": (data: any) => void;
  connected: (data: any) => void;
  pong: () => void;
}

export function useSocket() {
  const { user } = useAuth();
  const socketRef = useRef<Socket | null>(null);
  const listenersRef = useRef<Map<string, Set<Function>>>(new Map());
  const [isConnected, setIsConnected] = useState(false);

  useEffect(() => {
    if (!user) return;

    // Crear conexión Socket.io.
    // Autenticación (auditoría 2026-12-07, §4.4): el servidor verifica el JWT
    // de sesión de la cookie httpOnly y asigna la sala `user:<id>` desde ese
    // JWT. NO se envía `query: { userId }` (el servidor lo ignora y cualquiera
    // podía declarar ser cualquier usuario). `withCredentials: true` hace que
    // el navegador envíe la cookie en el handshake (imprescindible en
    // desarrollo, con el cliente en otro origen :5173).
    const socket = io(window.location.origin, {
      withCredentials: true,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      reconnectionAttempts: 5,
    });

    socketRef.current = socket;

    socket.on("connect", () => {
      console.log("[Socket.io] Connected:", socket.id);
      setIsConnected(true);
    });

    socket.on("disconnect", () => {
      console.log("[Socket.io] Disconnected");
      setIsConnected(false);
    });

    socket.on("error", (error) => {
      console.error("[Socket.io] Error:", error);
    });

    // Ping/Pong para mantener conexión
    const pingInterval = setInterval(() => {
      if (socket.connected) {
        socket.emit("ping");
      }
    }, 30000);

    return () => {
      clearInterval(pingInterval);
      socket.disconnect();
    };
  }, [user]);

  const on = useCallback(
    (event: string, callback: Function) => {
      if (!socketRef.current) return;

      socketRef.current.on(event, callback as any);

      // Guardar listener para limpieza
      if (!listenersRef.current.has(event)) {
        listenersRef.current.set(event, new Set());
      }
      listenersRef.current.get(event)!.add(callback);

      // Retornar función para desuscribirse
      return () => {
        socketRef.current?.off(event, callback as any);
        listenersRef.current.get(event)?.delete(callback);
      };
    },
    []
  );

  const emit = useCallback((event: string, data?: any) => {
    if (!socketRef.current?.connected) {
      console.warn("[Socket.io] Socket not connected, cannot emit:", event);
      return;
    }
    socketRef.current.emit(event, data);
  }, []);

  return {
    socket: socketRef.current,
    isConnected,
    on,
    emit,
  };
}
