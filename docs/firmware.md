# Firmware ESP32 — registro de compilación y cambios

## 1. Resumen (2026-12-07)

| Punto | Estado |
|---|---|
| Compila | **Sí** — `arduino-cli compile --fqbn esp32:esp32:esp32`, salida 0, **cero warnings** (incluso con `--warnings all`) |
| ArduinoJson | **Migrado a 7.4.3** (`JsonDocument`; `to<JsonArray>()` / `add<JsonObject>()`). Ya no compila con ArduinoJson 6 |
| OTA | **Implementada** (ArduinoOTA), desactivada por defecto hasta poner contraseña en `OTA_PASSWORD` |
| Mediciones reales (bloque D, 2026-12-08) | **Implementadas y compiladas** (ping al gateway, escucha promiscua del canal actual, throughput de subida del POST anterior); **sin probar en hardware** (ver §6, puntos 6–8) |
| Probado en hardware | **No** — sin ESP32 físico en este entorno; pendiente cargar y probar (ver §6) |

## 2. Toolchain verificado

| Componente | Versión | Origen |
|---|---|---|
| arduino-cli | 1.6.0 (commit 50a0e80da, 2026-11-10) | `downloads.arduino.cc` |
| Núcleo ESP32 (esp32:esp32) | **3.3.13** (ESP-IDF 5.5) | índice Espressif + `github.com/espressif/arduino-esp32` |
| ArduinoJson | **7.4.3** | índice de librerías Arduino |
| ArduinoOTA | incluida en el núcleo 3.3.13 | — |
| Placa | ESP32 Dev Module — FQBN `esp32:esp32:esp32` | la que indica `ESP32_WIFI_SETUP.md` §1 |

Reproducir la compilación:

```bash
arduino-cli compile --fqbn esp32:esp32:esp32 esp32_wifi_dashboard.ino
```

Con warnings visibles: añadir `--warnings all`.

## 3. Resultados de compilación

### 3.1 Original (línea base, código sin tocar, librería ArduinoJson 7.4.3)

```
Sketch uses 1067272 bytes (81%) of program storage space. Maximum is 1310720 bytes.
Global variables use 49656 bytes (15%) of dynamic memory, leaving 278024 bytes for local variables. Maximum is 327680 bytes.
```

El original ya compilaba con ArduinoJson 7.4.3 porque `DynamicJsonDocument`
sigue existiendo en v7 como alias obsoleto (`compatibility.hpp`, marcado
`ARDUINOJSON_DEPRECATED("use JsonDocument instead")`). No emitió warnings con
el nivel por defecto, pero el alias puede desaparecer en una versión futura.

### 3.2 Final (migrado + OTA + corrección del warning de formato)

```
Sketch uses 1128495 bytes (86%) of program storage space. Maximum is 1310720 bytes.
Global variables use 54300 bytes (16%) of dynamic memory, leaving 273380 bytes for local variables. Maximum is 327680 bytes.
```

- Binario: `esp32_wifi_dashboard.ino.bin`, 1.128.640 bytes,
  SHA-256 `515a3ade4420df7a9a972fbb249e9b1ae65f46ff1712f6c4985fb356e6355881`.
- Imagen flash completa: `esp32_wifi_dashboard.ino.merged.bin`, 4.194.304 bytes.
- Delta frente a la línea base: **+61.223 bytes de flash (+5,7%)** y
  **+4.644 bytes de RAM**, casi todo por ArduinoOTA + ESPmDNS + Update.
  Sigue cabiendo en la partición de aplicación (86% de 1.310.720 bytes).

### 3.3 Warning corregido (preexistente, no de la migración)

`makeDeviceId()` usaba `"%04X%08X"` con un `uint32_t`, que en ESP32 es
`unsigned long`, no `unsigned int` (`-Wformat`). Corregido a `"%04X%08lX"`.
La compilación final con `--warnings all` no muestra ningún warning.

### 3.4 Mediciones reales (bloque D, 2026-12-08)

