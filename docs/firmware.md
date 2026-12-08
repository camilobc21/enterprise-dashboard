# Firmware ESP32 — registro de compilación y cambios

## 1. Resumen (2026-12-07)

| Punto | Estado |
|---|---|
| Compila | **Sí** — `arduino-cli compile --fqbn esp32:esp32:esp32`, salida 0, **cero warnings** (incluso con `--warnings all`) |
| ArduinoJson | **Migrado a 7.4.3** (`JsonDocument`; `to<JsonArray>()` / `add<JsonObject>()`). Ya no compila con ArduinoJson 6 |
| OTA | **Implementada** (ArduinoOTA), desactivada por defecto hasta poner contraseña en `OTA_PASSWORD` |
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
