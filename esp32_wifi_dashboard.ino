/*
 * Enterprise Dashboard - ESP32 WiFi Scanner
 *
 * Escanea las redes WiFi visibles y envía el resultado en JSON al API Flask
 * de tu computador por la red local.
 *
 * Librerías requeridas en Arduino IDE:
 *   - ESP32 by Espressif Systems, núcleo Arduino **3.3.13** (ESP-IDF 5.5;
 *     el watchdog usa la API de ESP-IDF 5 y el código incluye la variante
 *     antigua para el núcleo 2.x / ESP-IDF 4.x)
 *   - ArduinoJson **7.x** (7.4.3 verificado; se usa JsonDocument, la API de v7)
 *   - ArduinoOTA (incluida en el núcleo ESP32, sin instalación aparte)
 *
 * Placa: ESP32 Dev Module (FQBN esp32:esp32:esp32).
 *
 * COMPILADO 2026-12-07 con arduino-cli 1.6.0 + núcleo ESP32 3.3.13 +
 * ArduinoJson 7.4.3: OK, sin errores y sin warnings (ni con --warnings all).
 * Programa: 1.128.495 bytes (86% de 1.310.720); RAM global: 54.300 bytes
 * (16% de 327.680). Binario: esp32_wifi_dashboard.ino.bin (1.128.640 bytes).
 * Ver docs/firmware.md para el registro completo.
 * COMPILADO 2026-12-08 (bloque D, mediciones reales) con el mismo
 * toolchain: OK, sin errores y sin warnings (ni con --warnings all).
 * Programa: 1.137.127 bytes (86% de 1.310.720); RAM global: 54.324 bytes
 * (16% de 327.680). Binario: esp32_wifi_dashboard.ino.bin
 * (1.137.280 bytes), SHA-256
 * 41ce7f6206bc2a721dbd40a7e5cd6e00e6fb808c594a96df1f28df9ad99703dc.
 * Delta frente a 2026-12-07: +8.632 bytes de flash (+0,8%) y +24 bytes
 * de RAM (ping nativo + escucha promiscua + throughput del POST).
 * Ver docs/firmware.md §3.4 y docs/mediciones-reales.md.
 * PENDIENTE DE VERIFICAR EN HARDWARE: el binario no se ha cargado en un
 * ESP32 real. Antes de usarlo, comprueba que el watchdog no reinicie el
 * equipo durante escaneos, POST lentos o una actualización OTA.
 *
 * OTA (ArduinoOTA, auditoría A10): actualización por WiFi sin cable USB.
 * Por seguridad viene DESACTIVADA hasta que pongas una contraseña en
 * OTA_PASSWORD (sin contraseña, cualquiera en tu red podría reprogramar
 * el ESP32). Con contraseña puesta, el ESP32 aparece en Arduino IDE como
 * puerto de red con el nombre de OTA_HOSTNAME.
 *
 * Comportamiento (auditorías 2026-12-07, hallazgos I3/I4/I5 y C-E10/A10):
 *   - Reconexión WiFi NO bloqueante: máquina de estados con millis() y
 *     backoff (5 s, 15 s, 30 s). loop() nunca se queda esperando al WiFi.
 *   - Watchdog de tarea (30 s): se alimenta en loop() y en los puntos
 *     largos del envío; si el programa se cuelga, el ESP32 se reinicia solo.
 *   - NTP: sincroniza la hora real con pool.ntp.org y envía timestamp_epoch
 *     y timestamp_iso además de timestamp_ms. NOTA: el servidor Flask
 *     (app.py, build_scan_snapshot) IGNORA los campos de hora del ESP32 y
 *     guarda su propia hora (datetime.now()) al persistir en MySQL; los
 *     campos de hora real son informativos y quedan para el dashboard.
 *     timestamp_ms se mantiene por compatibilidad con el servidor.
 *   - Reintentos del POST: hasta 3 reintentos con espera creciente
 *     (1 s, 3 s, 5 s). Los errores 4xx no se reintentan (una clave
 *     incorrecta no se arregla sola) y todo fallo queda registrado por Serial.
 *   - OTA: ver arriba; durante una actualización no se escanea ni se envía.
 *   - Mediciones reales (bloque D, 2026-12-08): en cada ciclo, ANTES del
 *     escaneo, el ESP32 hace ping al gateway (latencia media y pérdida
 *     real de paquetes, API nativa esp_ping, sin librerías externas) y
 *     escucha el canal actual en modo promiscuo durante 4 s (paquetes y
 *     bytes observados, ocupación por tiempo de aire estimado). El
 *     throughput de subida es el medido en el POST del ciclo anterior
 *     (el POST de este ciclo aún no existe cuando se arma el JSON).
 *     Campos nuevos en el JSON: latencia_ms, perdida_paquetes_medida,
 *     pings_enviados, pings_respondidos, paquetes_por_canal,
 *     bytes_por_canal, ocupacion_canal_pct, canal_medido,
 *     ventana_escucha_ms, throughput_subida_kbps.
 *     Especificación exacta en docs/mediciones-reales.md. El ciclo
 *     completo dura ahora ~10 s en el peor caso (ping ~2,5 s + escucha
 *     4 s + escaneo ~3 s + POST), así que el periodo efectivo entre
 *     escaneos es ~40 s aunque SCAN_INTERVAL_MS siga en 30 s.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <ArduinoOTA.h>
#include <time.h>
#include <esp_task_wdt.h>
#include <esp_idf_version.h>
#include <esp_ping.h>       // NO: en este núcleo es la API antigua de lwIP
#include <ping/ping_sock.h>  // ping nativo al gateway (sesiones esp_ping de ESP-IDF, sin librerías externas)
#include <esp_wifi.h>       // modo promiscuo para la escucha por canal
#include <lwip/ip_addr.h>   // IP_ADDR4 para la dirección del gateway

// --------------------------- Configuración ---------------------------
const char* WIFI_SSID = "TU_WIFI";
const char* WIFI_PASSWORD = "TU_CONTRASENA";

// Usa la IP LAN del computador donde está ejecutándose Flask.
// Ejemplo: http://192.168.1.100:5000/api/scan
const char* API_URL = "http://192.168.1.100:5000/api/scan";

// Token compartido con el servidor Flask (ESP32_API_KEY en su .env).
// Debe ser el mismo valor en ambos lados; sin él, Flask responde 401.
// Nunca subas este archivo con la clave real a un repositorio público.
const char* API_KEY = "CAMBIA_ESTA_CLAVE";

const unsigned long SCAN_INTERVAL_MS = 30000UL;
const uint16_t MAX_NETWORKS_TO_SEND = 50;
const uint32_t HTTP_TIMEOUT_MS = 10000UL;

// Mediciones reales (bloque D, 2026-12-08).
// Ping: 4 ecos al gateway, 500 ms entre ellos, 1 s de espera por respuesta
// (peor caso ~2,5 s por ciclo). Escucha promiscua: 4 s en el canal actual.
// Ver docs/mediciones-reales.md para el significado de cada campo.
const uint8_t PING_COUNT = 4;
const uint16_t PING_INTERVAL_MS = 500;
const uint16_t PING_TIMEOUT_MS = 1000;
const unsigned long SNIFF_WINDOW_MS = 4000UL;

// NTP: hora real para timestamp_epoch / timestamp_iso.
// GMT_OFFSET_SEC es el desfase de tu zona horaria respecto a UTC
// (Colombia: UTC-5 = -18000; ajusta este valor si cambias de zona).
const char* NTP_SERVER = "pool.ntp.org";
const long GMT_OFFSET_SEC = -5L * 3600L;
const int DAYLIGHT_OFFSET_SEC = 0;

// Watchdog de tarea: si loop() no lo alimenta en este tiempo, el ESP32
// se reinicia. 30 s cubre el escaneo (~3 s) y el POST con sus reintentos.
const uint32_t WDT_TIMEOUT_MS = 30000;

// Reconexión WiFi no bloqueante (C-E10): tiempo máximo de un intento de
// conexión y esperas entre intentos (backoff creciente, con tope en 30 s).
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 15000UL;
const unsigned long WIFI_BACKOFF_MS[] = {5000UL, 15000UL, 30000UL};
const uint8_t WIFI_BACKOFF_STEPS = 3;

// Reintentos del POST (I4): hasta 3 reintentos, con espera creciente.
const uint8_t POST_MAX_RETRIES = 3;
const unsigned long POST_RETRY_DELAYS_MS[] = {1000UL, 3000UL, 5000UL};

// OTA por WiFi (ArduinoOTA, auditoría A10).
// OTA_PASSWORD es la contraseña que pedirá Arduino IDE al actualizar por
// red. Mientras siga en el valor de ejemplo (o vacía), la OTA NO se inicia:
// sin contraseña, cualquiera en la red local podría reprogramar el ESP32.
// Pon una contraseña propia antes de usar la OTA y no la subas al repo.
// OTA_HOSTNAME es el nombre con el que el ESP32 aparece como puerto de red
// en Arduino IDE (Tools > Port); si lo dejas vacío se usa el ID del chip.
const char* OTA_PASSWORD = "CAMBIA_LA_CLAVE_OTA";
const char* OTA_HOSTNAME = "";  // vacío = usar el ID del dispositivo

unsigned long lastScanAt = 0;

// Throughput de subida (kbit/s) medido en el POST del ciclo anterior.
// -1 = aún no se ha medido ningún POST con éxito (primer ciclo). Se envía
// en el JSON como throughput_subida_kbps; el POST de este ciclo todavía no
// existe cuando se arma el JSON, por eso siempre va un ciclo por detrás.
float lastUploadKbps = -1.0f;

// --- Estado de la máquina de estados WiFi (todo no bloqueante) ---
bool wifiConnected = false;             // último estado conocido (transiciones)
bool wifiAttemptActive = false;         // hay un WiFi.begin() en curso
unsigned long wifiAttemptStartedAt = 0;
unsigned long wifiNextAttemptAt = 0;    // no reintentar antes de este millis()
uint8_t wifiRetryCount = 0;             // intentos fallidos seguidos
bool ntpConfigured = false;             // configTime() ya se llamó tras conectar
bool otaStarted = false;                // ArduinoOTA.begin() ya se llamó
bool otaUpdating = false;               // hay una actualización OTA en curso

String encryptionName(wifi_auth_mode_t mode) {
  switch (mode) {
    case WIFI_AUTH_OPEN: return "abierta";
    case WIFI_AUTH_WEP: return "WEP";
    case WIFI_AUTH_WPA_PSK: return "WPA-PSK";
    case WIFI_AUTH_WPA2_PSK: return "WPA2-PSK";
    case WIFI_AUTH_WPA_WPA2_PSK: return "WPA/WPA2-PSK";
    case WIFI_AUTH_WPA2_ENTERPRISE: return "WPA2-Enterprise";
    case WIFI_AUTH_WPA3_PSK: return "WPA3-PSK";
    case WIFI_AUTH_WPA2_WPA3_PSK: return "WPA2/WPA3-PSK";
    default: return "desconocida";
  }
}

String makeDeviceId() {
  uint64_t chipId = ESP.getEfuseMac();
  char id[17];
  // %08lX: en ESP32 uint32_t es unsigned long (no unsigned int).
  snprintf(id, sizeof(id), "%04X%08lX",
           static_cast<uint16_t>(chipId >> 32),
           static_cast<uint32_t>(chipId));
  return String("esp32-") + id;
}

// --------------------------- Watchdog ---------------------------
// El núcleo Arduino ya suscribe la tarea loop() al watchdog en algunas
// versiones, con su propio timeout (5 s por defecto). Por eso aquí se
// tolera ESP_ERR_INVALID_STATE: significa "ya estaba iniciado/suscrito".
// Se intenta subir el timeout a WDT_TIMEOUT_MS; si el núcleo no lo permite,
// el watchdog sigue activo con su timeout original (compruébalo en hardware:
// un reinicio durante un POST lento indica que el timeout quedó en 5 s).
void initWatchdog() {
#if ESP_IDF_VERSION_MAJOR >= 5
  esp_task_wdt_config_t wdtConfig;
  wdtConfig.timeout_ms = WDT_TIMEOUT_MS;
  wdtConfig.idle_core_mask = 0;  // no vigilar las tareas idle
  wdtConfig.trigger_panic = true;
  esp_err_t err = esp_task_wdt_init(&wdtConfig);
  if (err == ESP_ERR_INVALID_STATE) {
    // El watchdog ya estaba iniciado por el núcleo Arduino: intentar
    // reconfigurarlo (disponible desde ESP-IDF 5.1).
#if ESP_IDF_VERSION_MAJOR == 5 && ESP_IDF_VERSION_MINOR >= 1
    err = esp_task_wdt_reconfigure(&wdtConfig);
#endif
  }
  if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
    Serial.printf("Watchdog: no se pudo iniciar (err %d); se sigue sin él.\n", err);
    return;
  }
#else
  // Núcleo Arduino 2.x / ESP-IDF 4.x: API antigua (timeout en segundos).
  esp_err_t err = esp_task_wdt_init(WDT_TIMEOUT_MS / 1000, true);
  if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
    Serial.printf("Watchdog: no se pudo iniciar (err %d); se sigue sin él.\n", err);
    return;
  }
#endif
  const esp_err_t addErr = esp_task_wdt_add(NULL);  // suscribir la tarea loop()
  if (addErr != ESP_OK && addErr != ESP_ERR_INVALID_STATE) {
    Serial.printf("Watchdog: no se pudo suscribir la tarea loop (err %d).\n", addErr);
    return;
  }
  Serial.printf("Watchdog activo (timeout %lu s).\n", WDT_TIMEOUT_MS / 1000);
}

// --------------------------- NTP ---------------------------
void startNtpSync() {
  // configTime() arranca el cliente SNTP en segundo plano; la hora real
  // llega unos segundos después. getRealTime() dirá si ya es válida.
  configTime(GMT_OFFSET_SEC, DAYLIGHT_OFFSET_SEC, NTP_SERVER);
  ntpConfigured = true;
  Serial.println("NTP: sincronizando hora con pool.ntp.org...");
}

// Devuelve true y rellena epoch/iso si la hora real ya está sincronizada.
// Antes de sincronizar, time() devuelve segundos desde 1970 cercanos a 0.
bool getRealTime(time_t &epochOut, char *isoBuf, size_t isoBufSize) {
  if (!ntpConfigured) {
    return false;
  }
  const time_t now = time(nullptr);
  if (now < 1577836800L) {  // antes del 2020-01-01: NTP aún no sincronizó
    return false;
  }
  epochOut = now;
  if (isoBuf != nullptr && isoBufSize > 0) {
    struct tm tmUtc;
    gmtime_r(&now, &tmUtc);  // ISO en UTC (sufijo Z)
    strftime(isoBuf, isoBufSize, "%Y-%m-%dT%H:%M:%SZ", &tmUtc);
  }
  return true;
}

// --------------------------- Ping al gateway ---------------------------
// Medición real de latencia y pérdida (bloque D, 2026-12-08). Usa la API
// nativa de ESP-IDF (esp_ping.h): no hace falta instalar ninguna librería
// externa como ESP32Ping. El ping va al gateway (el router), NO a internet:
// mide la calidad del enlace WiFi local, no la de la conexión a internet.
//
// Diseño: las callbacks corren en la tarea del ping, así que solo tocan
// contadores volátiles (nada de Serial ni de JSON ahí). measurePing()
// crea la sesión, espera a que termine (con tope y alimentando el
// watchdog) y la borra. Devuelve false solo si la sesión no pudo
// iniciarse; una pérdida del 100% es una medida válida, no un error.
// Los resultados quedan en las globales pingSent/pingReceived/
// pingTotalRttMs para que sendScanToFlask() los ponga en el JSON.
// (Globales en vez de una struct por parámetro: el generador de
// prototipos de Arduino falla con tipos definidos en el propio sketch.)
volatile uint16_t pingSent = 0;
volatile uint16_t pingReceived = 0;
volatile uint32_t pingTotalRttMs = 0;
volatile bool pingFinished = false;

void onPingSuccess(esp_ping_handle_t handle, void* /*args*/) {
  uint32_t rttMs = 0;
  // TIMEGAP = tiempo entre la petición y su respuesta (el RTT de este eco).
  // DURATION es el tiempo de toda la sesión y NO sirve como RTT.
  if (esp_ping_get_profile(handle, ESP_PING_PROF_TIMEGAP, &rttMs,
                           sizeof(rttMs)) == ESP_OK) {
    pingTotalRttMs = pingTotalRttMs + rttMs;
  }
  pingReceived = pingReceived + 1;  // asignación: el ++ sobre volatile está obsoleto en C++20
}

