# Firmware ESP32 para Enterprise Dashboard

El firmware está en el archivo [`esp32_wifi_dashboard.ino`](./esp32_wifi_dashboard.ino). Escanea las redes WiFi visibles y envía un objeto JSON por HTTP al servicio Flask que se ejecuta en el computador.

## 1. Requisitos

Necesitas un ESP32 compatible, Arduino IDE (o `arduino-cli`), el paquete **ESP32 by Espressif Systems** núcleo Arduino **3.3.13** (ESP-IDF 5.5: el watchdog usa su API; en el núcleo 2.x el código incluye la variante antigua) y la librería **ArduinoJson 7.x** (7.4.3 verificado). **ArduinoOTA** viene incluida en el núcleo ESP32, sin instalación aparte. En Arduino IDE puedes instalar ArduinoJson desde `Sketch > Include Library > Manage Libraries`.

En `Tools > Board` selecciona el modelo correcto: **`ESP32 Dev Module`**. Selecciona también el puerto COM que corresponda al ESP32 y una velocidad de carga de 115200 baudios.

Compilación verificada 2026-12-07 (ver [`docs/firmware.md`](./docs/firmware.md)): `arduino-cli compile --fqbn esp32:esp32:esp32` con núcleo 3.3.13 y ArduinoJson 7.4.3 compila sin errores ni warnings: programa 1.128.495 bytes (86%), RAM global 54.300 bytes (16%).

## 2. Configurar el archivo

Abre `esp32_wifi_dashboard.ino` y cambia estas constantes:

```cpp
const char* WIFI_SSID = "NOMBRE_DE_TU_WIFI";
const char* WIFI_PASSWORD = "CONTRASENA_DE_TU_WIFI";
const char* API_URL = "http://192.168.1.100:5000/api/scan";
const char* API_KEY = "CAMBIA_ESTA_CLAVE";
const char* OTA_PASSWORD = "TU_CLAVE_OTA";  // solo si vas a usar la OTA (ver §9)
```

`API_KEY` debe ser el mismo valor que `ESP32_API_KEY` en el `.env` de Flask; sin él, Flask responde `401`. Nunca subas el archivo con la clave real a un repositorio público.

Si tu zona horaria no es Colombia (UTC-5), ajusta también `GMT_OFFSET_SEC` (por ejemplo, UTC+1 = `3600`).

En `API_URL`, reemplaza `192.168.1.100` por la dirección IPv4 local del computador donde se está ejecutando Flask. En Windows puedes verla con:

```cmd
ipconfig
```

Usa la dirección **IPv4** de la misma interfaz de red que utiliza el ESP32. No uses `localhost` ni `127.0.0.1`, porque desde el ESP32 esas direcciones apuntan al propio ESP32, no al computador.

El ESP32 enviará un escaneo cada 30 segundos. Para cambiar el intervalo, modifica `SCAN_INTERVAL_MS`.

## 3. Formato enviado al API Flask

El ESP32 hace un `POST` a `/api/scan` con `Content-Type: application/json`. El cuerpo tiene esta estructura:

```json
{
  "device_id": "esp32-1234567890AB",
  "source": "esp32",
  "ip_address": "192.168.1.120",
  "rssi_connected": -48,
  "timestamp_ms": 123456,
  "timestamp_epoch": 1796640000,
  "timestamp_iso": "2026-12-07T21:20:00Z",
  "network_count": 4,
  "networks": [
    {
      "ssid": "MiRed",
      "bssid": "AA:BB:CC:DD:EE:FF",
      "rssi": -52,
      "channel": 6,
      "encryption": "WPA2-PSK",
      "hidden": false
    }
  ]
}
```

`timestamp_ms` es el tiempo desde el encendido (se mantiene por compatibilidad). `timestamp_epoch` y `timestamp_iso` son la hora real sincronizada por NTP (`pool.ntp.org`); si el NTP aún no sincronizó, no se envían. **Nota:** el servidor Flask guarda su propia hora al persistir en MySQL e ignora los campos de hora del ESP32; los campos NTP son informativos.

Tu servicio Flask debe aceptar el `POST`, guardar o procesar el escaneo y responder con un código HTTP `2xx`, preferiblemente `200` o `201`. Como referencia, una ruta mínima sería:

