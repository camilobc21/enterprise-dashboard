import { ArrowLeft, ShieldCheck } from "lucide-react";
import { Link } from "wouter";

/**
 * Aviso de privacidad — Ley 1581 de 2012 (Colombia).
 *
 * Página pública (sin inicio de sesión): el registro enlaza aquí desde
 * el checkbox de aceptación y el pie de la página de acceso. El texto
 * es el mismo de `docs/politica-privacidad.md`; si cambia la política,
 * hay que actualizar ambos.
 *
 * Los datos entre corchetes [ASÍ] son marcadores de posición que el
 * responsable del despliegue debe reemplazar por sus datos reales antes
 * de poner el sistema en producción o de ofrecerlo a terceros.
 */
export default function PrivacyPolicy() {
  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:py-12">
      <div className="mx-auto max-w-3xl">
        <Link
          href="/login"
          className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Volver al inicio de sesión
        </Link>

        <div className="mb-6 flex items-start gap-3">
          <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/20">
            <ShieldCheck className="h-6 w-6" />
          </span>
          <div>
            <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
              Política de privacidad y aviso de privacidad
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Enterprise Dashboard — Protección de datos personales (Ley 1581
              de 2012, Colombia). Última actualización: 7 de diciembre de
              2026 · Versión 1.0
            </p>
          </div>
        </div>

        <div className="mb-8 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
          <strong>Nota para el responsable del despliegue:</strong> este
          documento es la plantilla que exige la Ley 1581. Los datos entre
          corchetes [ASÍ] son marcadores de posición: deben reemplazarse por
          los datos reales del responsable antes de poner el sistema en
          producción o de ofrecerlo a terceros. Mientras no se reemplacen,
          la política no es válida como aviso de privacidad.
        </div>

        <div className="space-y-8 text-sm leading-7 sm:text-base">
          <section>
            <h2 className="mb-2 text-lg font-semibold">
              1. Responsable del tratamiento
            </h2>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                <strong>Responsable:</strong> [NOMBRE O RAZÓN SOCIAL DEL
                RESPONSABLE]
              </li>
              <li>
                <strong>NIT / documento:</strong> [NÚMERO DE IDENTIFICACIÓN]
              </li>
              <li>
                <strong>Domicilio:</strong> [CIUDAD, DIRECCIÓN]
              </li>
              <li>
                <strong>Correo de contacto para temas de datos personales:</strong>{" "}
                [CORREO DEL RESPONSABLE, p. ej. privacidad@ejemplo.com]
              </li>
              <li>
                <strong>Teléfono:</strong> [TELÉFONO DE CONTACTO]
              </li>
            </ul>
            <p className="mt-2">
              El responsable decide sobre la base de datos y el tratamiento
              de los datos personales recogidos a través de Enterprise
              Dashboard.
            </p>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              2. Datos personales que se tratan
            </h2>
            <p>
              Al crear una cuenta y usar el sistema se recogen únicamente los
              datos necesarios para su funcionamiento: nombre, correo
              electrónico y contraseña (solo su hash scrypt, nunca en texto
              claro), la fecha y hora de aceptación de esta política, la
              fecha del último inicio de sesión, y las métricas, registros,
              documentos, notificaciones, conversaciones de IA, dispositivos
              de red y alertas WiFi creados por el titular, además de la
              dirección IP y el agente de usuario en los registros de
              auditoría.
            </p>
            <p className="mt-2">
              <strong>No se tratan datos sensibles</strong> (salud, origen
              racial, opiniones políticas, etc., art. 5 de la Ley 1581) ni
              datos de menores de edad. El sistema no vende ni comparte datos
              personales con terceros.
            </p>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              3. Finalidades del tratamiento
            </h2>
            <p>Los datos se usan exclusivamente para:</p>
            <ol className="list-decimal space-y-1 pl-5">
              <li>
                Crear y mantener la cuenta del titular y permitirle iniciar
                sesión.
              </li>
              <li>
                Mostrar el panel de control con sus propias métricas,
                documentos, notificaciones, conversaciones y dispositivos de
                red.
              </li>
              <li>
                Registrar la actividad (auditoría) para la seguridad de la
                cuenta.
              </li>
              <li>
                Enviar al titular los escaneos de su dispositivo ESP32 al
                panel.
              </li>
              <li>
                Atender las solicitudes del titular sobre sus datos
                (consultas, reclamos, actualización, rectificación, supresión
                y revocación).
              </li>
            </ol>
            <p className="mt-2">
              No se usan para publicidad, perfilamiento ni decisiones
              automatizadas.
            </p>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              4. Derechos del titular (art. 8, Ley 1581 de 2012)
            </h2>
            <p>El titular tiene derecho a:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>Conocer, actualizar y rectificar sus datos personales.</li>
              <li>
                Solicitar prueba de la autorización otorgada para el
                tratamiento.
              </li>
              <li>Ser informado sobre el uso dado a sus datos.</li>
              <li>
                Presentar quejas ante la Superintendencia de Industria y
                Comercio (SIC) por infracciones a la Ley 1581.
              </li>
              <li>
                Revocar la autorización y solicitar la supresión de sus datos
                cuando no se respeten los principios, derechos y garantías
                constitucionales y legales.
              </li>
              <li>Acceder gratuitamente a sus datos personales.</li>
            </ul>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              5. Cómo ejercer los derechos
            </h2>
            <p>
              El titular puede ejercer sus derechos directamente en la
              aplicación, sin escribir a nadie:
            </p>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                <strong>Exportar mis datos:</strong> en{" "}
                <em>Mi cuenta → Privacidad y datos</em>, botón{" "}
                <strong>“Descargar mis datos”</strong>. Descarga un archivo
                JSON con todos sus datos personales (art. 8, lit. a).
              </li>
              <li>
                <strong>Eliminar mi cuenta y mis datos:</strong> en{" "}
                <em>Mi cuenta → Privacidad y datos</em>, botón{" "}
                <strong>“Eliminar mi cuenta”</strong>. Pide la contraseña y
                escribir <code>ELIMINAR</code> para confirmar. Borra la
                cuenta y todos los datos personales asociados en la base de
                datos, y cierra todas las sesiones (art. 8, lits. e y f).
              </li>
              <li>
                <strong>Aceptar la política (cuentas anteriores):</strong>{" "}
                las cuentas creadas antes de esta política no tienen
                consentimiento registrado; al entrar en <em>Mi cuenta</em>{" "}
                se les pide aceptarla.
              </li>
            </ul>
            <p className="mt-2">
              También puede ejercerlos por los canales del responsable
              (sección 1), por correo electrónico. Las consultas se responden
              en un máximo de <strong>10 días hábiles</strong> y los reclamos
              en un máximo de <strong>15 días hábiles</strong>, según los
              arts. 14 y 15 de la Ley 1581.
            </p>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              6. Conservación y seguridad
            </h2>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                Los datos se conservan <strong>mientras la cuenta exista</strong>{" "}
                y se eliminan con ella (ver sección 5). No hay copias de
                respaldo de datos personales de titulares eliminados: los
                respaldos de la base se rotan cada 7 días, por lo que un dato
                borrado desaparece de los respaldos en ese plazo.
              </li>
              <li>
                Las contraseñas se guardan solo como hash scrypt; nunca en
                texto claro ni en el cliente.
              </li>
              <li>
                Las sesiones duran 7 días como máximo y se pueden revocar en
                el cierre de sesión.
              </li>
              <li>
                Los archivos subidos como documentos se guardan en el
                almacenamiento configurado (S3 o local). Al eliminar la
                cuenta se borran sus metadatos de la base de datos;{" "}
                <strong>
                  los archivos físicos quedan pendientes de purga manual
                </strong>{" "}
                hasta que exista un borrado automático de archivos.
              </li>
            </ul>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              7. Encargados y transferencias
            </h2>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                <strong>
                  No hay transferencia de datos personales a terceros.
                </strong>{" "}
                Los datos se almacenan en la base de datos MySQL configurada
                por el responsable y en el almacenamiento de archivos
                configurado por él.
              </li>
              <li>
                El servicio Flask de análisis WiFi guarda los escaneos en su
                propia base de datos; esos escaneos no forman parte de la
                exportación automática y deben pedirse por los canales de la
                sección 1.
              </li>
              <li>No se transfieren datos personales a otros países.</li>
            </ul>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">
              8. Cambios a esta política
            </h2>
            <p>
              Cualquier cambio se publicará en esta misma página con su fecha
              de actualización. Si el cambio amplía las finalidades del
              tratamiento, se pedirá de nuevo el consentimiento del titular.
            </p>
          </section>

          <section>
            <h2 className="mb-2 text-lg font-semibold">9. Vigencia</h2>
            <p>
              Esta política rige desde el 7 de diciembre de 2026 y hasta que
              sea modificada o el sistema deje de tratar datos personales.
            </p>
          </section>
        </div>
      </div>
    </main>
  );
}