void onPingTimeout(esp_ping_handle_t /*handle*/, void* /*args*/) {
  // Sin respuesta: no se suma nada; los perdidos salen de sent - received.
}

void onPingEnd(esp_ping_handle_t /*handle*/, void* /*args*/) {
  pingFinished = true;
}

bool measurePing(const IPAddress& gateway) {
  pingSent = 0;
  pingReceived = 0;
  pingTotalRttMs = 0;
  pingFinished = false;

  ip_addr_t target;
  IP_ADDR4(&target, gateway[0], gateway[1], gateway[2], gateway[3]);

  esp_ping_config_t config = ESP_PING_DEFAULT_CONFIG();
  config.target_addr = target;
  config.count = PING_COUNT;
  config.interval_ms = PING_INTERVAL_MS;
  config.timeout_ms = PING_TIMEOUT_MS;

  esp_ping_callbacks_t callbacks;
  callbacks.on_ping_success = onPingSuccess;
  callbacks.on_ping_timeout = onPingTimeout;
  callbacks.on_ping_end = onPingEnd;
  callbacks.cb_args = nullptr;

  esp_ping_handle_t handle = nullptr;
  const esp_err_t err = esp_ping_new_session(&config, &callbacks, &handle);
  if (err != ESP_OK || handle == nullptr) {
    Serial.printf("Ping: no se pudo crear la sesión (err %d).\n", err);
    return false;
  }
  // Crear la sesión NO la arranca: hay que llamar a esp_ping_start().
  if (esp_ping_start(handle) != ESP_OK) {
    Serial.println("Ping: no se pudo iniciar la sesión.");
    esp_ping_delete_session(handle);
    return false;
  }
  pingSent = PING_COUNT;

  // La sesión termina sola tras PING_COUNT ecos (o al agotar los timeouts).
  // Tope generoso: un intervalo + un timeout por eco, más 2 s de margen.
  const unsigned long maxWaitMs =
      PING_COUNT * (PING_INTERVAL_MS + PING_TIMEOUT_MS) + 2000UL;
  const unsigned long startedAt = millis();
  while (!pingFinished && millis() - startedAt < maxWaitMs) {
    delay(50);
    esp_task_wdt_reset();
  }
  if (!pingFinished) {
    esp_ping_stop(handle);  // parar la sesión antes de borrarla
    Serial.println("Ping: la sesión no terminó en el tiempo esperado.");
  }
  esp_ping_delete_session(handle);
  Serial.printf("Ping a %s: %u/%u respuestas.\n",
                gateway.toString().c_str(), pingReceived, pingSent);
  return true;
}