```python
from flask import Flask, jsonify, request

app = Flask(__name__)
latest_scan = None

@app.post("/api/scan")
def receive_scan():
    global latest_scan
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or not isinstance(payload.get("networks"), list):
        return jsonify({"ok": False, "error": "JSON de escaneo inválido"}), 400

    latest_scan = payload
    return jsonify({
        "ok": True,
        "received": len(payload["networks"]),
        "device_id": payload.get("device_id")
    }), 201

@app.get("/api/health")
def health():
    return jsonify({"ok": True, "status": "running"})

if __name__ == "__main__":
    # 0.0.0.0 es necesario para aceptar conexiones del ESP32 por la LAN.
    app.run(host="0.0.0.0", port=5000, debug=False)
```

El repositorio ya incluye un servidor Flask completo en `app.py`: recibe `/api/scan`, guarda cada escaneo en MySQL/XAMPP y expone `/api/dashboard`. Antes de iniciarlo, instala las dependencias desde la raíz del proyecto:

```cmd
pip install -r requirements.txt
python app.py
```

Para que el dashboard Node/Express consuma los datos, la ruta `/api/dashboard` de Flask devuelve las claves `ultimo_escaneo`, `redes`, `canales`, `alertas`, `prediccion` e `historico`.

## 4. Probar la conexión

Primero inicia Flask en el computador y verifica desde el mismo computador:

```cmd
curl http://127.0.0.1:5000/api/health
```

Después verifica desde otro dispositivo de la red que el puerto sea accesible usando la IP LAN del computador. Si Windows Firewall pregunta, permite Python en redes privadas o crea una regla de entrada para TCP 5000.

Carga el programa al ESP32 y abre `Tools > Serial Monitor` a **115200 baudios**. Una ejecución correcta se parece a esto:

```text
Watchdog activo (timeout 30 s).
WiFi conectado. IP del ESP32: 192.168.1.120
NTP: sincronizando hora con pool.ntp.org...
Iniciando escaneo WiFi...
Redes encontradas: 4. Enviando: 4.
Respuesta del API: HTTP 201
```

## 5. Comportamiento del firmware

- **Reconexión WiFi no bloqueante:** si el WiFi cae, el ESP32 reintenta solo con backoff creciente (5 s, 15 s, 30 s) sin bloquear el escaneo ni el resto del programa. Verás `No se pudo conectar al WiFi. Reintentando en 15 s (fallo 2).` en el monitor serie.
- **Watchdog (30 s):** si el programa se cuelga (por ejemplo, en una red que no responde), el ESP32 se reinicia solo y vuelve a escanear. Si ves reinicios repetidos durante POST lentos, el timeout del watchdog del núcleo Arduino puede haber quedado en sus 5 s por defecto: revisa el comentario de `initWatchdog()` en el `.ino`.
- **Reintentos del POST:** si el envío a Flask falla (sin WiFi, error de conexión o HTTP 5xx), reintenta hasta 3 veces con espera creciente (1 s, 3 s, 5 s) y registra cada fallo por Serial. Los errores HTTP 4xx (401 por clave incorrecta, 400 por JSON inválido) **no** se reintentan. Si tras los 3 intentos sigue fallando, el escaneo se descarta y queda registrado: nunca se pierde en silencio.
- **Hora real (NTP):** tras conectar, el ESP32 sincroniza la hora con `pool.ntp.org` y la envía como `timestamp_epoch` y `timestamp_iso` (UTC). El servidor Flask usa su propia hora para MySQL.
- **ArduinoJson 7:** el código usa `JsonDocument` (API de ArduinoJson 7, migrado 2026-12-07 desde `DynamicJsonDocument` de v6). Requiere ArduinoJson >= 7.0.0; con la v6 ya no compila.
- **OTA por WiFi:** con `OTA_PASSWORD` puesta, el ESP32 acepta actualizaciones por red (ver §9). Sin contraseña la OTA está desactivada y el comportamiento es el de siempre.

## 6. Errores frecuentes

### `HTTP 404`

La dirección IP es correcta, pero Flask no tiene registrada la ruta `/api/scan`, o la ruta configurada en `API_URL` no coincide con la ruta real. Confirma que el endpoint exista.