Mismo toolchain y mismo comando de §2 (con `--warnings all`):

```
Sketch uses 1137127 bytes (86%) of program storage space. Maximum is 1310720 bytes.
Global variables use 54324 bytes (16%) of dynamic memory, leaving 273356 bytes for local variables. Maximum is 327680 bytes.
```

- Binario: `esp32_wifi_dashboard.ino.bin`, 1.137.280 bytes,
  SHA-256 `41ce7f6206bc2a721dbd40a7e5cd6e00e6fb808c594a96df1f28df9ad99703dc`.
- Delta frente a §3.2: **+8.632 bytes de flash (+0,8%)** y **+24 bytes
  de RAM** (ping nativo `esp_ping`, escucha promiscua, throughput del
  POST). Sigue en el 86% de la partición de aplicación: la OTA sigue
  cabiendo.
- Cero errores y cero warnings, también con `--warnings all`.
- Dos detalles del núcleo 3.3.13 que el código tuvo que respetar (no son
  errores del código, son la API real de este núcleo):
  - `<esp_ping.h>` es la API antigua de lwIP, no las sesiones `esp_ping`.
    La API de sesiones está en `<ping/ping_sock.h>`, y crear la sesión
    **no** la arranca: hay que llamar a `esp_ping_start()`. El RTT de
    cada eco es el perfil `ESP_PING_PROF_TIMEGAP` (`DURATION` es el
    tiempo de toda la sesión, no el RTT).
  - El enum de velocidades PHY se llama `WIFI_PHY_RATE_5M_L` (no
    `5M5_L`) y tiene variantes de preámbulo corto (`2M_S`, `5M_S`,
    `11M_S`). Además, `rx_ctrl.rate` solo vale para tramas no-HT: en
    tramas HT (11n) la velocidad sale de `rx_ctrl.mcs`/`sgi`/`cwb`.
- Detalle de C++: los contadores `volatile` se actualizan con asignación
  (`x = x + 1`) en vez de `++`, porque el `++` sobre `volatile` está
  obsoleto en C++20 y daba warning con `--warnings all`.

## 4. Migración ArduinoJson 6 → 7 (auditoría I3 — cerrada)

| Antes (v6) | Después (v7) |
|---|---|
| `DynamicJsonDocument payload(32768);` | `JsonDocument payload;` |
| `payload.createNestedArray("networks")` | `payload["networks"].to<JsonArray>()` |
| `networks.createNestedObject()` | `networks.add<JsonObject>()` |

- `JsonDocument` crece según el uso real en vez de reservar 32 KB fijos:
  menos fragmentación de RAM que el `DynamicJsonDocument(32768)`.
- `createNestedArray`/`createNestedObject` todavía existen en 7.4.3, pero se
  sustituyeron por sus equivalentes de v7, que son la API documentada.
- El resto del código no cambia: la asignación por `payload["clave"] = ...`
  y `serializeJson()` son iguales en v6 y v7. El JSON enviado al Flask es
  idéntico (mismas claves, mismo formato).
- El TODO de migración que había en `sendScanToFlask()` se eliminó.
- Requisito nuevo: **ArduinoJson >= 7.0.0**. Con la v6 instalada el
  `.ino` ya no compila (`JsonDocument` no existe en v6).

## 5. OTA (auditoría A10 — implementada)

- Librería `ArduinoOTA`, incluida en el núcleo ESP32 (sin instalación aparte).
- `initOta()` se llama tras la primera conexión WiFi, junto a `startNtpSync()`.
- `ArduinoOTA.handle()` se llama en cada `loop()` cuando hay WiFi.
- Durante una actualización (`otaUpdating == true`) no se escanea ni se envía.
- El watchdog se alimenta en `onStart` y en cada `onProgress`, para que la
  escritura flash (lenta) no provoque un reinicio a mitad de la OTA.
- `onStart`/`onEnd`/`onProgress`/`onError` registran el progreso por Serial.
- Hostname de red: `OTA_HOSTNAME` si se pone, si no el ID del dispositivo
  (`esp32-XXXXXXXXXXXX`).