// --------------------------- Escucha promiscua por canal ---------------------------
// Medición real de tráfico (bloque D, 2026-12-08). Durante SNIFF_WINDOW_MS
// el ESP32 escucha en modo promiscuo su canal actual y cuenta cada trama
// WiFi que su radio decodifica: paquetes, bytes y tiempo de aire estimado
// (a partir de la velocidad PHY de cada trama, rx_ctrl.rate).
//
// Límites honestos (ver docs/mediciones-reales.md):
//   - Solo se mide el canal al que está conectado el ESP32. Cambiar de
//     canal tumbaba la conexión al AP, así que no se recorren los 13
//     canales: el canal medido es el que más importa (el propio).
//   - Solo cuenta tramas WiFi que la radio decodifica; NO ve interferencia
//     no-WiFi (microondas, Bluetooth, etc.) ni tramas por debajo de la
//     sensibilidad de la radio. La ocupación es un mínimo, no un total.
//   - El tiempo de aire es aproximado: preámbulo 192 µs (DSSS) o 20 µs
//     (OFDM) + bytes*8/velocidad; no incluye ACKs ni contención.
// La callback corre en la tarea WiFi: solo incrementa contadores.
volatile uint32_t sniffPackets = 0;
volatile uint32_t sniffBytes = 0;
volatile uint32_t sniffAirtimeUs = 0;
volatile bool sniffActive = false;

