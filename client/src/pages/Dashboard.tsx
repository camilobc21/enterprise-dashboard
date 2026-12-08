import { useAuth } from "@/_core/hooks/useAuth";
import { getLoginUrl } from "@/const";
import { useLocation } from "wouter";
import { useEffect, useState } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import { trpc } from "@/lib/trpc";
import { useSocketContext } from "@/contexts/SocketContext";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { AlertCircle } from "lucide-react";

export default function Dashboard() {
  const { user, loading, isAuthenticated } = useAuth();
  const [, navigate] = useLocation();
  const { isConnected, on } = useSocketContext();
  const metricsQuery = trpc.dashboard.getMetrics.useQuery();
  const notificationsQuery = trpc.notifications.getUnread.useQuery();
  const [liveNotifications, setLiveNotifications] = useState<any[]>([]);

  useEffect(() => {
    if (!loading && !isAuthenticated) {
      window.location.href = getLoginUrl();
    }
  }, [loading, isAuthenticated]);

  // Escuchar notificaciones en tiempo real
  useEffect(() => {
    const unsubscribe = on("notification:new", (notification: any) => {
      setLiveNotifications((prev) => [notification, ...prev].slice(0, 5));
    });
    return () => unsubscribe?.();
  }, [on]);

  // Actualizar datos iniciales
  useEffect(() => {
    if (notificationsQuery.data) {
      setLiveNotifications(notificationsQuery.data);
    }
  }, [notificationsQuery.data]);

  if (loading) {
    return (
      <DashboardLayout>
        <div className="space-y-4">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </DashboardLayout>
    );
  }

  const metrics = metricsQuery.data ?? [];

  return (
    <DashboardLayout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">Bienvenido, {user?.name || "Usuario"}</h1>
            <p className="text-muted-foreground mt-2">Resumen de actividad y métricas clave del sistema</p>
          </div>
          {isConnected && (
            <div className="flex items-center gap-2 px-3 py-1 rounded-full bg-green-100 text-green-700 text-sm">
              <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse" />
              En Vivo
            </div>
          )}
        </div>

        {/* Métricas del usuario: solo datos reales de dashboard.getMetrics.
            Sin métricas registradas se muestra un estado vacío honesto,
            nunca cifras inventadas ni gráficos con datos de ejemplo. */}
        {metricsQuery.isError ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertCircle className="h-5 w-5 text-red-500" />
                No se pudieron cargar las métricas
              </CardTitle>
              <CardDescription>
                Hubo un error al consultar tus métricas. Inténtalo de nuevo más tarde.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : metricsQuery.isLoading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <Skeleton className="h-28 w-full" />
            <Skeleton className="h-28 w-full" />
            <Skeleton className="h-28 w-full" />
            <Skeleton className="h-28 w-full" />
          </div>
        ) : metrics.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {metrics.map((metric) => (
              <Card key={metric.id}>
                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                  <CardTitle className="text-sm font-medium">
                    {metric.label || metric.metricName}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="text-2xl font-bold">{metric.value ?? "—"}</div>
                  {metric.description && (
                    <p className="text-xs text-muted-foreground">{metric.description}</p>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>Sin datos todavía</CardTitle>
              <CardDescription>
                Aún no hay métricas registradas para tu cuenta. Cuando se registren
                métricas aparecerán aquí; mientras tanto no se muestra ningún gráfico
                ni cifra de ejemplo.
              </CardDescription>
            </CardHeader>
          </Card>
        )}

        {liveNotifications && liveNotifications.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>Notificaciones en Tiempo Real</CardTitle>
              <CardDescription>{isConnected ? "Conectado - Recibiendo actualizaciones en vivo" : "Desconectado"}</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {liveNotifications.slice(0, 5).map((notification) => (
                  <div key={notification.id} className="flex items-start gap-4 pb-4 border-b last:border-b-0">
                    <div className={`w-2 h-2 rounded-full mt-2 ${
                      notification.type === "error" ? "bg-red-500" :
                      notification.type === "success" ? "bg-green-500" :
                      notification.type === "warning" ? "bg-yellow-500" :
                      "bg-blue-500"
                    }`} />
                    <div className="flex-1">
                      <p className="font-medium">{notification.title}</p>
                      <p className="text-sm text-muted-foreground">{notification.message}</p>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </DashboardLayout>
  );
}
