/**
 * ApiaryGuard - Arduino Nano Dual Mode (USB + Ethernet ENC28J60)
 * Uniwersalny firmware z automatyczną detekcją trybu połączenia
 * 
 * PRIORYTET: USB > Ethernet
 * 
 * Mikrokontroler sam sprawdza jak jest połączony i prowadzi komunikację
 * wybranym trybem. Preferuje USB nad Ethernet.
 * 
 * Wymagane biblioteki:
 * - UIPEthernet by Norbert Truchseß (dla ENC28J60)
 * - DHT sensor library by Adafruit
 * - ArduinoJson by Benoit Blanchon (v6 lub v7)
 * 
 * Połączenia pinów Arduino Nano:
 * Ethernet ENC28J60 (SPI): D10(CS), D11(MOSI), D12(MISO), D13(SCK)
 * HX711: DT->A0, SCK->A1
 * DHT22: DATA->D4
 * PWM: HEATER->D5, FAN->D6, PUMP->D9
 * Przekaźniki: RELAY1->D7, RELAY2->D8
 * Audio: MIC->A2, PIEZO->A3
 * SGP41 (I2C): SDA->A4, SCL->A5
 */

#include <SPI.h>
#include <UIPEthernet.h>
#include <DHT.h>
#include <Wire.h>
#include <string.h>

// ==================== KONFIGURACJA PINÓW ====================
// Ethernet SPI
#define ETH_CS_PIN    10

// HX711 (Waga)
#define HX711_DT    A0
#define HX711_SCK   A1

// DHT22
#define DHT_PIN     4

// PWM Efektory
#define HEATER_PWM  5
#define FAN_PWM     6
#define PUMP_PWM    9

// Przekaźniki
#define RELAY_1     7
#define RELAY_2     8

// Audio
#define MIC_PIN     A2
#define PIEZO_PIN   A3

// ==================== KONFIGURACJA SIECI ====================
byte mac[] = { 0xDE, 0xAD, 0xBE, 0xEF, 0xFE, 0xED };
IPAddress ip(192, 168, 1, 100);
IPAddress gateway(192, 168, 1, 1);
IPAddress subnet(255, 255, 255, 0);
UIPServer server(8080);

// ==================== OBIEKTY ====================
DHT dht(DHT_PIN, DHT22);

// ==================== ZMIENNE GLOBALNE ====================
enum CommunicationMode {
  MODE_USB,
  MODE_ETHERNET,
  MODE_NONE
};

CommunicationMode currentMode = MODE_NONE;
bool ethernetAvailable = false;
bool usbConnected = false;

// Debug i Error Handling
#define DEBUG_ENABLED true
#define ERROR_BUFFER_SIZE 64
char errorBuffer[ERROR_BUFFER_SIZE];
int errorCount = 0;
int warningCount = 0;
unsigned long lastErrorTime = 0;

// Sensor error tracking
struct SensorErrors {
  uint8_t dht_errors;
  uint8_t hx711_errors;
  uint8_t sgp41_errors;
  uint8_t audio_errors;
  uint8_t piezo_errors;
  uint8_t consecutive_failures;
} sensorErrors = {0, 0, 0, 0, 0, 0};

const uint8_t MAX_CONSECUTIVE_FAILURES = 5;  // Reset sensor after this many failures

unsigned long lastSensorRead = 0;
const unsigned long SENSOR_INTERVAL = 1000;  // 1 sekunda
// Heater interlock: a positive duty requires a recent, valid DHT22 sample.
bool dhtTemperatureValid = false;
unsigned long lastDhtGoodAt = 0;
const unsigned long DHT_MAX_AGE_MS = 5000;
unsigned long lastHeartbeat = 0;
const unsigned long HEARTBEAT_INTERVAL = 10000;  // 10 sekund

// Stan PWM do raportowania
struct PWMState {
  uint8_t heater;
  uint8_t fan;
  uint8_t pump;
} pwm_state = {0, 0, 0};

// Surowe dane z sensorów
struct RawSensorData {
  float temp_raw;           // Temperatura [°C]
  float hum_raw;            // Wilgotność [%]
  long weight_raw;          // Waga [surowe ADC]
  int audio_raw;            // Audio RMS
  int vibration_raw;        // Wibracje [ADC]
  int co2_raw;              // CO2 [ppm]
  int voc_raw;              // VOC Index
  uint8_t heater_pwm;       // 0-255
  uint8_t fan_pwm;          // 0-255
  uint8_t pump_pwm;         // 0-255
  uint8_t relay1_state;     // 0/1
  uint8_t relay2_state;     // 0/1
  unsigned long timestamp;  // ms since boot
  uint16_t free_ram;        // Diagnostyka
} sensors;