// Velocidad PHY en Mbit/s para el cálculo del tiempo de aire. Las MCS con
// intervalo de guarda corto (SGI) usan su valor con SGI; si la velocidad
// es desconocida se devuelve 6 Mbit/s (estimación conservadora).
// NOTA: el campo rx_ctrl.rate solo es válido para tramas no-HT (11b/g);
// para tramas HT (11n) la velocidad sale de rx_ctrl.mcs/sgi/cwb
// (htMcsToMbps, más abajo). Los nombres de este enum son los del
// núcleo 3.3.13 (p. ej. WIFI_PHY_RATE_5M_L, no 5M5_L).
float phyRateToMbps(wifi_phy_rate_t rate) {
  switch (rate) {
    case WIFI_PHY_RATE_1M_L: return 1.0f;
    case WIFI_PHY_RATE_2M_L: return 2.0f;
    case WIFI_PHY_RATE_2M_S: return 2.0f;
    case WIFI_PHY_RATE_5M_L: return 5.5f;
    case WIFI_PHY_RATE_5M_S: return 5.5f;
    case WIFI_PHY_RATE_11M_L: return 11.0f;
    case WIFI_PHY_RATE_11M_S: return 11.0f;
    case WIFI_PHY_RATE_6M: return 6.0f;
    case WIFI_PHY_RATE_9M: return 9.0f;
    case WIFI_PHY_RATE_12M: return 12.0f;
    case WIFI_PHY_RATE_18M: return 18.0f;
    case WIFI_PHY_RATE_24M: return 24.0f;
    case WIFI_PHY_RATE_36M: return 36.0f;
    case WIFI_PHY_RATE_48M: return 48.0f;
    case WIFI_PHY_RATE_54M: return 54.0f;
    case WIFI_PHY_RATE_MCS0_LGI: return 6.5f;
    case WIFI_PHY_RATE_MCS1_LGI: return 13.0f;
    case WIFI_PHY_RATE_MCS2_LGI: return 19.5f;
    case WIFI_PHY_RATE_MCS3_LGI: return 26.0f;
    case WIFI_PHY_RATE_MCS4_LGI: return 39.0f;
    case WIFI_PHY_RATE_MCS5_LGI: return 52.0f;
    case WIFI_PHY_RATE_MCS6_LGI: return 58.5f;
    case WIFI_PHY_RATE_MCS7_LGI: return 65.0f;
    case WIFI_PHY_RATE_MCS0_SGI: return 7.2f;
    case WIFI_PHY_RATE_MCS1_SGI: return 14.4f;
    case WIFI_PHY_RATE_MCS2_SGI: return 21.7f;
    case WIFI_PHY_RATE_MCS3_SGI: return 28.9f;
    case WIFI_PHY_RATE_MCS4_SGI: return 43.3f;
    case WIFI_PHY_RATE_MCS5_SGI: return 57.8f;
    case WIFI_PHY_RATE_MCS6_SGI: return 65.0f;
    case WIFI_PHY_RATE_MCS7_SGI: return 72.2f;
    case WIFI_PHY_RATE_LORA_250K: return 0.25f;
    case WIFI_PHY_RATE_LORA_500K: return 0.5f;
    default: return 6.0f;
  }
}

