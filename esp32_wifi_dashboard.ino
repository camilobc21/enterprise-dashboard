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
 */

#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <ArduinoOTA.h>
#include <time.h>
#include <esp_task_wdt.h>
#include <esp_idf_version.h>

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

    const int statusCode = http.POST(requestBody);
    if (statusCode > 0) {
      Serial.printf("Respuesta del API: HTTP %d\n", statusCode);
      Serial.println(http.getString());
      http.end();
      if (statusCode >= 200 && statusCode < 300) {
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