long weightOffset = 0;
bool weightAvailable = false;
const long HX711_TIMEOUT = 2147483647L;
bool sgpConnected = false;

// Bufor wejściowy dla komend USB
#define CMD_BUFFER_SIZE 128
char cmdBuffer[CMD_BUFFER_SIZE];
int cmdIndex = 0;

// ============================================================================
// FUNKCJE POMOCNICZE
// ============================================================================

uint16_t getFreeRam() {
  extern int __heap_start, *__brkval;
  int v;
  return (int)&v - (__brkval == 0 ? (int)&__heap_start : (int)__brkval);
}

/**
 * Debug print helper
 */
void debugPrint(const char* prefix, const String& message) {
  if (DEBUG_ENABLED) {
    Serial.print(F("["));
    Serial.print(prefix);
    Serial.print(F("] "));
    Serial.println(message);
  }
}

/**
 * Error logging with timestamp and count
 */
void logError(const char* component, const char* message) {
  errorCount++;
  lastErrorTime = millis();
  
  snprintf(errorBuffer, ERROR_BUFFER_SIZE, "%s: %s", component, message);
  
  Serial.print(F("[ERR #"));
  Serial.print(errorCount);
  Serial.print(F("] "));
  Serial.print(component);
  Serial.print(F(": "));
  Serial.println(message);
}

/**
 * Warning logging
 */
void logWarning(const char* component, const char* message) {
  warningCount++;
  
  Serial.print(F("[WARN #"));
  Serial.print(warningCount);
  Serial.print(F("] "));
  Serial.print(component);
  Serial.print(F(": "));
  Serial.println(message);
}

/**
 * Check sensor health and reset if needed
 */
bool checkSensorHealth(uint8_t& errorCounter, const char* sensorName) {
  errorCounter++;
  sensorErrors.consecutive_failures++;
  
  if (errorCounter >= MAX_CONSECUTIVE_FAILURES) {
    logError(sensorName, "Max failures reached, attempting reset");
    errorCounter = 0;
    sensorErrors.consecutive_failures = 0;
    return false;  // Sensor needs reset
  }
  
  if (sensorErrors.consecutive_failures >= MAX_CONSECUTIVE_FAILURES * 2) {
    logError("SYSTEM", "Multiple sensor failures detected");
  }
  
  return true;  // Continue operation
}

/**
 * Reset sensor error counters after successful read
 */
void resetSensorError(uint8_t& errorCounter) {
  errorCounter = 0;
  if (sensorErrors.consecutive_failures > 0) {
    sensorErrors.consecutive_failures--;
  }
}

/**
 * Detekcja połączenia USB
 * Na Arduino Nano (ATmega328) Serial jest zawsze "true" po begin(),
 * więc sprawdzamy czy host wysyła dane lub czy linie DTR/RTS są aktywne.
 */
bool detectUSB() {
  // Czekaj krótko na ewentualną aktywność z hosta USB
  unsigned long detectStart = millis();
  const unsigned long detectTimeout = 500;  // 500ms
  
  // Sprawdź czy jakieś dane przychodzą z USB
  while (millis() - detectStart < detectTimeout) {
    if (Serial.available() > 0) {
      // Host USB wysyła dane - połączenie aktywne
      return true;
    }
    delay(1);
  }
  
  // Alternatywnie: sprawdź czy port jest otwarty (DTR/RTS)
  // Na niektórych boardach Serial && Serial.dtr() działa
  // ale na ATmega328 nie ma dostępu do DTR/RTS
  
  // Jeśli brak aktywności, zakładamy brak hosta USB
  return false;
}

/**
 * Inicjalizacja Ethernet ENC28J60 z error handlingiem
 */
bool initEthernet() {
  debugPrint("ETH", "Inicjalizacja ENC28J60...");
  
  // UIPEthernet nie wymaga Ethernet.init() - CS jest ustawiany w begin()
  
  Ethernet.begin(mac, ip, gateway, subnet);
  delay(1500);

  // UIPEthernet w trybie statycznego IP zwraca void z begin().
  // Weryfikujemy konfigurację adresu i stan łącza zamiast sprawdzać kod zwrotny.
  IPAddress assignedIP = Ethernet.localIP();
  if (assignedIP != ip) {
    logError("ETH", "Nie udalo sie ustawic statycznego adresu IP");
    return false;
  }

  // Sprawdzenie linku przez odczyt statusu
  uint8_t linkStatus = Ethernet.linkStatus();
  if (linkStatus == 0) {
    logWarning("ETH", "Brak kabla sieciowego");
    return false;
  }
  
  Serial.print(F("Eth: IP = "));
  Serial.println(Ethernet.localIP());
  
  server.begin();
  debugPrint("ETH", "Server na porcie 8080");
  
  return true;
}