// Velocidad de una trama HT (802.11n) a partir de su MCS (0-7, el ESP32
// es 1x1), intervalo de guarda (sgi: 0 largo, 1 corto) y ancho de canal
// (cwb: 0 = 20 MHz, 1 = 40 MHz). Con 40 MHz la velocidad se duplica.
float htMcsToMbps(unsigned mcs, unsigned sgi, unsigned cwb) {
  if (mcs > 7) {
    return 6.0f;
  }
  static const float lg20[8] = {6.5f, 13.0f, 19.5f, 26.0f,
                                39.0f, 52.0f, 58.5f, 65.0f};
  static const float sg20[8] = {7.2f, 14.4f, 21.7f, 28.9f,
                                43.3f, 57.8f, 65.0f, 72.2f};
  static const float lg40[8] = {13.5f, 27.0f, 40.5f, 54.0f,
                                81.0f, 108.0f, 121.5f, 135.0f};
  static const float sg40[8] = {15.0f, 30.0f, 45.0f, 60.0f,
                                90.0f, 120.0f, 135.0f, 150.0f};
  if (cwb != 0) {
    return (sgi != 0) ? sg40[mcs] : lg40[mcs];
  }
  return (sgi != 0) ? sg20[mcs] : lg20[mcs];
}

// Duración del preámbulo en µs según la velocidad (tramas no-HT):
// DSSS con preámbulo largo 192 µs, DSSS con preámbulo corto 96 µs,
// OFDM ~20 µs.
uint32_t phyRatePreambleUs(wifi_phy_rate_t rate) {
  switch (rate) {
    case WIFI_PHY_RATE_1M_L:
    case WIFI_PHY_RATE_2M_L:
    case WIFI_PHY_RATE_5M_L:
    case WIFI_PHY_RATE_11M_L:
      return 192;
    case WIFI_PHY_RATE_2M_S:
    case WIFI_PHY_RATE_5M_S:
    case WIFI_PHY_RATE_11M_S:
      return 96;
    default:
      return 20;
  }
}

void sniffRxCallback(void* buf, wifi_promiscuous_pkt_type_t /*type*/) {
  if (!sniffActive || buf == nullptr) {
    return;
  }
  const wifi_promiscuous_pkt_t* pkt =
      static_cast<const wifi_promiscuous_pkt_t*>(buf);
  const uint16_t len = pkt->rx_ctrl.sig_len;
  float rateMbps;
  uint32_t preambleUs;
  if (pkt->rx_ctrl.sig_mode == 1) {
    // Trama HT (802.11n): rx_ctrl.rate no es válido; velocidad por MCS.
    rateMbps = htMcsToMbps(pkt->rx_ctrl.mcs, pkt->rx_ctrl.sgi,
                           pkt->rx_ctrl.cwb);
    preambleUs = 36;  // preámbulo HT mixto, aproximado
  } else {
    // Trama no-HT (11b/g): rx_ctrl.rate es un bitfield sin signo, no el
    // enum, así que se convierte explícitamente.
    const wifi_phy_rate_t rate =
        static_cast<wifi_phy_rate_t>(pkt->rx_ctrl.rate);
    rateMbps = phyRateToMbps(rate);
    preambleUs = phyRatePreambleUs(rate);
  }
  // Asignación en vez de ++ / +=: el ++ sobre volatile está obsoleto en C++20.
  sniffPackets = sniffPackets + 1;
  sniffBytes = sniffBytes + len;
  sniffAirtimeUs =
      sniffAirtimeUs + preambleUs + static_cast<uint32_t>((len * 8.0f) / rateMbps);
}

