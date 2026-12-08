# Mediciones reales del firmware ESP32 — especificación de campos JSON

Bloque D, 2026-12-08. Rama `fix/valores-reales`.
Este documento es el contrato entre el firmware (`esp32_wifi_dashboard.ino`)
y el servidor Flask (`app.py`): nombres **exactos** de los campos nuevos,
unidades, cuándo pueden ser `null` y un ejemplo de payload. El coordinador
usa este documento para integrar los campos en `app.py`; el firmware ya los
envía y **no** hay que cambiar nada en el `.ino` para esa integración.

## 1. Campos nuevos en el JSON del escaneo (`POST /api/scan`)

Todos los campos existentes (`device_id`, `source`, `ip_address`,
`rssi_connected`, `timestamp_ms`, `timestamp_epoch`, `timestamp_iso`,
`network_count`, `networks[]`) se mantienen **intactos**. Estos campos se
añaden en cada escaneo, en el mismo objeto raíz del JSON.

| Campo | Tipo | Unidad | Cuándo es `null` / cuándo falta |
|---|---|---|---|
| `ping_destino` | string | — | IP del gateway medido, p. ej. `"192.168.1.1"`. Siempre presente si hay WiFi |
| `latencia_ms` | number | ms | Media del RTT de las respuestas recibidas, redondeada a 2 decimales. `null` si **ningún** eco respondió (pérdida 100%). Falta solo si la sesión de ping no pudo crearse |
| `pings_enviados` | integer | — | Ecos enviados en el ciclo (siempre `4` si el ping corrió). Falta si la sesión no pudo crearse |
| `pings_respondidos` | integer | — | Ecos con respuesta (0–4). Falta si la sesión no pudo crearse |
| `perdida_paquetes_medida` | number | % (0–100) | `(enviados − respondidos) / enviados × 100`, 2 decimales. `100` si no respondió nada. Falta si la sesión no pudo crearse |
| `canal_medido` | integer | — | Canal WiFi escuchado (el canal actual del AP, 1–13). Siempre presente |
| `ventana_escucha_ms` | integer | ms | Duración de la escucha promiscua (siempre `4000`). Siempre presente |
| `paquetes_por_canal` | object | — | Mapa `{"<canal>": <paquetes>}` con **una sola entrada**: el canal medido. Las claves son strings porque JSON no admite claves numéricas. Falta si la escucha no pudo activarse |
| `bytes_por_canal` | object | — | Mapa `{"<canal>": <bytes>}` igual que el anterior (bytes observados, FCS incluido). Falta si la escucha no pudo activarse |
| `ocupacion_canal_pct` | number | % (0–100) | Ocupación del canal por tiempo de aire observado en la ventana, 2 decimales, con tope en 100. Falta si la escucha no pudo activarse |
| `throughput_subida_kbps` | number | kbit/s | Throughput de subida del POST **del ciclo anterior** (ver §4). `null` en el primer ciclo (aún no hay POST medido) |

Regla general para `app.py`: un campo ausente o `null` significa "sin
medida en este ciclo", **no** cero. No se debe guardar 0 en ese caso: 0 es
una medida válida (p. ej. pérdida 0% o ocupación 0%) y distinta de "sin
medida".

## 2. Ejemplo de payload

Escaneo típico en una red casera con 3 redes visibles, gateway
`192.168.1.1`, ESP32 conectado al canal 6:

```json
{
  "device_id": "esp32-XXXXXXXXXXXX",
  "source": "esp32",
  "ip_address": "192.168.1.45",
  "rssi_connected": -58,
  "timestamp_ms": 123456,
  "timestamp_epoch": 1796365200,
  "timestamp_iso": "2026-12-08T14:20:00Z",
  "network_count": 3,
  "ping_destino": "192.168.1.1",
  "latencia_ms": 2.35,
  "pings_enviados": 4,
  "pings_respondidos": 4,
  "perdida_paquetes_medida": 0,
  "canal_medido": 6,
  "ventana_escucha_ms": 4000,
  "paquetes_por_canal": {"6": 842},
  "bytes_por_canal": {"6": 612340},
  "ocupacion_canal_pct": 18.42,
  "throughput_subida_kbps": 1240.5,
  "networks": [
    {"ssid": "MiWiFi", "bssid": "AA:BB:CC:DD:EE:FF", "rssi": -58,
     "channel": 6, "encryption": "WPA2-PSK", "hidden": false}
  ]
}
```