/**
 * Inicjalizacja HX711 z error handlingiem
 */
void initHX711() {
  pinMode(HX711_SCK, OUTPUT);
  pinMode(HX711_DT, INPUT);
  digitalWrite(HX711_SCK, LOW);
  delay(100);
  
  long offset = readHX711Raw();
  if (offset == HX711_TIMEOUT) {
    logError("HX711", "Failed to initialize - check wiring");
    sensorErrors.hx711_errors = MAX_CONSECUTIVE_FAILURES;
  } else {
    weightOffset = offset;
    resetSensorError(sensorErrors.hx711_errors);
    Serial.print(F("HX711 Offset: "));
    Serial.println(weightOffset);
  }
}

/**
 * Odczyt surowy HX711 (bez offsetu)
 */
long readHX711Raw() {
  unsigned long timeout = millis();
  while (digitalRead(HX711_DT) && (millis() - timeout < 200));
  if (digitalRead(HX711_DT)) return HX711_TIMEOUT;
  
  long value = 0;
  for (int i = 0; i < 24; i++) {
    digitalWrite(HX711_SCK, HIGH);
    value = value << 1;
    if (digitalRead(HX711_DT)) value++;
    digitalWrite(HX711_SCK, LOW);
  }
  digitalWrite(HX711_SCK, HIGH);
  digitalWrite(HX711_SCK, LOW);
  
  if (value & 0x800000L) value -= 0x1000000L;
  return value;
}

/**
 * Odczyt HX711 z odliczonym offsetem
 */
long readHX711() {
  long raw = readHX711Raw();
  return raw == HX711_TIMEOUT ? HX711_TIMEOUT : raw - weightOffset;
}

/**
 * Odczyt mikrofonu (RMS)
 */
int readMic() {
  long sum = 0;
  int samples = 64;
  for (int i = 0; i < samples; i++) {
    int val = analogRead(MIC_PIN);
    long diff = val - 512;
    sum += diff * diff;
    delayMicroseconds(200);
  }
  return sqrt(sum / samples);
}

/**
 * Odczyt piezo
 */
int readPiezo() {
  return analogRead(PIEZO_PIN);
}

/**
 * Ustawienie PWM
 */
void setPWM(int pin, int value, int pwmType) {
  uint8_t constrainedValue = constrain(value, 0, 255);
  // Fail closed for heater energization if the temperature sensor is invalid
  // or stale. A zero-duty command is always allowed as a de-energize action.
  if (pwmType == 0 && constrainedValue > 0 &&
      (!dhtTemperatureValid || (millis() - lastDhtGoodAt > DHT_MAX_AGE_MS))) {
    analogWrite(HEATER_PWM, 0);
    pwm_state.heater = 0;
    sensors.heater_pwm = 0;
    logWarning("HEATER", "Command rejected: DHT22 sample invalid or stale");
    return;
  }
  analogWrite(pin, constrainedValue);
  
  if (pwmType == 0) {
    pwm_state.heater = constrainedValue;
    sensors.heater_pwm = constrainedValue;
  } else if (pwmType == 1) {
    pwm_state.fan = constrainedValue;
    sensors.fan_pwm = constrainedValue;
  } else if (pwmType == 2) {
    pwm_state.pump = constrainedValue;
    sensors.pump_pwm = constrainedValue;
  }
}

/**
 * Ustawienie przekaźnika
 */
void setRelay(int relay, bool state) {
  digitalWrite(relay, state ? HIGH : LOW);
  if (relay == RELAY_1) {
    sensors.relay1_state = state ? 1 : 0;
  } else if (relay == RELAY_2) {
    sensors.relay2_state = state ? 1 : 0;
  }
}

/**
 * Odczyt SGP41 przez I2C z error handlingiem
 */