// Escucha el canal indicado durante windowMs. No cambia de canal: se
// asume que el llamador pasa el canal actual (WiFi.channel()). Devuelve
// false si no se pudo activar el modo promiscuo. Al terminar, el modo
// promiscuo se desactiva siempre. La callback queda registrada pero no
// recibe nada con el modo promiscuo apagado.
bool measureChannelTraffic(uint8_t channel, unsigned long windowMs,
                           uint32_t& packetsOut, uint32_t& bytesOut,
                           uint32_t& airtimeUsOut) {
  sniffPackets = 0;
  sniffBytes = 0;
  sniffAirtimeUs = 0;

  esp_err_t err = esp_wifi_set_promiscuous_rx_cb(sniffRxCallback);
  if (err != ESP_OK) {
    Serial.printf("Escucha: no se pudo registrar la callback (err %d).\n", err);
    return false;
  }
  err = esp_wifi_set_promiscuous(true);
  if (err != ESP_OK) {
    Serial.printf("Escucha: no se pudo activar el modo promiscuo (err %d).\n", err);
    return false;
  }
  sniffActive = true;
  Serial.printf("Escucha: canal %u durante %lu ms...\n", channel, windowMs);
  const unsigned long startedAt = millis();
  while (millis() - startedAt < windowMs) {
    delay(100);
    esp_task_wdt_reset();
  }
  sniffActive = false;
  esp_wifi_set_promiscuous(false);

  packetsOut = sniffPackets;
  bytesOut = sniffBytes;
  airtimeUsOut = sniffAirtimeUs;
  Serial.printf("Escucha: canal %u: %lu paquetes, %lu bytes, %lu us de aire.\n",
                channel, packetsOut, bytesOut, airtimeUsOut);
  return true;
}

// --------------------------- OTA ---------------------------
// Inicia ArduinoOTA tras la primera conexión WiFi. Sin contraseña
// configurada no hace nada (ver OTA_PASSWORD): la OTA queda desactivada
// y el comportamiento es idéntico al de antes. Solo se llama una vez.
void initOta() {
  if (otaStarted) {
    return;
  }
  if (OTA_PASSWORD == nullptr || OTA_PASSWORD[0] == '\0' ||
      String(OTA_PASSWORD) == "CAMBIA_LA_CLAVE_OTA") {
    Serial.println("OTA desactivada: pon una contraseña en OTA_PASSWORD para activarla.");
    otaStarted = true;  // no reintentarlo en cada reconexión
    return;
  }
  const String hostname =
      (OTA_HOSTNAME != nullptr && OTA_HOSTNAME[0] != '\0')
          ? String(OTA_HOSTNAME)
          : makeDeviceId();
  ArduinoOTA.setHostname(hostname.c_str());
  ArduinoOTA.setPassword(OTA_PASSWORD);
  ArduinoOTA.onStart([]() {
    otaUpdating = true;  // pausa escaneos y envíos durante la actualización
    esp_task_wdt_reset();
    const String type = (ArduinoOTA.getCommand() == U_FLASH) ? "firmware" : "filesystem";
    Serial.printf("OTA: actualizando %s...\n", type.c_str());
  });
  ArduinoOTA.onEnd([]() {
    otaUpdating = false;
    Serial.println("OTA: actualización terminada. Reiniciando...");
  });
  ArduinoOTA.onProgress([](unsigned int done, unsigned int total) {
    esp_task_wdt_reset();  // la escritura flash es lenta; no dejar que el
                           // watchdog reinicie el equipo a mitad de la OTA
    Serial.printf("OTA: %u%% (%u/%u bytes)\n", done * 100 / total, done, total);
  });
  ArduinoOTA.onError([](ota_error_t error) {
    otaUpdating = false;
    Serial.printf("OTA: error %u (ver ArduinoOTA.h: ota_error_t).\n", error);
  });
  ArduinoOTA.begin();
  otaStarted = true;
  Serial.printf("OTA activa. Puerto de red: %s (contraseña configurada).\n",
                hostname.c_str());
}

// --------------------------- WiFi no bloqueante ---------------------------
// Máquina de estados con millis(): llama a wifiMaintain() desde loop() en
// cada iteración. Nunca bloquea: si no hay WiFi, devuelve false enseguida
// y reintenta solo cuando toca (backoff 5 s -> 15 s -> 30 s).
// Devuelve true si el WiFi está conectado en este momento.
bool wifiMaintain() {
  const unsigned long now = millis();

  if (WiFi.status() == WL_CONNECTED) {
    if (!wifiConnected) {
      wifiConnected = true;
      wifiAttemptActive = false;
      wifiRetryCount = 0;
      Serial.print("WiFi conectado. IP del ESP32: ");
      Serial.println(WiFi.localIP());
      Serial.print("Gateway: ");
      Serial.println(WiFi.gatewayIP());
      startNtpSync();
      initOta();
    }
    return true;
  }

  if (wifiConnected) {
    wifiConnected = false;
    Serial.println("WiFi desconectado.");
  }

  if (wifiAttemptActive) {
    // Un intento en curso: comprobar si agotó su tiempo (sin bloquear).
    if (now - wifiAttemptStartedAt >= WIFI_CONNECT_TIMEOUT_MS) {
      WiFi.disconnect();
      wifiAttemptActive = false;
      const uint8_t step = min<uint8_t>(wifiRetryCount, WIFI_BACKOFF_STEPS - 1);
      const unsigned long backoffMs = WIFI_BACKOFF_MS[step];
      wifiNextAttemptAt = now + backoffMs;
      wifiRetryCount++;
      Serial.printf("No se pudo conectar al WiFi. Reintentando en %lu s (fallo %u).\n",
                    backoffMs / 1000, wifiRetryCount);
    }
    return false;
  }

  // Esperando el backoff: no tocar el WiFi hasta que llegue la hora.
  if ((long)(now - wifiNextAttemptAt) < 0) {
    return false;
  }

  Serial.printf("Conectando a %s", WIFI_SSID);
  Serial.println(" ...");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  wifiAttemptActive = true;
  wifiAttemptStartedAt = now;
  return false;
}

