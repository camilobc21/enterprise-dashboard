import DashboardLayout from "@/components/DashboardLayout";
import { useAuth } from "@/_core/hooks/useAuth";
import { getLoginUrl } from "@/const";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { LineChart, Line, AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from "recharts";
import { TrendingUp, AlertTriangle, Zap, TrendingDown } from "lucide-react";
import { useState, useEffect } from "react";
import { trpc } from "@/lib/trpc";

export default function WiFiTrends() {
  const { user, loading, isAuthenticated } = useAuth();
  const [historicalData, setHistoricalData] = useState<any[]>([]);
  const [channelTrends, setChannelTrends] = useState<any[]>([]);
  const [predictions, setPredictions] = useState<any[]>([]);
  const [timeRange, setTimeRange] = useState<"24h" | "7d" | "30d">("24h");
  
  const dashboardQuery = trpc.wifi.getDashboard.useQuery(undefined, { enabled: true });
  const historyQuery = trpc.wifi.getHistory.useQuery({ timeRange }, { enabled: true });
  const predictionQuery = trpc.wifi.getPrediction.useQuery(undefined, { enabled: true });

  useEffect(() => {
    if (!loading && !isAuthenticated) {
      window.location.href = getLoginUrl();
    }
  }, [loading, isAuthenticated]);

  // Histórico real: `getHistory` ya filtra por `timeRange` en el router
  // (`server/routers/wifi.ts`) sobre el `timestamp` ISO de cada escaneo de
  // `dashboard.historico`. Se usa su resultado como fuente; el histórico
  // del dashboard solo es respaldo mientras carga. Se espera que
  // `historico` sea un array de resúmenes de escaneo con `timestamp` ISO,
  // `saturacion_general`, `ocupacion_espectral`, `perdida_paquetes` y
  // `total_redes` (todos 0–100 salvo el conteo de redes).
  useEffect(() => {
    const source = historyQuery.data ?? dashboardQuery.data?.historico;
    if (source) {
      const processed = source.map((h: any) => {
        const date = new Date(h.timestamp);
        const timestamp =
          timeRange === "24h"
            ? date.toLocaleTimeString("es-ES")
            : date.toLocaleString("es-ES", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
        return {
          timestamp,
          saturacion: h.saturacion_general || 0,
          ocupacion: h.ocupacion_espectral || 0,
          perdida: h.perdida_paquetes || 0,
          redes: h.total_redes || 0,
          tendencia: h.tendencia_ia || 0,
        };
      });
      setHistoricalData(processed);
    }
  }, [historyQuery.data, dashboardQuery.data, timeRange]);

  useEffect(() => {
    if (dashboardQuery.data?.canales) {
      const channelData = dashboardQuery.data.canales.map((c: any) => ({
        canal: `Canal ${c.canal}`,
        saturacion: c.saturacion || 0,
        ocupacion: c.ocupacion_espectral || 0,
        interferencia: c.interferencia_adyacente || 0,
        perdida: c.perdida_paquetes || 0,
        riesgo: c.riesgo_anomalia || 0,
      }));
      setChannelTrends(channelData);
    }
  }, [dashboardQuery.data?.canales]);

  useEffect(() => {
    if (predictionQuery.data) {
      setPredictions([predictionQuery.data]);
    }
  }, [predictionQuery.data]);

  const isLoading = dashboardQuery.isLoading || historyQuery.isLoading;

  if (loading) {
    return <DashboardLayout><Skeleton className="w-full h-screen" /></DashboardLayout>;
  }

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-bold flex items-center gap-2">
            <TrendingUp className="w-8 h-8" />
            Tendencias Históricas WiFi
          </h1>
          <p className="text-muted-foreground">Análisis de evolución de métricas a lo largo del tiempo</p>
        </div>

        {/* Selector de rango de tiempo */}
        <div className="flex gap-2">
          {(["24h", "7d", "30d"] as const).map((range) => (
            <Badge
              key={range}
              variant={timeRange === range ? "default" : "outline"}
              className="cursor-pointer px-3 py-1"
              onClick={() => setTimeRange(range)}
            >
              {range === "24h" ? "Últimas 24h" : range === "7d" ? "Últimos 7 días" : "Últimos 30 días"}
            </Badge>
          ))}
        </div>

        <Tabs defaultValue="saturacion" className="w-full">
          <TabsList className="grid w-full grid-cols-5">
            <TabsTrigger value="saturacion">Saturación</TabsTrigger>
            <TabsTrigger value="ocupacion">Ocupación</TabsTrigger>
            <TabsTrigger value="canales">Canales</TabsTrigger>
            <TabsTrigger value="predicciones">Estimaciones</TabsTrigger>
            <TabsTrigger value="alertas">Alertas</TabsTrigger>
          </TabsList>

          {/* TAB: SATURACIÓN */}
          <TabsContent value="saturacion" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Evolución de Saturación General</CardTitle>
                <CardDescription>Porcentaje de saturación a lo largo del tiempo (estimación por fórmula a partir de la densidad de redes)</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <Skeleton className="w-full h-[400px]" />
                ) : (
                  <ResponsiveContainer width="100%" height={400}>
                    <AreaChart data={historicalData}>
                      <defs>
                        <linearGradient id="colorSaturacion" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#ef4444" stopOpacity={0.8} />
                          <stop offset="95%" stopColor="#ef4444" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="timestamp" />
                      <YAxis domain={[0, 100]} />
                      <Tooltip formatter={(value) => `${value}%`} />
                      <Area
                        type="monotone"
                        dataKey="saturacion"
                        stroke="#ef4444"
                        fillOpacity={1}
                        fill="url(#colorSaturacion)"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB: OCUPACIÓN */}
          <TabsContent value="ocupacion" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Evolución de Ocupación Espectral</CardTitle>
                <CardDescription>Porcentaje de ocupación espectral (estimación por fórmula a partir de la densidad de redes)</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <Skeleton className="w-full h-[400px]" />
                ) : (
                  <ResponsiveContainer width="100%" height={400}>
                    <LineChart data={historicalData}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="timestamp" />
                      <YAxis domain={[0, 100]} />
                      <Tooltip formatter={(value) => `${value}%`} />
                      <Legend />
                      <Line
                        type="monotone"
                        dataKey="ocupacion"
                        stroke="#3b82f6"
                        dot={false}
                        name="Ocupación Espectral"
                      />
                    </LineChart>
                  </ResponsiveContainer>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB: CANALES */}
          <TabsContent value="canales" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Comparativa de Canales</CardTitle>
                <CardDescription>Saturación, ocupación e interferencia por canal (estimaciones por fórmula a partir de la densidad de redes)</CardDescription>
              </CardHeader>
              <CardContent>
                {isLoading ? (
                  <Skeleton className="w-full h-[400px]" />
                ) : (
                  <ResponsiveContainer width="100%" height={400}>
                    <BarChart data={channelTrends}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="canal" />
                      <YAxis domain={[0, 100]} />
                      <Tooltip formatter={(value) => `${value}%`} />
                      <Legend />
                      <Bar dataKey="saturacion" fill="#ef4444" name="Saturación" />
                      <Bar dataKey="ocupacion" fill="#3b82f6" name="Ocupación" />
                      <Bar dataKey="interferencia" fill="#f97316" name="Interferencia" />
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB: ESTIMACIONES */}
          <TabsContent value="predicciones" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Estimaciones de tendencias</CardTitle>
                <CardDescription>Estimación del canal óptimo a partir de los escaneos recientes (una fórmula, no un modelo de IA). Flask envía: canal_predicho, confianza, score_espectral, tipo y detalle.</CardDescription>
              </CardHeader>
              <CardContent>
                {predictionQuery.isLoading ? (
                  <Skeleton className="w-full h-[400px]" />
                ) : predictions.length > 0 ? (
                  <div className="space-y-4">
                    <div className="grid grid-cols-3 gap-4">
                      <div className="p-4 border rounded-lg bg-green-50">
                        <p className="text-sm text-muted-foreground">Canal óptimo estimado</p>
                        <p className="text-2xl font-bold text-green-600">{predictions[0]?.canal_predicho != null ? `Canal ${predictions[0].canal_predicho}` : "—"}</p>
                        <p className="text-xs text-muted-foreground mt-1">Menor densidad de redes (estimación)</p>
                      </div>
                      <div className="p-4 border rounded-lg bg-blue-50">
                        <p className="text-sm text-muted-foreground">Confianza de la estimación</p>
                        <p className="text-2xl font-bold text-blue-600">{predictions[0]?.confianza != null ? `${Math.round(predictions[0].confianza * 100)}%` : "—"}</p>
                        <p className="text-xs text-muted-foreground mt-1">Crece con la muestra observada (estimación)</p>
                      </div>
                      <div className="p-4 border rounded-lg bg-amber-50">
                        <p className="text-sm text-muted-foreground">Score espectral</p>
                        <p className="text-2xl font-bold text-amber-600">{predictions[0]?.score_espectral != null ? `${Math.round(predictions[0].score_espectral)} / 100` : "—"}</p>
                        <p className="text-xs text-muted-foreground mt-1">Tipo: {predictions[0]?.tipo || "estimación"}</p>
                      </div>
                    </div>
                    <div className="p-4 border rounded-lg bg-muted/50">
                      <p className="text-sm font-semibold mb-2">Análisis de la estimación</p>
                      <p className="text-sm text-muted-foreground">{predictions[0]?.detalle || "Analizando patrones de red..."}</p>
                    </div>
                  </div>
                ) : (
                  <div className="text-center py-8 text-muted-foreground">
                    <TrendingDown className="h-8 w-8 mx-auto mb-2 opacity-50" />
                    <p>Sin datos de estimación disponibles</p>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB: ALERTAS — alertas reales que devuelve Flask en el campo
              `alertas` del dashboard (severidad "critical"/"warning"), no
              umbrales re-derivados en el cliente. Corresponden al último
              escaneo; Flask no incluye fecha por alerta, así que se muestra
              la fecha del último escaneo. */}
          <TabsContent value="alertas" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Alertas del último escaneo</CardTitle>
                <CardDescription>
                  Alertas generadas por Flask a partir de la densidad de redes por canal
                  {dashboardQuery.data?.ultimo_escaneo?.timestamp
                    ? ` · último escaneo: ${new Date(dashboardQuery.data.ultimo_escaneo.timestamp).toLocaleString("es-ES")}`
                    : ""}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {dashboardQuery.isLoading ? (
                  <Skeleton className="w-full h-[200px]" />
                ) : dashboardQuery.data?.alertas && dashboardQuery.data.alertas.length > 0 ? (
                  dashboardQuery.data.alertas.map((alert: any, idx: number) => {
                    const isCritical = alert.severidad === "critical";
                    return (
                      <div
                        key={idx}
                        className={`flex items-start gap-3 p-3 border rounded-lg ${
                          isCritical ? "bg-red-50 dark:bg-red-900/20" : "bg-amber-50 dark:bg-amber-900/20"
                        }`}
                      >
                        <AlertTriangle className={`w-5 h-5 mt-0.5 ${isCritical ? "text-red-500" : "text-amber-500"}`} />
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={isCritical ? "destructive" : "secondary"} className="text-xs">
                              {isCritical ? "ALTA" : "MEDIA"}
                            </Badge>
                            <p className="font-semibold text-sm">
                              {alert.tipo}{alert.canal != null ? ` · Canal ${alert.canal}` : ""}
                            </p>
                          </div>
                          <p className="text-sm text-muted-foreground mt-1">{alert.descripcion}</p>
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <div className="text-center py-8 text-muted-foreground">
                    <p>Sin alertas en el último escaneo</p>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        {/* Estadísticas Generales */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Saturación Promedio</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                {historicalData.length > 0
                  ? `${(
                      historicalData.reduce((sum, d) => sum + d.saturacion, 0) / historicalData.length
                    ).toFixed(1)}%`
                  : "—"}
              </div>
              <p className="text-xs text-muted-foreground">Estimación por fórmula</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Ocupación Promedio</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                {historicalData.length > 0
                  ? `${(
                      historicalData.reduce((sum, d) => sum + d.ocupacion, 0) / historicalData.length
                    ).toFixed(1)}%`
                  : "—"}
              </div>
              <p className="text-xs text-muted-foreground">Estimación por fórmula</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Pérdida Promedio</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                {historicalData.length > 0
                  ? `${(
                      historicalData.reduce((sum, d) => sum + d.perdida, 0) / historicalData.length
                    ).toFixed(1)}%`
                  : "—"}
              </div>
              <p className="text-xs text-muted-foreground">Estimación por fórmula</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Redes Promedio</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold">
                {historicalData.length > 0
                  ? (
                      historicalData.reduce((sum, d) => sum + d.redes, 0) / historicalData.length
                    ).toFixed(0)
                  : "—"}
              </div>
              <p className="text-xs text-muted-foreground">Medido: redes vistas en los escaneos</p>
            </CardContent>
          </Card>
        </div>
      </div>
    </DashboardLayout>
  );
}