bool readSGP41() {
  // SGP41 does not measure CO2. Until its measurement protocol is
  // validated, expose unavailable readings rather than synthetic data.
  sensors.co2_raw = -1;
  sensors.voc_raw = -1;
  if (!sgpConnected) {
    return false;
  }
  
  Wire.beginTransmission(0x59);
  Wire.write((uint8_t)0x21);
  Wire.write((uint8_t)0x08);
  uint8_t err = Wire.endTransmission();
  
  if (err != 0) {
    sensorErrors.sgp41_errors++;
    #if DEBUG_ENABLED
    Serial.print(F("[SGP41] I2C write error: "));
    Serial.println(err);
    #endif
    return false;
  }
  
  delay(50);
  int available = Wire.requestFrom(0x59, (uint8_t)6);
  
  if (available < 6) {
    sensorErrors.sgp41_errors++;
    #if DEBUG_ENABLED
    Serial.print(F("[SGP41] I2C read error: got "));
    Serial.print(available);
    Serial.println(F(" bytes, expected 6"));
    #endif
    return false;
  }
  
  uint8_t data[6];
  for (int i = 0; i < 6; i++) {
    data[i] = Wire.read();
  }
  
  // The legacy command and response mapping are not validated for SGP41.
  // Fail closed rather than publish raw gas signals as CO2 or VOC indices.
  return false;
}

/**
 * Odczyt DHT22 z obsługa błędów
 */
bool readDHT22() {
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  
  if (isnan(t) || isnan(h)) {
    if (checkSensorHealth(sensorErrors.dht_errors, "DHT22")) {
      logWarning("DHT22", "Read failed, retrying next cycle");
    }
    dhtTemperatureValid = false;
    sensors.temp_raw = -99.9;
    sensors.hum_raw = -99.9;
    return false;
  }
  
  resetSensorError(sensorErrors.dht_errors);
  dhtTemperatureValid = true;
  lastDhtGoodAt = millis();
  sensors.temp_raw = t;
  sensors.hum_raw = h;
  return true;
}

// Independent runtime interlock: de-energize an already-running heater as
// soon as DHT22 becomes invalid or its last valid sample expires.
void enforceHeaterSafety() {
  const bool sampleExpired = !dhtTemperatureValid ||
      (millis() - lastDhtGoodAt > DHT_MAX_AGE_MS);
  if (sampleExpired && pwm_state.heater > 0) {
    analogWrite(HEATER_PWM, 0);
    pwm_state.heater = 0;
    sensors.heater_pwm = 0;
    logWarning("HEATER", "Output forced OFF: DHT22 invalid or stale");
  }
}

/**
 * Odczyt wszystkich sensorów z error handlingiem
 */
void readAllSensors() {
  unsigned long readStart = millis();
  int successCount = 0;
  int failCount = 0;
  
  // DHT22
  if (readDHT22()) {
    successCount++;
  } else {
    failCount++;
  }
  
  // HX711
  long weightVal = readHX711();
  weightAvailable = weightVal != HX711_TIMEOUT;
  if (weightAvailable) {
    sensors.weight_raw = weightVal;
    resetSensorError(sensorErrors.hx711_errors);
    successCount++;
  } else {
    if (checkSensorHealth(sensorErrors.hx711_errors, "HX711")) {
      logWarning("HX711", "Invalid reading");
    }
    failCount++;
  }
  
  // Audio
  int audioVal = readMic();
  if (audioVal >= 0) {
    sensors.audio_raw = audioVal;
    resetSensorError(sensorErrors.audio_errors);
    successCount++;
  } else {
    if (checkSensorHealth(sensorErrors.audio_errors, "MIC")) {
      logWarning("MIC", "Read failed");
    }
    failCount++;
  }
  
  // Piezo
  int piezoVal = readPiezo();
  if (piezoVal >= 0) {
    sensors.vibration_raw = piezoVal;
    resetSensorError(sensorErrors.piezo_errors);
    successCount++;
  } else {
    if (checkSensorHealth(sensorErrors.piezo_errors, "PIEZO")) {
      logWarning("PIEZO", "Read failed");
    }
    failCount++;
  }
  
  // SGP41
  if (readSGP41()) {
    resetSensorError(sensorErrors.sgp41_errors);
    successCount++;
  } else {
    if (sgpConnected) {  // Only warn if we think sensor should be there
      if (checkSensorHealth(sensorErrors.sgp41_errors, "SGP41")) {
        logWarning("SGP41", "I2C read failed");
      }
    }
    failCount++;
  }
  
  // Metadane
  sensors.timestamp = millis();
  sensors.free_ram = getFreeRam();
  
  // Debug: raport z czytania sensorów
  #if DEBUG_ENABLED
  if (failCount > 0) {
    Serial.print(F("[SENSOR] Read: "));
    Serial.print(successCount);
    Serial.print(F(" OK, "));
    Serial.print(failCount);
    Serial.print(F(" failed ("));
    Serial.print(millis() - readStart);
    Serial.println(F("ms)"));
  }
  #endif
  
  // Check for systemic issues
  if (failCount >= 4) {
    logError("SYSTEM", "Multiple sensor failures detected");
  }
}

