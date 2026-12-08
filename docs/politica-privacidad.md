# Política de privacidad y aviso de privacidad

**Enterprise Dashboard — Protección de datos personales (Ley 1581 de 2012, Colombia)**

Última actualización: 7 de diciembre de 2026 · Versión 1.0

> **Nota para el responsable del despliegue:** este documento es la
> plantilla que exige la Ley 1581. Los datos entre corchetes
> `[ASÍ]` son marcadores de posición: **deben reemplazarse por los datos
> reales del responsable antes de poner el sistema en producción o de
> ofrecerlo a terceros**. Mientras no se reemplacen, la política no es
> válida como aviso de privacidad.

## 1. Responsable del tratamiento

- **Responsable:** [NOMBRE O RAZÓN SOCIAL DEL RESPONSABLE]
- **NIT / documento:** [NÚMERO DE IDENTIFICACIÓN]
- **Domicilio:** [CIUDAD, DIRECCIÓN]
- **Correo de contacto para temas de datos personales:** [CORREO DEL RESPONSABLE, p. ej. privacidad@ejemplo.com]
- **Teléfono:** [TELÉFONO DE CONTACTO]

El responsable decide sobre la base de datos y el tratamiento de los
datos personales recogidos a través de Enterprise Dashboard.

## 2. Datos personales que se tratan

Al crear una cuenta y usar el sistema se recogen únicamente los datos
necesarios para su funcionamiento:

| Dato | Origen | Obligatorio |
|---|---|---|
| Nombre | Registro | Sí |
| Correo electrónico | Registro | Sí |
| Contraseña (solo su hash scrypt, nunca en texto claro) | Registro | Sí |
| Fecha y hora de aceptación de esta política | Registro | Sí |
| Fecha del último inicio de sesión | Uso del sistema | No (se genera solo) |
| Métricas, registros, documentos, notificaciones, conversaciones de IA, dispositivos de red y alertas WiFi creados por el titular | Uso del sistema | No (se generan solo) |
| Dirección IP y agente de usuario en los registros de auditoría | Uso del sistema | No (se genera solo) |

**No se tratan datos sensibles** (salud, origen racial, opiniones
políticas, etc., art. 5 de la Ley 1581) ni datos de menores de edad.
El sistema no vende ni comparte datos personales con terceros.

## 3. Finalidades del tratamiento

Los datos se usan exclusivamente para:

1. Crear y mantener la cuenta del titular y permitirle iniciar sesión.
2. Mostrar el panel de control con sus propias métricas, documentos,
   notificaciones, conversaciones y dispositivos de red.
3. Registrar la actividad (auditoría) para la seguridad de la cuenta.
4. Enviar al titular los escaneos de su dispositivo ESP32 al panel.
5. Atender las solicitudes del titular sobre sus datos (consultas,
   reclamos, actualización, rectificación, supresión y revocación).

No se usan para publicidad, perfilamiento ni decisiones automatizadas.

## 4. Derechos del titular (art. 8, Ley 1581 de 2012)

El titular tiene derecho a:

- **Conocer, actualizar y rectificar** sus datos personales.
- **Solicitar prueba** de la autorización otorgada para el tratamiento.
- **Ser informado** sobre el uso dado a sus datos.
- **Presentar quejas** ante la Superintendencia de Industria y Comercio
  (SIC) por infracciones a la Ley 1581.
- **Revocar** la autorización y **solicitar la supresión** de sus datos
  cuando no se respeten los principios, derechos y garantías
  constitucionales y legales.
- **Acceder gratuitamente** a sus datos personales.

## 5. Cómo ejercer los derechos

El titular puede ejercer sus derechos directamente en la aplicación,
sin escribir a nadie:

- **Exportar mis datos:** en *Mi cuenta → Privacidad y datos*,
  botón **"Descargar mis datos"**. Descarga un archivo JSON con todos
  sus datos personales (art. 8, lit. a).
- **Eliminar mi cuenta y mis datos:** en *Mi cuenta → Privacidad y
  datos*, botón **"Eliminar mi cuenta"**. Pide la contraseña y escribir
  `ELIMINAR` para confirmar. Borra la cuenta y todos los datos
  personales asociados en la base de datos, y cierra todas las sesiones
  (art. 8, lits. e y f).
- **Aceptar la política (cuentas anteriores):** las cuentas creadas
  antes de esta política no tienen consentimiento registrado; al entrar
  en *Mi cuenta* se les pide aceptarla.

También puede ejercerlos por los canales del responsable (sección 1),
por correo electrónico. Las consultas se responden en un máximo de
**10 días hábiles** y los reclamos en un máximo de **15 días hábiles**,
según los arts. 14 y 15 de la Ley 1581.

## 6. Conservación y seguridad

- Los datos se conservan **mientras la cuenta exista** y se eliminan
  con ella (ver sección 5). No hay copias de respaldo de datos
  personales de titulares eliminados: los respaldos de la base se
  rotan cada 7 días, por lo que un dato borrado desaparece de los
  respaldos en ese plazo.
- Las contraseñas se guardan solo como hash scrypt; nunca en texto
  claro ni en el cliente.
- Las sesiones duran 7 días como máximo y se pueden revocar en el
  cierre de sesión.
- Los archivos subidos como documentos se guardan en el almacenamiento
  configurado (S3 o local). Al eliminar la cuenta se borran sus
  metadatos de la base de datos; **los archivos físicos quedan
  pendientes de purga manual** hasta que exista un borrado automático
  de archivos (limitación conocida, ver README).

## 7. Encargados y transferencias

- **No hay transferencia de datos personales a terceros.** Los datos
  se almacenan en la base de datos MySQL configurada por el
  responsable y en el almacenamiento de archivos configurado por él.
- El servicio Flask de análisis WiFi guarda los escaneos en su propia
  base de datos; esos escaneos no forman parte de la exportación
  automática y deben pedirse por los canales de la sección 1.
- No se transfieren datos personales a otros países.

## 8. Cambios a esta política

Cualquier cambio se publicará en esta misma página con su fecha de
actualización. Si el cambio amplía las finalidades del tratamiento, se
pedirá de nuevo el consentimiento del titular.

## 9. Vigencia

Esta política rige desde el 7 de diciembre de 2026 y hasta que sea
modificada o el sistema deje de tratar datos personales.