### `HTTP -1`, timeout o `connection refused`

Revisa que Flask esté iniciado con `host="0.0.0.0"`, que el ESP32 esté en la misma red, que el puerto sea el correcto y que Windows Firewall permita las conexiones entrantes.

### No se conecta al WiFi

Verifica SSID y contraseña. El ESP32 clásico solo puede conectarse a redes de **2.4 GHz**; una red exclusivamente de 5 GHz no funcionará.

### `ArduinoJson.h: No such file or directory`

Instala ArduinoJson desde el gestor de librerías de Arduino IDE y vuelve a compilar.

### `undefined reference to app_main`

Este error normalmente indica una instalación dañada o mezclada del núcleo ESP32, no un error del código. En Arduino IDE elimina y reinstala el paquete **esp32 by Espressif Systems** desde `Boards Manager`. Reinicia Arduino IDE, selecciona nuevamente `ESP32 Dev Module` y compila otra vez. No mezcles archivos de una instalación antigua de ESP-IDF con el paquete de Arduino.

## 7. Retención de datos (purga de escaneos antiguos)

Un escaneo cada 30 s genera ~40.000 escrituras al día en MySQL. El script [`scripts/purge-old-scans.py`](./scripts/purge-old-scans.py) borra los escaneos de más de 90 días y sus filas dependientes (`wifi_scans`, `wifi_channels`, `wifi_alerts`, `wifi_predictions`). Usa `DATABASE_URL` del entorno y es **dry-run por defecto** (solo cuenta, no borra):

```bash
python scripts/purge-old-scans.py            # ver qué se borraría
python scripts/purge-old-scans.py --apply    # borrar de verdad
python scripts/purge-old-scans.py --apply --days 180
```

Para programarlo cada domingo a las 04:00 (cron del host, con el `.env` cargado):

```cron
0 4 * * 0 cd /ruta/a/enterprise-dashboard && set -a && . .env && set +a && python scripts/purge-old-scans.py --apply >> logs/purge.log 2>&1
```

## 8. Seguridad

El firmware transmite los nombres y metadatos de las redes visibles. Úsalo únicamente en redes propias o con autorización. Para una red no confiable, añade autenticación al endpoint Flask y HTTPS antes de enviar información de producción; esta versión usa HTTP local para facilitar las pruebas con ESP32.

## 9. Actualización OTA (por WiFi, sin cable USB)

1. Pon una contraseña propia en `OTA_PASSWORD` en el `.ino` (mientras siga en `CAMBIA_LA_CLAVE_OTA` la OTA está desactivada).
2. Carga el programa **una vez por USB** con esa contraseña puesta.
3. Cuando el ESP32 conecte al WiFi, aparecerá en Arduino IDE en `Tools > Port` como puerto de red con el nombre del dispositivo (por ejemplo `esp32-XXXXXXXXXXXX`; cambia `OTA_HOSTNAME` si quieres otro nombre).
4. Para actualizar: selecciona ese puerto de red y pulsa Upload como siempre. Arduino IDE pedirá la contraseña de `OTA_PASSWORD`.

Durante la actualización el ESP32 no escanea ni envía nada, y el watchdog se alimenta en cada avance para que no reinicie el equipo a mitad de la escritura flash. Si la OTA falla, el ESP32 sigue con el firmware anterior y lo registra por Serial.

Notas:

- La OTA usa el esquema de particiones por defecto del núcleo ESP32, que ya trae dos particiones de aplicación (necesarias para OTA). No cambies el esquema a `huge_app`: solo tiene una partición de aplicación y la OTA dejaría de funcionar.
- El programa ocupa el 86% de una partición de aplicación (1.128.495 de 1.310.720 bytes). Si crece por encima del 100%, ni la carga por USB con ese esquema ni la OTA cabrán: habría que reducir el programa o cambiar el esquema de particiones.
- La OTA no tiene cifrado: cualquiera en tu red WiFi que conozca la contraseña puede reprogramar el ESP32. Úsala solo en tu red de confianza y con una contraseña distinta de la del WiFi y de `API_KEY`.
- La primera carga siempre es por USB; la OTA solo sirve para actualizar un ESP32 que ya tiene este firmware con OTA activada.