// ============================================================================
// KOMUNIKACJA USB
// ============================================================================

/**
 * Wysyłanie danych przez USB w formacie JSON
 */
void sendUSBData() {
  Serial.print(F("{\"temp\":")); Serial.print(sensors.temp_raw, 1);
  Serial.print(F(",\"hum\":")); Serial.print(sensors.hum_raw, 1);
  Serial.print(F(",\"weight_raw\":"));
  if (weightAvailable) Serial.print(sensors.weight_raw); else Serial.print(F("null"));
  Serial.print(F(",\"weight_calibrated\":false"));
  Serial.print(F(",\"audio\":")); Serial.print(sensors.audio_raw);
  Serial.print(F(",\"vibration\":")); Serial.print(sensors.vibration_raw);
  Serial.print(F(",\"co2\":null,\"co2_available\":false"));
  Serial.print(F(",\"voc\":null,\"voc_available\":false"));
  Serial.print(F(",\"heater\":")); Serial.print(sensors.heater_pwm);
  Serial.print(F(",\"fan\":")); Serial.print(sensors.fan_pwm);
  Serial.print(F(",\"pump\":")); Serial.print(sensors.pump_pwm);
  Serial.print(F(",\"relay1\":")); Serial.print(sensors.relay1_state);
  Serial.print(F(",\"relay2\":")); Serial.print(sensors.relay2_state);
  Serial.print(F(",\"ts\":")); Serial.print(sensors.timestamp);
  Serial.print(F(",\"ram\":")); Serial.print(sensors.free_ram);
  Serial.println('}');
}

/**
 * Obsługa komend USB
 */
static bool parseUSBValue(const char* input, unsigned int maximum, int& value) {
  if (!*input) return false;
  unsigned int parsed = 0;
  while (*input) {
    if (*input < '0' || *input > '9') return false;
    unsigned int digit = *input++ - '0';
    if (parsed > maximum / 10 || (parsed == maximum / 10 && digit > maximum % 10)) return false;
    parsed = parsed * 10 + digit;
  }
  value = (int)parsed;
  return true;
}

void handleUSBCommand(const char* cmd) {
  
  if (strncmp(cmd, "SET_HEATER:", 11) == 0) {
    int val;
    if (!parseUSBValue(cmd + 11, 255, val)) { Serial.println(F("ERR: Invalid PWM")); return; }
    setPWM(HEATER_PWM, val, 0);
    Serial.print(F("OK: Heater=")); Serial.println(val);
  } else if (strncmp(cmd, "SET_FAN:", 8) == 0) {
    int val;
    if (!parseUSBValue(cmd + 8, 255, val)) { Serial.println(F("ERR: Invalid PWM")); return; }
    setPWM(FAN_PWM, val, 1);
    Serial.print(F("OK: Fan=")); Serial.println(val);
  } else if (strncmp(cmd, "SET_PUMP:", 9) == 0) {
    int val;
    if (!parseUSBValue(cmd + 9, 255, val)) { Serial.println(F("ERR: Invalid PWM")); return; }
    setPWM(PUMP_PWM, val, 2);
    Serial.print(F("OK: Pump=")); Serial.println(val);
  } else if (strncmp(cmd, "SET_RELAY1:", 11) == 0) {
    int val;
    if (!parseUSBValue(cmd + 11, 1, val)) { Serial.println(F("ERR: Invalid relay state")); return; }
    setRelay(RELAY_1, val);
    Serial.print(F("OK: Relay1=")); Serial.println(sensors.relay1_state);
  } else if (strncmp(cmd, "SET_RELAY2:", 11) == 0) {
    int val;
    if (!parseUSBValue(cmd + 11, 1, val)) { Serial.println(F("ERR: Invalid relay state")); return; }
    setRelay(RELAY_2, val);
    Serial.print(F("OK: Relay2=")); Serial.println(sensors.relay2_state);
  } else if (strcmp(cmd, "CALIB_WEIGHT") == 0) {
    long offset = readHX711Raw();
    if (offset == HX711_TIMEOUT) { Serial.println(F("ERR: HX711 unavailable")); return; }
    weightOffset = offset;
    weightAvailable = false;
    Serial.println(F("OK: Weight tared"));
  } else if (strcmp(cmd, "STATUS") == 0) {
    sendUSBData();
  } else if (strcmp(cmd, "HELP") == 0) {
    Serial.println(F("Commands:"));
    Serial.println(F("  SET_HEATER:<0-255>"));
    Serial.println(F("  SET_FAN:<0-255>"));
    Serial.println(F("  SET_PUMP:<0-255>"));
    Serial.println(F("  SET_RELAY1:<0|1>"));
    Serial.println(F("  SET_RELAY2:<0|1>"));
    Serial.println(F("  CALIB_WEIGHT"));
    Serial.println(F("  STATUS"));
    Serial.println(F("  HELP"));
  } else {
    Serial.println(F("ERR: Unknown command. Send HELP."));
  }
}