### Seguridad: desactivada por defecto

`OTA_PASSWORD` viene en `CAMBIA_LA_CLAVE_OTA`. Mientras siga en ese valor (o
vacía), `initOta()` **no inicia la OTA** y el comportamiento es idéntico al
de antes. Sin contraseña, cualquiera en la red local podría reprogramar el
ESP32, así que la OTA exige contraseña. Ver `ESP32_WIFI_SETUP.md` §9 para
activarla y usarla. La primera carga siempre es por USB.

### Límite de tamaño

El programa ocupa el 86% de una partición de aplicación. El esquema de
particiones por defecto ya trae dos particiones de aplicación (imprescindible
para OTA); no usar `huge_app` (una sola partición, sin OTA). Si el programa
crece por encima del 100% de la partición, la OTA dejará de caber.

## 6. Qué quedó sin verificar (hardware real)

1. **Cargar el binario en un ESP32 físico y comprobar el arranque**: que el
   watchdog (30 s) no reinicie el equipo durante escaneos, POST lentos o
   una OTA. El comentario de `initWatchdog()` advierte que el núcleo
   Arduino puede dejar el timeout en sus 5 s por defecto.
2. **Un escaneo real llegando a Flask** (`POST /api/scan` → 201) con el
   JSON de `JsonDocument`, y que el dashboard lo muestre.
3. **Una actualización OTA real**: activar `OTA_PASSWORD`, cargar por USB,
   ver el puerto de red en Arduino IDE y actualizar por WiFi.
4. **NTP en red real**: `timestamp_epoch` / `timestamp_iso` presentes en
   el JSON tras sincronizar con `pool.ntp.org`.
5. **Reconexión WiFi real**: desconectar el punto de acceso y comprobar el
   backoff 5 s → 15 s → 30 s sin bloqueos.
6. **Ping real (bloque D)**: con el ESP32 conectado, comprobar por Serial
   `Ping a <gateway>: 4/4 respuestas` y que el JSON lleve `latencia_ms`
   (un número pequeño, típico < 5 ms en LAN) y `perdida_paquetes_medida`
   en 0. Si el router no responde a ICMP, la pérdida saldrá 100% y
   `latencia_ms` será `null`: eso es una medida válida, no un fallo del
   firmware (algunos routers bloquean ICMP).
7. **Escucha promiscua real (bloque D)**: comprobar por Serial
   `Escucha: canal N: X paquetes, Y bytes, Z us de aire` con X > 0 en
   una red con tráfico, que `ocupacion_canal_pct` esté entre 0 y 100, y
   —lo más importante— que el ESP32 **siga conectado al AP después de
   la escucha** y el POST llegue a Flask. Si el POST falla siempre tras
   la escucha, el modo promiscuo está tumbando la conexión: el ciclo se
   descarta solo (ver §8) pero no llegaría ningún escaneo, y habría que
   acortar la ventana o mover la escucha a antes de conectar.
8. **Throughput de subida real (bloque D)**: el primer escaneo lleva
   `throughput_subida_kbps: null`; a partir del segundo debe llevar un
   número (> 0). Es el POST anterior: si los POST fallan, seguirá en
   `null`.

## 7. Notas del entorno de compilación (este sandbox)

- `arduino-cli` no pudo descargar nada directamente: el proxy de salida
  rompe su TLS (`tls: first record does not look like a TLS handshake`),
  mientras `curl` sí funciona con el mismo proxy. El núcleo, las
  herramientas y las librerías se descargaron con `curl` y se instalaron a
  mano en el directorio de datos de `arduino-cli`, verificando el SHA-256
  de cada archivo contra su índice. El script usado está en
  `tools/manual-install-esp32.py` (entrega, fuera del repo).
- La copia de trabajo no estuvo en `/tmp/firmware-work` como pedía el
  protocolo: `/tmp` es un tmpfs de 512 MB que estaba al 100% (otros
  agentes lo llenaron) y ni siquiera cabía una copia del repo con
  `node_modules`. Se trabajó en `workspace/work/enterprise-10/firmware-work/`
  con solo el `.ino` y la doc; el clon compartido no se tocó.