Ejemplo con el router sin respuesta ICMP (medida válida, no error):

```json
{
  "ping_destino": "192.168.1.1",
  "latencia_ms": null,
  "pings_enviados": 4,
  "pings_respondidos": 0,
  "perdida_paquetes_medida": 100,
  "throughput_subida_kbps": null
}
```

## 3. Cómo se mide cada valor (firmware)

### 3.1 Ping al gateway — `latencia_ms`, `perdida_paquetes_medida`

- API nativa de ESP-IDF: sesiones `esp_ping` (`<ping/ping_sock.h>`, sin
  librerías externas). 4 ecos ICMP de 64 bytes al gateway
  (`WiFi.gatewayIP()`), 500 ms entre ecos, 1 s de timeout por eco.
- `latencia_ms` es la media aritmética del RTT (`ESP_PING_PROF_TIMEGAP`)
  de los ecos que respondieron. `perdida_paquetes_medida` es
  `(4 − respondidos) / 4 × 100`.
- **El ping mide hasta el router, no hasta internet.** Una latencia alta
  aquí es un problema del enlace WiFi local; una latencia baja no dice
  nada de la conexión a internet.
- Si el router bloquea ICMP, la pérdida sale 100% y la latencia `null`.
  Eso es una medida válida del router, no un fallo del firmware.

### 3.2 Escucha promiscua — `paquetes_por_canal`, `bytes_por_canal`, `ocupacion_canal_pct`

- Durante 4000 ms el ESP32 pone su radio en modo promiscuo
  (`esp_wifi_set_promiscuous_rx_cb`) en su canal actual y cuenta cada
  trama WiFi que decodifica: paquetes, bytes (`rx_ctrl.sig_len`, FCS
  incluido) y tiempo de aire estimado.
- **Tiempo de aire por trama** = preámbulo + `bytes × 8 / velocidad`:
  preámbulo DSSS largo 192 µs / corto 96 µs, OFDM ~20 µs, HT (11n)
  ~36 µs. La velocidad sale de `rx_ctrl.rate` en tramas 11b/g, y de
  `rx_ctrl.mcs` + `sgi` + `cwb` (20/40 MHz) en tramas 11n.
- `ocupacion_canal_pct` = tiempo de aire total / 4000 ms × 100, con tope
  en 100. Es la fracción del tiempo en que el canal estuvo ocupado por
  tramas WiFi decodificables.
- **Solo se mide el canal actual** (el del AP). Recorrer los 13 canales
  obligaba a cambiar el canal de la radio y tumbaba la conexión al AP.
  `paquetes_por_canal` y `bytes_por_canal` llevan por eso una sola
  entrada por ciclo; el mapa está pensado para que, si en el futuro se
  mide más de un canal, el formato no cambie.

### 3.3 Throughput de subida — `throughput_subida_kbps`

- Es el POST del escaneo **anterior**: `tamaño del JSON × 8 / duración
  del POST en ms` (1 bit/ms = 1 kbit/s). Solo se mide en POST con
  HTTP 2xx; si el POST falla, se conserva el último valor medido.
- **Va un ciclo por detrás por necesidad**: el JSON se arma antes del
  POST, así que el throughput de *este* POST no puede ir en *este* JSON.
- Es aproximado: incluye el tiempo de proceso de Flask y el payload es
  de pocos KB, así que el valor es ruidoso. Sirve como orden de magnitud
  (p. ej. distinguir 100 kbit/s de 10.000 kbit/s), no como medida fina.

## 4. Límites honestos (qué NO mide el firmware)

1. **No mide interferencia no-WiFi.** La escucha promiscua solo ve
   tramas WiFi que la radio decodifica. Microondas, Bluetooth,
   cámaras inalámbricas y demás ruido no aparecen en los contadores.
   `ocupacion_canal_pct` es un **mínimo** de ocupación, no el total.
2. **No mide tramas por debajo de la sensibilidad de la radio.** Una
   red lejana cuyo tráfico no llega con fuerza suficiente no se cuenta,
   aunque ocupe el canal para otros.
3. **El tiempo de aire es aproximado.** No incluye ACKs, contención
   (backoff), ni retransmisiones a nivel de aire que la radio no
   decodifique. El error típico es por defecto (subestima), no por
   exceso.
4. **El ping no mide internet.** Solo el enlace ESP32 → router.
5. **Un solo canal por ciclo.** La ocupación de los otros 12 canales
   sigue sin medirse; `app.py` no debe extrapolar la ocupación del
   canal medido a los demás.