/**
 * Obsługa wejścia USB
 */
void handleUSBInput() {
  static bool discardLine = false;
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      if (discardLine) {
        discardLine = false;
        cmdIndex = 0;
        Serial.println(F("ERR: Command too long"));
      } else if (cmdIndex > 0) {
        cmdBuffer[cmdIndex] = '\0';
        const char* cmd = cmdBuffer;
        cmdIndex = 0;
        Serial.print(F("> "));
        Serial.println(cmd);
        handleUSBCommand(cmd);
        Serial.println();
      }
    } else if (!discardLine) {
      if (cmdIndex < CMD_BUFFER_SIZE - 1) {
        cmdBuffer[cmdIndex++] = c;
      } else {
        discardLine = true;
        cmdIndex = 0;
      }
    }
  }
}

/**
 * Wysyłanie heartbeat przez USB z diagnostyką
 */
void sendUSBHeartbeat() {
  Serial.print(F("[HB] USB Mode | Uptime: "));
  Serial.print(millis() / 1000);
  Serial.print(F("s | Err: "));
  Serial.print(errorCount);
  Serial.print(F("/Warn: "));
  Serial.print(warningCount);
  
  if (sensorErrors.consecutive_failures > 0) {
    Serial.print(F(" | SensorFail: "));
    Serial.print(sensorErrors.consecutive_failures);
  }
  
  uint16_t ram = getFreeRam();
  if (ram < 200) {
    Serial.print(F(" | [LOW RAM] "));
  }
  Serial.print(F(" | RAM: "));
  Serial.print(ram);
  Serial.println(F("B"));
}

// ============================================================================
// KOMUNIKACJA ETHERNET
// ============================================================================

/**
 * Wysyłanie JSON przez Ethernet
 */
void sendEthernetJSON(EthernetClient& client) {
  client.println(F("HTTP/1.1 200 OK"));
  client.println(F("Content-Type: application/json"));
  client.println(F("Connection: close"));
  client.println();
  client.print(F("{\"temp_raw\":"));
  if (isnan(sensors.temp_raw) || isinf(sensors.temp_raw)) client.print(F("null")); else client.print(sensors.temp_raw, 1);
  client.print(F(",\"hum_raw\":"));
  if (isnan(sensors.hum_raw) || isinf(sensors.hum_raw)) client.print(F("null")); else client.print(sensors.hum_raw, 1);
  client.print(F(",\"weight_raw\":"));
  if (weightAvailable) client.print(sensors.weight_raw); else client.print(F("null"));
  client.print(F(",\"weight_calibrated\":false,\"co2_raw\":null,\"co2_available\":false,\"voc_raw\":null,\"voc_available\":false"));
  client.print(F(",\"audio_raw\":")); client.print(sensors.audio_raw);
  client.print(F(",\"vibration_raw\":")); client.print(sensors.vibration_raw);
  client.print(F(",\"heater_pwm\":")); client.print(sensors.heater_pwm);
  client.print(F(",\"fan_pwm\":")); client.print(sensors.fan_pwm);
  client.print(F(",\"pump_pwm\":")); client.print(sensors.pump_pwm);
  client.print(F(",\"relay1\":")); client.print(sensors.relay1_state);
  client.print(F(",\"relay2\":")); client.print(sensors.relay2_state);
  client.print(F(",\"timestamp\":")); client.print(sensors.timestamp);
  client.print(F(",\"free_ram\":")); client.print(sensors.free_ram);
  client.println('}');
  client.stop();
}

/**
 * Wysyłanie odpowiedzi HTTP
 */
void sendHTTPResponse(EthernetClient& client, const char* contentType, const char* content) {
  const size_t length = strlen_P(content);
  client.println(F("HTTP/1.1 200 OK"));
  client.print(F("Content-Type: ")); client.println(contentType);
  client.println(F("Connection: close"));
  client.print(F("Content-Length: ")); client.println(length);
  client.println();
  for (size_t i = 0; i < length; ++i) client.write(pgm_read_byte(content + i));
  client.stop();
}

/**
 * Obsługa serwera HTTP
 */