- Durante la compilación aparecieron errores intermitentes
  `Operation not permitted` al escribir archivos nuevos; reintentando, la
  misma compilación terminó bien (salida 0, binario generado). No es un
  problema del código: los archivos de prueba en el mismo directorio se
  escribían bien entre intentos.

## 8. Mediciones reales (bloque D, 2026-12-08)

Resumen; la especificación exacta de campos está en
`docs/mediciones-reales.md`.

### 8.1 Qué se mide en cada ciclo (antes del escaneo)

| Medida | Cómo | Dónde va |
|---|---|---|
| Latencia al gateway | 4 ecos ICMP (`esp_ping`, API nativa, sin librerías externas), 500 ms entre ecos, 1 s de timeout por eco | `latencia_ms` (media de las respuestas, ms), `pings_enviados`, `pings_respondidos` |
| Pérdida real de paquetes | Ecos sin respuesta / ecos enviados | `perdida_paquetes_medida` (%) |
| Tráfico del canal actual | 4 s en modo promiscuo (`esp_wifi_set_promiscuous_rx_cb`): paquetes, bytes y tiempo de aire estimado por velocidad PHY de cada trama | `paquetes_por_canal`, `bytes_por_canal`, `ocupacion_canal_pct` (%), `canal_medido`, `ventana_escucha_ms` |
| Throughput de subida | Tiempo del POST con éxito del ciclo anterior (bytes × 8 / ms) | `throughput_subida_kbps` (`null` en el primer ciclo) |

El ciclo completo dura ahora ~10 s en el peor caso (ping ~2,5 s +
escucha 4 s + escaneo ~3 s + POST), así que el periodo efectivo entre
escaneos es ~40 s aunque `SCAN_INTERVAL_MS` siga en 30 s.

### 8.2 Qué sigue siendo estimación (no lo mide el firmware)

- La **descarga** (throughput de bajada): no hay endpoint en Flask del
  que descargar un payload de tamaño conocido. Queda como opcional
  documentada en `docs/mediciones-reales.md` §5: requiere un
  `GET /api/speedtest?bytes=N` en Flask.
- La **saturación / ocupación / interferencia / riesgo** que calcula
  `app.py` (`build_scan_snapshot`): siguen siendo fórmulas sobre el
  conteo de redes hasta que el coordinador las reemplace por estos
  campos medidos. El firmware ya envía los valores reales; el servidor
  aún no los usa.
- La interferencia **no-WiFi** (microondas, Bluetooth, etc.): la escucha
  promiscua solo ve tramas WiFi que la radio decodifica. La ocupación
  medida es un mínimo, no el total del espectro.

### 8.3 Decisiones de diseño

- **Solo el canal actual, no los 13 canales.** Recorrer canales obligaba
  a cambiar el canal de la radio y tumbaba la conexión al AP. El canal
  medido es el propio, que es el que más importa para este dispositivo.
- **Si la escucha tumba el WiFi, el ciclo se descarta.** Tras las
  mediciones, `sendScanToFlask()` vuelve a comprobar `wifiMaintain()`:
  sin conexión no hay POST posible, así que no se envía un escaneo a
  medias; `loop()` reconecta solo y el ciclo siguiente lo reintenta.
- **El throughput va un ciclo por detrás.** El JSON se arma antes del
  POST, así que el throughput de *este* POST no puede ir en *este*
  JSON: se guarda `lastUploadKbps` y se envía en el ciclo siguiente.
- **Sin librerías externas nuevas.** Ping y escucha usan solo el núcleo
  ESP32 3.3.13 (`ping/ping_sock.h`, `esp_wifi.h`). No hay que instalar
  nada más en Arduino IDE.
- **Campos existentes intactos.** El JSON nuevo solo añade claves; Flask
  ignora las que no conoce, así que un servidor antiguo sigue aceptando
  el payload.