// --------------------------- Envío del escaneo ---------------------------
// Envía un POST con reintentos (I4). Devuelve true solo con HTTP 2xx.
// - Sin WiFi: devuelve false sin intentar nada (wifiMaintain() reintenta).
// - HTTP 4xx (401 clave incorrecta, 400 JSON inválido): no se reintenta,
//   porque repetirlo no lo arregla; se registra el fallo por Serial.
// - HTTP 5xx o error de conexión: reintenta hasta POST_MAX_RETRIES veces
//   con espera creciente (1 s, 3 s, 5 s).
// Si el POST falla tras todos los intentos, el escaneo se descarta y el
// fallo queda registrado por Serial: nunca se pierde en silencio.
bool postScanToFlask(const String &requestBody, const String &deviceId) {
  for (uint8_t attempt = 0; attempt <= POST_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const unsigned long waitMs = POST_RETRY_DELAYS_MS[attempt - 1];
      Serial.printf("Reintentando POST en %lu ms (intento %u de %u)...\n",
                    waitMs, attempt + 1, POST_MAX_RETRIES + 1);
      delay(waitMs);  // espera corta, solo tras un fallo
      esp_task_wdt_reset();
    }

    HTTPClient http;
    http.setConnectTimeout(HTTP_TIMEOUT_MS);
    http.setTimeout(HTTP_TIMEOUT_MS);
    http.begin(API_URL);
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-ESP32-Device", deviceId);
    http.addHeader("X-ESP32-Key", API_KEY);

    // Throughput de subida (bloque D): tiempo del POST con éxito, en
    // kbit/s. Se guarda para el escaneo siguiente (ver lastUploadKbps):
    // el JSON de este ciclo ya se armó antes del POST. Incluye el tiempo
    // de proceso del servidor Flask, así que es aproximado, y con un
    // payload de pocos KB es ruidoso: sirve como orden de magnitud.
    const unsigned long postStartedAt = millis();
    const int statusCode = http.POST(requestBody);
    const unsigned long postMs = millis() - postStartedAt;
    if (statusCode > 0) {
      Serial.printf("Respuesta del API: HTTP %d\n", statusCode);
      Serial.println(http.getString());
      http.end();
      if (statusCode >= 200 && statusCode < 300) {
        if (postMs > 0) {
          // bytes * 8 bits / ms = kbit/s (1 bit/ms = 1 kbit/s).
          lastUploadKbps = requestBody.length() * 8.0f / postMs;
          Serial.printf("POST: %u bytes en %lu ms -> %.1f kbit/s de subida.\n",
                        requestBody.length(), postMs, lastUploadKbps);
        }
        return true;
      }
      if (statusCode >= 400 && statusCode < 500) {
        Serial.printf("POST rechazado con HTTP %d; no se reintenta (revisa API_KEY y el formato).\n",
                      statusCode);
        return false;
      }
      Serial.printf("El servidor respondió HTTP %d; se reintentará.\n", statusCode);
    } else {
      Serial.printf("Error enviando al API: %s\n", http.errorToString(statusCode).c_str());
      http.end();
    }
    esp_task_wdt_reset();
  }

  Serial.printf("POST fallido tras %u intentos: el escaneo se descarta (el ESP32 no guarda escaneos).\n",
                POST_MAX_RETRIES + 1);
  return false;
}