6. **El throughput de subida es del ciclo anterior** y es ruidoso (ver
   §3.3). No usarlo como medida de velocidad de la red en general.

## 5. Qué sigue siendo estimación (pendiente, fuera de este bloque)

- **Descarga (`throughput_kbps` de bajada): NO implementada.** No existe
  un endpoint en Flask del que descargar un payload de tamaño conocido.
  Propuesta para el coordinador (no implementarla en el firmware hasta
  que Flask la tenga): `GET /api/speedtest?bytes=N` en Flask, que
  responda `N` bytes (p. ej. 1.048.576) con `Content-Length` exacto; el
  firmware haría el GET midiendo el tiempo y enviaría
  `throughput_kbps` (kbit/s de bajada) en el escaneo siguiente, con la
  misma regla de "un ciclo por detrás" que la subida. Se dejó fuera a
  propósito: implementarla a medias contra un endpoint que no existe
  habría roto el firmware.
- **Saturación / ocupación espectral / interferencia / riesgo de
  `app.py`**: `build_scan_snapshot()` sigue calculándolos con fórmulas
  sobre el conteo de redes (`count × 7.5`, `count × 20`, etc.). Con los
  campos de este documento ya se pueden reemplazar:
  - `perdida_paquetes` ← `perdida_paquetes_medida` (real, en vez de
    `count × 1.5` o `rssi × −0.1`).
  - `ocupacion_espectral` del canal medido ← `ocupacion_canal_pct`
    (real, en vez de `count × 20`).
  - `saturacion` del canal medido ← derivada de `paquetes_por_canal` /
    `ocupacion_canal_pct` (real, en vez de `count × 15`).
  - `interferencia_adyacente` y `riesgo_anomalia` no tienen medida
    directa en el firmware: seguirán siendo estimación o deberán
    derivarse de la ocupación y la latencia. No inventarles una
    precisión que no tienen.
- **Canal óptimo**: sigue calculándose por conteo de redes (canal 1/6/11
  con menos redes). La ocupación real por canal no existe para los 12
  canales no medidos, así que el canal óptimo por ocupación real no se
  puede calcular todavía.

## 6. Integración en `app.py` (para el coordinador)

- `validate_scan_payload()` debe **aceptar** los campos nuevos y
  validarlos si vienen (rangos: `latencia_ms` ≥ 0 o `null`;
  `perdida_paquetes_medida` 0–100; `ocupacion_canal_pct` 0–100;
  `canal_medido` 1–13; `paquetes_por_canal` / `bytes_por_canal`
  objetos con claves `"1"`–`"13"` y valores enteros ≥ 0).
- Los campos nuevos son **opcionales**: un ESP32 con firmware antiguo no
  los envía y el servidor debe seguir funcionando igual que antes.
- Guardar los valores medidos junto al escaneo (no solo los calculados)
  para que el dashboard pueda mostrar "medido" frente a "estimado".
- El ciclo dura ahora ~10 s en el peor caso (ping ~2,5 s + escucha 4 s +
  escaneo ~3 s + POST): el periodo efectivo entre escaneos es ~40 s
  aunque `SCAN_INTERVAL_MS` siga en 30 s. No asumir un escaneo cada
  30 s exactos.

## 7. Compilación

Verificado 2026-12-08 con arduino-cli 1.6.0 + núcleo ESP32 3.3.13 +
ArduinoJson 7.4.3, `--warnings all`: **cero errores, cero warnings**.
Programa 1.137.127 bytes (86%), RAM 54.324 bytes (16%). Sin librerías
nuevas que instalar: ping y escucha usan solo el núcleo ESP32.
Detalles y SHA-256 del binario en `docs/firmware.md` §3.4.

## 8. Pendiente de verificar en hardware real

1. Que el ESP32 siga conectado al AP después de la escucha promiscua y
   el POST llegue a Flask (si el POST falla siempre tras la escucha, el
   modo promiscuo tumba la conexión; el firmware descarta el ciclo solo,
   pero no llegaría ningún escaneo).
2. Que `latencia_ms` sea un número pequeño (< 5 ms típico en LAN) y
   `perdida_paquetes_medida` sea 0 en una red sana.
3. Que `ocupacion_canal_pct` suba con tráfico real (p. ej. viendo un
   vídeo en la misma red) y baje en reposo.
4. Que `throughput_subida_kbps` sea `null` en el primer ciclo y un
   número a partir del segundo.