void handleEthernetServer() {
  EthernetClient client = server.available();
  if (!client) return;
  
  unsigned long timeout = millis();
  while (!client.available() && (millis() - timeout < 1000)) delay(1);
  if (!client.available()) { client.stop(); return; }
  
  char request[96];
  size_t used = 0;
  bool complete = false;
  unsigned long started = millis();
  while (millis() - started < 1000 && client.connected()) {
    if (!client.available()) { delay(1); continue; }
    int ch = client.read();
    if (ch == '\n') { complete = true; break; }
    if (ch == '\r') continue;
    if (ch < 32 || ch > 126 || used >= sizeof(request) - 1) break;
    request[used++] = (char)ch;
  }
  if (!complete) { client.stop(); return; }
  request[used] = '\0';
  
  // Legacy HTTP actuator routes were unauthenticated GET requests and had
  // no Nano-side safety interlock. Fail closed until the authenticated command
  // protocol and independent actuator safety checks are implemented.
  if (strncmp(request, "GET /heater/", 12) == 0 ||
      strncmp(request, "GET /fan/", 9) == 0 ||
      strncmp(request, "GET /pump/", 10) == 0 ||
      strncmp(request, "GET /api/cmd?", 13) == 0) {
    client.println(F("HTTP/1.1 403 Forbidden"));
    client.println(F("Content-Type: application/json"));
    client.println(F("Connection: close"));
    const char* errorBody = "{\"error\":\"legacy_control_disabled\"}";
    client.print(F("Content-Length: "));
    client.println(strlen(errorBody));
    client.println();
    client.print(errorBody);
    client.stop();
  }
  // API RAW
  else if (strstr(request, "/api/raw") != nullptr || strstr(request, "/status") != nullptr) {
    readAllSensors();
    sendEthernetJSON(client);
  }
  // Strona główna
  else if (strcmp(request, "GET / HTTP/1.1") == 0 || strstr(request, "/index.html") != nullptr) {
    static const char page[] PROGMEM =
      "<!doctype html><meta charset=utf-8><title>ApiaryGuard Nano</title>"
      "<h1>ApiaryGuard Nano</h1><pre id=d>Loading...</pre>"
      "<script>setInterval(()=>fetch('/api/raw').then(r=>r.json())"
      ".then(x=>d.textContent=JSON.stringify(x,null,2)),2000);</script>";
    sendHTTPResponse(client, "text/html", page);
  }
  else {
    client.println(F("HTTP/1.1 404 Not Found"));
    client.println(F("Connection: close"));
    client.println();
    client.stop();
  }
}

/**
 * Wysyłanie heartbeat przez Ethernet (log) z diagnostyką
 */
void sendEthernetHeartbeat() {
  Serial.print(F("[HB] ETH Mode | IP: "));
  Serial.print(Ethernet.localIP());
  Serial.print(F(" | Uptime: "));
  Serial.print(millis() / 1000);
  Serial.print(F("s | Err: "));
  Serial.print(errorCount);
  Serial.print(F("/Warn: "));
  Serial.print(warningCount);
  
  uint16_t ram = getFreeRam();
  if (ram < 200) {
    Serial.print(F(" | [LOW RAM] "));
  }
  Serial.print(F(" | RAM: "));
  Serial.print(ram);
  Serial.println(F("B"));
}

// ============================================================================
// SETUP
// ============================================================================

