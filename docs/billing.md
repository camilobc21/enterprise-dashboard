# Facturación — esqueleto (sin cobro real, 2026-12-07)

> **Aviso honesto: el cobro NO está implementado.** No hay Stripe, no hay
> ninguna pasarela de pago, no hay suscripciones, no hay webhooks ni
> facturas. Este documento y la tabla `plans` son solo el esqueleto sobre
> el que se construiría la facturación. Nada en el código cobra a nadie.

## Planes (catálogo, tabla `plans`)

| Plan | Precio mensual | Límites (`plans.limits`) | Estado |
|---|---|---|---|
| Personal (`personal`) | 0 COP (gratis) | 1 usuario, 20 dispositivos | Activo |
| Pro (`pro`) | **Por definir** (`priceMonthlyCents = NULL`) | 10 usuarios, 200 dispositivos | Activo |

- Los planes se siembran en la migración 0009 (`drizzle/0009_multitenant.sql`).
- `organizations.planSlug` referencia `plans.slug`. El tenant por defecto
  usa el plan `personal`.
- **Los límites no se aplican:** están guardados como JSON, pero ningún
  código los comprueba. Un tenant Personal puede hoy tener 100 usuarios y
  1.000 dispositivos sin que nada lo impida. Ver "Qué falta" en
  `docs/multitenant.md`.
- El precio del plan Pro no está definido: hay que decidir moneda, precio
  y periodicidad antes de vender nada. `priceMonthlyCents = NULL`
  significa exactamente eso: "por definir", no "gratis".

## Qué NO existe (no buscarlo en el código)

- Ninguna dependencia de Stripe, Paddle, Mercado Pago ni otra pasarela
  (revisar `package.json` y `requirements.txt`: no están).
- Ningún endpoint de checkout, suscripción, webhook ni facturación.
- Ningún campo de tarjeta, cliente de Stripe (`customerId`) ni `subscriptionId`
  en ninguna tabla.
- Ninguna UI de "cambiar de plan" ni de "pagar".
- Ningún correo de cobro ni de renovación.

Si alguien afirma que el sistema ya cobra, es falso: lo único que existe
es la tabla `plans` con dos filas y este documento.

## Qué haría falta para facturar de verdad (1–2 semanas)

1. **Decidir pasarela y precio:** Stripe (recomendado si se vende fuera
   de Colombia) o Mercado Pago / Wompi / Bold (si se cobra en COP a
   clientes colombianos). Definir el precio mensual del plan Pro y si hay
   prueba gratuita.
2. **Tablas nuevas:** `subscriptions` (`tenantId`, `planSlug`, estado,
   `externalCustomerId`, `externalSubscriptionId`, `currentPeriodEnd`) y
   `invoices` (historial de facturas). Nunca guardar datos de tarjetas en
   la base propia: eso lo guarda la pasarela.
3. **Checkout + webhook:** endpoint que crea la sesión de pago con la
   pasarela y webhook que actualiza `organizations.planSlug` y
   `subscriptions` al confirmarse el pago (con verificación de firma del
   webhook; sin ella, cualquiera podría activar el plan Pro con una
   petición falsa).
4. **Cambio y cancelación de plan:** endpoints + UI para subir/bajar de
   plan, con prorrateo según la pasarela.
5. **Aplicar los límites del plan:** comprobar `plans.limits` al registrar
   usuarios y al insertar dispositivos; devolver 403 con mensaje claro
   cuando se supera el plan, y ofrecer el cambio a Pro.
6. **Facturación electrónica (Colombia):** si se vende a empresas
   colombianas, la DIAN exige factura electrónica; eso es un proveedor
   aparte (p. ej. a través de la pasarela o de un facturador) y no está
   en este alcance.
7. **Pruebas:** suscripción de prueba en modo sandbox de la pasarela,
   webhook de renovación y de impago, y cancelación.

## Dependencias legales/comerciales

- La facturación real no tiene sentido sin la Ley 1581 (política de
  privacidad, consentimiento y borrado/exportación del titular), también
  pendiente. Cobrar sin eso expone a sanciones en Colombia.
- Antes de vender, definir también: términos del servicio, política de
  reembolso y soporte.