void sendScanToFlask() {
  if (!wifiMaintain()) {
    Serial.println("Sin WiFi: escaneo aplazado hasta la próxima reconexión.");
    return;
  }

  // --- Mediciones reales del ciclo (bloque D, 2026-12-08) ---
  // Se hacen ANTES del escaneo para que el payload lleve la medida del
  // mismo ciclo. El orden importa: el ping necesita la conexión, y la
  // escucha promiscua debe estar apagada durante el escaneo y el POST.
  const IPAddress gateway = WiFi.gatewayIP();
  const bool pingOk = measurePing(gateway);

  // La escucha se hace en el canal actual (el del AP): cambiar de canal
  // tumbaba la conexión. Ver docs/mediciones-reales.md.
  const uint8_t measuredChannel = WiFi.channel();
  uint32_t sniffPacketsCount = 0;
  uint32_t sniffBytesCount = 0;
  uint32_t sniffAirtimeUs = 0;
  const bool sniffOk = measureChannelTraffic(measuredChannel, SNIFF_WINDOW_MS,
                                             sniffPacketsCount, sniffBytesCount,
                                             sniffAirtimeUs);

  // El modo promiscuo puede haber tumbado la conexión al AP. Sin WiFi no
  // se puede enviar nada: se descarta el ciclo y loop() reconecta solo.
  if (!wifiMaintain()) {
    Serial.println("WiFi perdido tras las mediciones: ciclo descartado.");
    return;
  }

  Serial.println("Iniciando escaneo WiFi...");
  const int networkCount = WiFi.scanNetworks(false, true);
  esp_task_wdt_reset();
  if (networkCount < 0) {
    Serial.printf("El escaneo falló con código %d.\n", networkCount);
    WiFi.scanDelete();
    return;
  }

  const uint16_t count = min<uint16_t>(networkCount, MAX_NETWORKS_TO_SEND);
  Serial.printf("Redes encontradas: %d. Enviando: %u.\n", networkCount, count);

  // ArduinoJson 7 (auditoría I3, migrado 2026-12-07): JsonDocument crece
  // según el uso real en vez de reservar 32 KB fijos (menos fragmentación
  // de RAM que el DynamicJsonDocument(32768) de v6). Requiere ArduinoJson
  // >= 7.0.0. El resto del código no cambia: la API de asignación y de
  // serializeJson() es la misma; createNestedArray/createNestedObject se
  // sustituyen por sus equivalentes de v7, to<JsonArray>() y add<JsonObject>().
  JsonDocument payload;
  payload["device_id"] = makeDeviceId();
  payload["source"] = "esp32";
  payload["ip_address"] = WiFi.localIP().toString();
  payload["rssi_connected"] = WiFi.RSSI();
  // timestamp_ms se mantiene por compatibilidad; es tiempo desde el
  // encendido, NO la hora real (auditoría I5). El servidor Flask guarda
  // su propia hora al persistir y no usa este campo.
  payload["timestamp_ms"] = millis();
  // Hora real (NTP) cuando ya está sincronizada; si aún no lo está, el
  // campo simplemente no se envía (el servidor usa su propia hora).
  time_t epoch = 0;
  char iso8601[25];
  if (getRealTime(epoch, iso8601, sizeof(iso8601))) {
    payload["timestamp_epoch"] = static_cast<uint32_t>(epoch);
    payload["timestamp_iso"] = iso8601;
  } else {
    Serial.println("NTP aún sin sincronizar: se envía sin hora real.");
  }
  payload["network_count"] = networkCount;

  // --- Mediciones reales en el JSON (bloque D, 2026-12-08) ---
  // Todos los campos existentes se mantienen intactos; estos son nuevos.
  // Nombres exactos, unidades y ejemplo en docs/mediciones-reales.md.
  payload["ping_destino"] = gateway.toString();
  if (pingOk && pingSent > 0) {
    payload["pings_enviados"] = pingSent;
    payload["pings_respondidos"] = pingReceived;
    payload["perdida_paquetes_medida"] =
        roundf((pingSent - pingReceived) * 100.0f / pingSent * 100.0f) / 100.0f;
    if (pingReceived > 0) {
      // Latencia media de las respuestas recibidas, en ms.
      payload["latencia_ms"] =
          roundf((static_cast<float>(pingTotalRttMs) / pingReceived) * 100.0f) / 100.0f;
    } else {
      payload["latencia_ms"] = nullptr;  // sin respuestas: sin latencia
    }
  }
  payload["canal_medido"] = measuredChannel;
  payload["ventana_escucha_ms"] = SNIFF_WINDOW_MS;
  if (sniffOk) {
    JsonObject packetsByChannel = payload["paquetes_por_canal"].to<JsonObject>();
    packetsByChannel[String(measuredChannel)] = sniffPacketsCount;
    JsonObject bytesByChannel = payload["bytes_por_canal"].to<JsonObject>();
    bytesByChannel[String(measuredChannel)] = sniffBytesCount;
    // Ocupación del canal por tiempo de aire observado (%), con tope en 100.
    const float occupation =
        min(100.0f, sniffAirtimeUs * 100.0f / (SNIFF_WINDOW_MS * 1000.0f));
    payload["ocupacion_canal_pct"] = roundf(occupation * 100.0f) / 100.0f;
  }
  // Throughput de subida del POST del ciclo anterior; null en el primer
  // ciclo (aún no hay ningún POST medido). Ver lastUploadKbps.
  if (lastUploadKbps >= 0.0f) {
    payload["throughput_subida_kbps"] = roundf(lastUploadKbps * 100.0f) / 100.0f;
  } else {
    payload["throughput_subida_kbps"] = nullptr;
  }

  JsonArray networks = payload["networks"].to<JsonArray>();
  for (uint16_t i = 0; i < count; i++) {
    JsonObject network = networks.add<JsonObject>();
    network["ssid"] = WiFi.SSID(i);
    network["bssid"] = WiFi.BSSIDstr(i);
    network["rssi"] = WiFi.RSSI(i);
    network["channel"] = WiFi.channel(i);
    network["encryption"] = encryptionName(WiFi.encryptionType(i));
    network["hidden"] = WiFi.SSID(i).length() == 0;
  }

  String requestBody;
  serializeJson(payload, requestBody);

  postScanToFlask(requestBody, makeDeviceId());
  WiFi.scanDelete();
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println();
  Serial.println("=== Enterprise Dashboard - ESP32 WiFi Scanner ===");
  Serial.printf("ID del dispositivo: %s\n", makeDeviceId().c_str());
  initWatchdog();
  WiFi.mode(WIFI_STA);
  wifiMaintain();  // primer intento de conexión (no bloqueante)
  lastScanAt = 0;  // escanear en cuanto el WiFi conecte por primera vez
}

void loop() {
  const bool connected = wifiMaintain();
  esp_task_wdt_reset();

  if (connected && otaStarted) {
    ArduinoOTA.handle();  // atiende peticiones OTA (no hace nada si no hay)
  }

  if (connected && !otaUpdating && millis() - lastScanAt >= SCAN_INTERVAL_MS) {
    sendScanToFlask();
    lastScanAt = millis();
  }

  delay(250);
}