void setup() {
  // Inicjalizacja Serial (USB) - zawsze pierwsza
  Serial.begin(115200);
  
  // Czekaj na port USB (max 3 sekundy)
  unsigned long usbWaitStart = millis();
  while (!Serial && (millis() - usbWaitStart < 3000)) {
    delay(10);
  }
  
  Serial.println(F(""));
  Serial.println(F("=== ApiaryGuard Nano ==="));
  Serial.println(F("Dual Mode: USB + Ethernet"));
  Serial.println(F("Priority: USB > Ethernet"));
  Serial.println(F("Version: 2.1 with Debug & Error Handling"));
  Serial.println(F(""));
  
  // Sprawdź dostępność USB
  usbConnected = detectUSB();
  if (usbConnected) {
    debugPrint("USB", "Podlaczono");
  } else {
    debugPrint("USB", "Nie wykryto");
  }
  
  // Inicjalizacja pinów
  pinMode(HEATER_PWM, OUTPUT);
  pinMode(FAN_PWM, OUTPUT);
  pinMode(PUMP_PWM, OUTPUT);
  pinMode(RELAY_1, OUTPUT);
  pinMode(RELAY_2, OUTPUT);
  analogWrite(HEATER_PWM, 0);
  analogWrite(FAN_PWM, 0);
  analogWrite(PUMP_PWM, 0);
  digitalWrite(RELAY_1, LOW);
  digitalWrite(RELAY_2, LOW);
  
  // DHT22
  dht.begin();
  
  // HX711
  initHX711();
  
  // I2C dla SGP41
  Wire.begin();
  Wire.beginTransmission(0x59);
  sgpConnected = (Wire.endTransmission() == 0);
  Serial.print(F("SGP41: "));
  Serial.println(sgpConnected ? "OK" : "Not found");
  
  // Automatyczna detekcja trybu komunikacji
  // PRIORYTET: USB > Ethernet
  if (usbConnected) {
    currentMode = MODE_USB;
    Serial.println(F(""));
    Serial.println(F(">>> Tryb: USB <<<"));
    Serial.println(F("Send HELP for commands."));
    Serial.println(F(""));
  } else {
    // Spróbuj Ethernet
    ethernetAvailable = initEthernet();
    if (ethernetAvailable) {
      currentMode = MODE_ETHERNET;
      Serial.println(F(""));
      Serial.println(F(">>> Tryb: ETHERNET <<<"));
      Serial.println(F(""));
    } else {
      currentMode = MODE_NONE;
      Serial.println(F(""));
      Serial.println(F(">>> Brak dostepnej komunikacji <<<"));
      Serial.println(F(""));
    }
  }
  
  Serial.print(F("RAM free: "));
  Serial.println(getFreeRam());
  Serial.print(F("Error/Warning counters: "));
  Serial.print(errorCount);
  Serial.print(F("/"));
  Serial.println(warningCount);
  Serial.println(F("======================="));
  Serial.println(F(""));
}

// ============================================================================
// LOOP
// ============================================================================

void loop() {
  unsigned long now = millis();
  enforceHeaterSafety();
  
  // Obsługa trybu USB (priorytet)
  if (currentMode == MODE_USB) {
    // Obsługa komend USB
    handleUSBInput();
    
    // Odczyt sensorów
    if (now - lastSensorRead >= SENSOR_INTERVAL) {
      readAllSensors();
      sendUSBData();
      lastSensorRead = now;
      
      // Debug output
      Serial.print(F("[SENSOR] T:")); Serial.print(sensors.temp_raw);
      Serial.print(F(" H:")); Serial.print(sensors.hum_raw);
      Serial.print(F(" W:")); Serial.print(sensors.weight_raw);
      Serial.print(F(" A:")); Serial.print(sensors.audio_raw);
      Serial.print(F(" V:")); Serial.print(sensors.vibration_raw);
      Serial.print(F(" CO2:")); Serial.print(sensors.co2_raw);
      Serial.print(F(" VOC:")); Serial.println(sensors.voc_raw);
    }
    
    // Heartbeat
    if (now - lastHeartbeat >= HEARTBEAT_INTERVAL) {
      sendUSBHeartbeat();
      lastHeartbeat = now;
    }
  }
  // Obsługa trybu Ethernet
  else if (currentMode == MODE_ETHERNET) {
    // Odczyt sensorów
    if (now - lastSensorRead >= SENSOR_INTERVAL) {
      readAllSensors();
      lastSensorRead = now;
      
      // Debug output przez Serial (jeśli dostępny)
      Serial.print(F("[SENSOR] T:")); Serial.print(sensors.temp_raw);
      Serial.print(F(" H:")); Serial.print(sensors.hum_raw);
      Serial.print(F(" W:")); Serial.print(sensors.weight_raw);
      Serial.print(F(" RAM:")); Serial.println(sensors.free_ram);
    }
    
    // Obsługa serwera HTTP
    handleEthernetServer();
    
    // Heartbeat
    if (now - lastHeartbeat >= HEARTBEAT_INTERVAL) {
      sendEthernetHeartbeat();
      lastHeartbeat = now;
    }
  }
  // Tryb awaryjny - brak komunikacji
  else {
    // Spróbuj ponownie wykryć USB
    if (!usbConnected && detectUSB()) {
      Serial.println(F(""));
      Serial.println(F("USB podlaczono! Przelaczanie w tryb USB..."));
      currentMode = MODE_USB;
      usbConnected = true;
    }
    // Spróbuj ponownie inicjalizować Ethernet
    else if (!ethernetAvailable) {
      ethernetAvailable = initEthernet();
      if (ethernetAvailable) {
        Serial.println(F(""));
        Serial.println(F("Ethernet dostepny! Przelaczanie w tryb ETH..."));
        currentMode = MODE_ETHERNET;
      }
    }
    
    // Odczyt sensorów (działa niezależnie)
    if (now - lastSensorRead >= SENSOR_INTERVAL) {
      readAllSensors();
      lastSensorRead = now;
    }
    
    delay(100);
  }
  
  delay(10);
}
