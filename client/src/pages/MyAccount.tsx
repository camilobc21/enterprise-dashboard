import { useAuth } from "@/_core/hooks/useAuth";
import { getLoginUrl } from "@/const";
import DashboardLayout from "@/components/DashboardLayout";
import { trpc } from "@/lib/trpc";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AlertTriangle, CheckCircle2, Download, ShieldCheck, Trash2, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { toast } from "sonner";

/**
 * Mi cuenta — datos del titular y derechos Ley 1581 de 2012 (Colombia).
 *
 * - Estado del consentimiento (art. 9): fecha de aceptación de la
 *   política; las cuentas creadas antes de la política pueden aceptarla
 *   aquí (`privacy.acceptPolicy`).
 * - Exportar mis datos (art. 8, lit. a): descarga un JSON con todos los
 *   datos personales del titular (`privacy.exportMyData`).
 * - Eliminar mi cuenta (art. 8, lits. e y f): pide la contraseña y
 *   escribir ELIMINAR; borra la cuenta y sus datos y cierra la sesión
 *   (`privacy.deleteMyAccount`).
 */
export default function MyAccount() {
  const { user, loading, isAuthenticated } = useAuth();
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();

  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");

  const exportQuery = trpc.privacy.exportMyData.useQuery(undefined, {
    enabled: false,
    retry: false,
  });
  const acceptPolicy = trpc.privacy.acceptPolicy.useMutation({
    onSuccess: async () => {
      toast.success("Política de privacidad aceptada.");
      await utils.auth.me.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const deleteAccount = trpc.privacy.deleteMyAccount.useMutation({
    onSuccess: () => {
      toast.success("Tu cuenta y tus datos fueron eliminados.");
      navigate("/login");
    },
    onError: (error) => toast.error(error.message),
  });

  useEffect(() => {
    if (!loading && !isAuthenticated) {
      window.location.href = getLoginUrl();
    }
  }, [loading, isAuthenticated]);

  async function handleExport() {
    const result = await exportQuery.refetch();
    if (!result.data) {
      toast.error("No se pudieron exportar tus datos. Inténtalo de nuevo.");
      return;
    }
    const blob = new Blob([JSON.stringify(result.data, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `mis-datos-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    toast.success("Tus datos se descargaron como JSON.");
  }

  async function handleDelete() {
    if (!password || confirmation !== "ELIMINAR") return;
    await deleteAccount.mutateAsync({ password, confirmation: "ELIMINAR" });
  }

  const consentDate = user?.privacyPolicyAcceptedAt
    ? new Date(user.privacyPolicyAcceptedAt)
    : null;
  const canDelete = password.length > 0 && confirmation === "ELIMINAR";

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-3xl space-y-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Mi cuenta</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Tus datos y tus derechos como titular (Ley 1581 de 2012).
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <UserRound className="h-5 w-5" />
              Datos de la cuenta
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p>
              <span className="font-medium">Nombre:</span> {user?.name ?? "—"}
            </p>
            <p>
              <span className="font-medium">Correo:</span> {user?.email ?? "—"}
            </p>
            <p className="flex items-center gap-2">
              <span className="font-medium">Rol:</span>
              <Badge variant={user?.role === "admin" ? "default" : "secondary"}>
                {user?.role ?? "—"}
              </Badge>
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5" />
              Privacidad y datos
            </CardTitle>
            <CardDescription>
              Derechos del titular (art. 8, Ley 1581 de 2012). Lee la{" "}
              <Link href="/privacidad" className="font-medium text-primary underline">
                política de privacidad
              </Link>
              .
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {consentDate ? (
              <Alert>
                <CheckCircle2 className="h-4 w-4" />
                <AlertTitle>Consentimiento registrado</AlertTitle>
                <AlertDescription>
                  Aceptaste la política de privacidad el{" "}
                  {consentDate.toLocaleDateString("es-CO", {
                    day: "numeric",
                    month: "long",
                    year: "numeric",
                  })}
                  .
                </AlertDescription>
              </Alert>
            ) : (
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertTitle>Sin consentimiento registrado</AlertTitle>
                <AlertDescription>
                  Tu cuenta se creó antes de la política de privacidad y no
                  tiene registrada la fecha de aceptación. Acéptala para
                  dejar constancia de tu consentimiento (art. 9).
                </AlertDescription>
                <Button
                  className="mt-3"
                  onClick={() => acceptPolicy.mutate()}
                  disabled={acceptPolicy.isPending}
                >
                  {acceptPolicy.isPending
                    ? "Registrando…"
                    : "Aceptar la política de privacidad"}
                </Button>
              </Alert>
            )}

            <div className="space-y-2">
              <h3 className="font-medium">Exportar mis datos</h3>
              <p className="text-sm text-muted-foreground">
                Descarga un archivo JSON con todos tus datos personales:
                cuenta, métricas, registros, notificaciones, documentos,
                conversaciones y dispositivos. Los escaneos WiFi del servicio
                Flask no están incluidos: se guardan en su propia base de
                datos y deben pedirse al responsable (ver la política).
              </p>
              <Button
                variant="outline"
                onClick={handleExport}
                disabled={exportQuery.isFetching}
              >
                <Download className="mr-2 h-4 w-4" />
                {exportQuery.isFetching
                  ? "Preparando descarga…"
                  : "Descargar mis datos (JSON)"}
              </Button>
            </div>

            <div className="space-y-3 rounded-lg border border-destructive/30 p-4">
              <h3 className="flex items-center gap-2 font-medium text-destructive">
                <Trash2 className="h-4 w-4" />
                Eliminar mi cuenta
              </h3>
              <p className="text-sm text-muted-foreground">
                Borra tu cuenta y todos tus datos personales de la base de
                datos, y cierra todas tus sesiones. Esta acción no se puede
                deshacer. Los archivos físicos de tus documentos quedan
                pendientes de purga manual (ver la política, sección 6). Si
                eres el único administrador, primero debes designar otro
                administrador.
              </p>
              <div className="space-y-2">
                <Label htmlFor="delete-password">Contraseña</Label>
                <Input
                  id="delete-password"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="Tu contraseña actual"
                  autoComplete="current-password"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="delete-confirmation">
                  Escribe ELIMINAR para confirmar
                </Label>
                <Input
                  id="delete-confirmation"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  placeholder="ELIMINAR"
                  autoComplete="off"
                />
              </div>
              <Button
                variant="destructive"
                onClick={handleDelete}
                disabled={!canDelete || deleteAccount.isPending}
              >
                {deleteAccount.isPending
                  ? "Eliminando…"
                  : "Eliminar mi cuenta y mis datos"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
