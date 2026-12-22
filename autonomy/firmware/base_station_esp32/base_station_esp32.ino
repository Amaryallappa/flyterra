/* HecTerra base station — ESP32 controller firmware
 * ============================================================================
 *
 * Runs the station's electronics and exposes them as a small HTTP/JSON API on
 * the station's WiFi. The Python controller (station/esp32_link.py) drives it.
 *
 * WHY THE DOSE LOOP LIVES HERE AND NOT IN PYTHON
 * ----------------------------------------------
 * Metering pesticide means stepping a peristaltic pump while watching a load
 * cell and deciding, mid-dose, whether liquid is actually moving. Putting WiFi
 * latency inside that loop would be unsafe and unreliable. So /dispense runs
 * the whole segmented dose here, on the metal: the ESP32 pumps a chunk, weighs,
 * pumps the next, and abandons the rest the moment the weight stops falling —
 * which is what a blocked tube or an empty cartridge looks like.
 *
 * The ESP32 deliberately does NOT decide whether a dose was correct. It reports
 * steps commanded, steps actually emitted, and weight before/after. Python owns
 * the chemical densities, so Python converts weight to volume and returns the
 * verdict. Keeping the judgement in one place means the audit trail and the
 * rule that produced it can never drift apart.
 *
 * If WiFi drops mid-dose, the dose still finishes (or aborts) correctly and the
 * result is latched in `lastDispense[]` for collection when the link returns.
 * Nothing is left half-pumped.
 *
 * HARDWARE (ESP32-WROOM-32)
 * -------------------------
 *   8 x A4988/DRV8825 stepper drivers  — STEP+DIR per pump, shared /ENABLE
 *   8 x HX711 24-bit ADC               — shared SCK, one DOUT each
 *                                        !! 100 kg load cells, not 50 kg:
 *                                        a full WDG cartridge is ~63 kg + tare
 *   1 x water pump relay + hall flow meter (interrupt)
 *   3 x charger slots: relay + INA219 over I2C
 *   1 x roof: 2 relays + 2 limit switches
 *   1 x dock: IR presence, coupler solenoid, drone tank float sensor
 *
 * The GPIO map below is the reference wiring. Change the pins, not the logic.
 *
 * LIBRARIES
 *   WiFi.h, WebServer.h, ArduinoJson (v6+), HX711_ADC or bogde/HX711,
 *   Adafruit_INA219, Preferences.h
 *
 * SECURITY
 *   Every request must carry X-Station-Token matching STATION_TOKEN. Anyone on
 *   the WiFi could otherwise command a pesticide pump, so put the station on
 *   its own SSID/VLAN and never on the farm's guest network. Credentials live
 *   in NVS (Preferences), not in this file — set them once over serial.
 */

#include <WiFi.h>
#include <WebServer.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <HX711.h>

// ---------------------------------------------------------------- config ---

static const uint8_t  N_PUMPS   = 8;
static const uint8_t  N_SLOTS   = 3;
static const uint32_t HTTP_PORT = 80;

// Stepper drivers: STEP, DIR per pump; one shared active-low ENABLE.
static const uint8_t PUMP_STEP[N_PUMPS] = { 13, 14, 27, 26, 25, 33, 32, 23 };
static const uint8_t PUMP_DIR [N_PUMPS] = { 12, 15,  2,  4, 16, 17,  5, 18 };
static const uint8_t PUMP_ENABLE        = 19;      // LOW = drivers energised

// HX711: one shared clock, one data line each.
static const uint8_t HX_SCK             = 22;
static const uint8_t HX_DOUT[N_PUMPS]   = { 36, 39, 34, 35, 21, 3, 1, 0 };

static const uint8_t WATER_PUMP_RELAY   = 0;       // via I2C expander in rev B
static const uint8_t FLOW_METER_PIN     = 35;      // hall sensor, interrupt
static const uint8_t ROOF_OPEN_RELAY    = 0;
static const uint8_t ROOF_CLOSE_RELAY   = 0;
static const uint8_t ROOF_LIMIT_OPEN    = 0;
static const uint8_t ROOF_LIMIT_CLOSED  = 0;
static const uint8_t DOCK_PRESENCE_PIN  = 0;
static const uint8_t DOCK_COUPLER_PIN   = 0;
static const uint8_t DOCK_FLOAT_PIN     = 0;
/* Pins left 0 are on the I2C port expander on the production board; the
 * functions below are the only place that needs changing for direct GPIO. */

static const float   FLOW_PULSES_PER_L  = 450.0f;
static const float   WATER_NOMINAL_LPM  = 20.0f;
static const uint32_t ROOF_TRAVEL_MS    = 12000;
static const uint32_t DEFAULT_STEP_HZ   = 800;
static const uint32_t MAX_STEP_HZ       = 4000;
// A single dose should never need more than this; a larger request is a bug
// upstream, and grinding a dry tube ruins it.
static const uint32_t MAX_STEPS_PER_RUN = 2000000;
static const uint32_t WATER_MAX_RUN_MS  = 300000;  // 5 min hard ceiling

// ---------------------------------------------------------------- state ----

WebServer  server(HTTP_PORT);
Preferences prefs;
HX711      scales[N_PUMPS];
String     stationToken;

struct PumpState {
  volatile bool running   = false;
  volatile bool abortFlag = false;
  uint32_t totalSteps     = 0;      // lifetime, for tube-wear scheduling
  float    stepsPerMl     = 200.0f;
};
PumpState pumps[N_PUMPS];

struct DispenseResult {
  bool     valid        = false;
  uint32_t stepsCmd     = 0;
  uint32_t stepsActual  = 0;
  float    weightBefore = 0;
  float    weightAfter  = 0;
  uint8_t  segmentsDone = 0;
  uint8_t  segmentsAsked= 0;
  bool     flowStalled  = false;
  uint32_t durationMs   = 0;
  char     note[48]     = "";
};
DispenseResult lastDispense[N_PUMPS];

volatile uint32_t flowPulses = 0;
bool     waterRunning  = false;
uint32_t waterStopAtMs = 0;
String   roofPosition  = "closed";
uint32_t roofMoveUntil = 0;

void IRAM_ATTR onFlowPulse() { flowPulses++; }

// ------------------------------------------------------------- helpers -----

static bool authorised() {
  if (stationToken.length() == 0) return false;          // unconfigured = closed
  if (!server.hasHeader("X-Station-Token")) return false;
  // Constant-time-ish compare; tokens are short so this is cheap.
  String given = server.header("X-Station-Token");
  if (given.length() != stationToken.length()) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < stationToken.length(); i++) diff |= given[i] ^ stationToken[i];
  return diff == 0;
}

static bool guard() {
  if (authorised()) return true;
  server.send(401, "application/json", "{\"error\":\"bad or missing X-Station-Token\"}");
  return false;
}

static void sendJson(JsonDocument& doc, int code = 200) {
  String out;
  serializeJson(doc, out);
  server.send(code, "application/json", out);
}

static void sendError(const char* msg, int code = 400) {
  StaticJsonDocument<192> d;
  d["error"] = msg;
  sendJson(d, code);
}

static bool bodyJson(JsonDocument& doc) {
  if (!server.hasArg("plain")) { doc.clear(); return true; }   // empty body is fine
  return deserializeJson(doc, server.arg("plain")) == DeserializationError::Ok;
}

/** Pump index from the URI, or -1. Accepts 1..8 (as Python sends). */
static int pumpIndexFromUri(int segment) {
  String uri = server.uri();
  int start = 0;
  for (int i = 0; i <= segment; i++) {
    start = uri.indexOf('/', start) + 1;
    if (start <= 0) return -1;
  }
  int end = uri.indexOf('/', start);
  int idx = uri.substring(start, end < 0 ? uri.length() : end).toInt();
  return (idx >= 1 && idx <= N_PUMPS) ? idx - 1 : -1;
}

static float readScale(uint8_t i, uint8_t samples = 10) {
  if (!scales[i].is_ready()) return NAN;
  return scales[i].get_units(samples);
}

static bool scaleStable(uint8_t i) {
  float a = readScale(i, 4);
  delay(60);
  float b = readScale(i, 4);
  if (isnan(a) || isnan(b)) return false;
  return fabsf(a - b) < 3.0f;                  // within the noise floor
}

// --------------------------------------------------------------- pumps -----

/** Emit `steps` pulses at `hz`. Blocking, but bounded and abortable.
 *  Returns the number actually emitted. */
static uint32_t stepPump(uint8_t i, uint32_t steps, uint32_t hz) {
  if (steps == 0) return 0;
  if (steps > MAX_STEPS_PER_RUN) steps = MAX_STEPS_PER_RUN;
  if (hz == 0) hz = DEFAULT_STEP_HZ;
  if (hz > MAX_STEP_HZ) hz = MAX_STEP_HZ;

  const uint32_t halfUs = 500000UL / hz;
  digitalWrite(PUMP_DIR[i], HIGH);             // forward; reverse is for purge
  digitalWrite(PUMP_ENABLE, LOW);
  pumps[i].running = true;
  pumps[i].abortFlag = false;

  uint32_t done = 0;
  for (; done < steps; done++) {
    if (pumps[i].abortFlag) break;
    digitalWrite(PUMP_STEP[i], HIGH);
    delayMicroseconds(halfUs);
    digitalWrite(PUMP_STEP[i], LOW);
    delayMicroseconds(halfUs);
    // Keep WiFi and the watchdog alive through a long dose.
    if ((done & 0x3FF) == 0) { server.handleClient(); yield(); }
  }

  pumps[i].running = false;
  pumps[i].totalSteps += done;
  digitalWrite(PUMP_ENABLE, HIGH);             // de-energise; tubes hold prime
  return done;
}

static void handlePumpRun() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("pump index must be 1..8");

  StaticJsonDocument<192> body;
  if (!bodyJson(body)) return sendError("malformed JSON");

  uint32_t steps = body["steps"] | 0;
  uint32_t hz    = body["rate_hz"] | DEFAULT_STEP_HZ;
  uint32_t t0    = millis();
  uint32_t done  = stepPump(i, steps, hz);

  StaticJsonDocument<256> d;
  d["pump"]         = i + 1;
  d["steps_asked"]  = steps;
  d["steps_actual"] = done;
  d["total_steps"]  = pumps[i].totalSteps;
  d["duration_ms"]  = millis() - t0;
  d["aborted"]      = (done < steps);
  sendJson(d);
}

static void handlePumpStop() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("pump index must be 1..8");
  pumps[i].abortFlag = true;
  StaticJsonDocument<96> d;
  d["pump"] = i + 1; d["stopping"] = true;
  sendJson(d);
}

static void handlePumpGet() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("pump index must be 1..8");
  StaticJsonDocument<192> d;
  d["pump"]        = i + 1;
  d["running"]     = pumps[i].running;
  d["total_steps"] = pumps[i].totalSteps;
  d["steps_per_ml"]= pumps[i].stepsPerMl;
  sendJson(d);
}

/* ---------------------------------------------------------------------------
 * THE IMPORTANT ONE: segmented dispense with in-loop flow detection.
 *
 * Split the dose into chunks and weigh between each. If a chunk moves less
 * than min_delta_g the liquid has stopped — blocked tube, kinked line, or an
 * empty cartridge — so abandon the rest rather than grind a dry tube and
 * report a dose that never left the bottle.
 *
 * Reports evidence only. Python decides the verdict, using the density.
 * ------------------------------------------------------------------------ */
static void handleDispense() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("pump index must be 1..8");

  StaticJsonDocument<256> body;
  if (!bodyJson(body)) return sendError("malformed JSON");

  uint32_t steps    = body["steps"] | 0;
  uint32_t hz       = body["rate_hz"] | DEFAULT_STEP_HZ;
  uint8_t  segments = body["segments"] | 8;
  float    minDelta = body["min_delta_g"] | 3.0f;
  if (steps == 0)   return sendError("steps must be > 0");
  if (segments < 1) segments = 1;
  if (segments > 32) segments = 32;

  uint32_t t0 = millis();
  float wBefore = readScale(i, 15);
  if (isnan(wBefore)) return sendError("load cell not responding", 503);

  const uint32_t chunk = steps / segments;
  uint32_t emitted = 0;
  uint8_t  doneSeg = 0;
  bool     stalled = false;
  float    wPrev   = wBefore;
  char     note[48] = "";

  for (uint8_t s = 0; s < segments; s++) {
    uint32_t want = (s == segments - 1) ? (steps - emitted) : chunk;
    emitted += stepPump(i, want, hz);
    doneSeg++;

    delay(180);                                  // let the cartridge settle
    float w = readScale(i, 10);
    if (isnan(w)) { stalled = true; strncpy(note, "load cell dropped out mid-dose", 47); break; }

    // Weight should FALL as liquid leaves. Expected fall per segment scales
    // with the chunk; compare against the caller's floor, which Python sets
    // from the noise figure measured on this cell.
    float delta = wPrev - w;
    if (delta < minDelta) {
      stalled = true;
      strncpy(note, "flow stopped: blocked tube or empty cartridge", 47);
      break;
    }
    wPrev = w;
    if (pumps[i].abortFlag) { strncpy(note, "aborted by operator", 47); break; }
  }

  delay(350);                                     // final settle
  float wAfter = readScale(i, 20);

  DispenseResult& r = lastDispense[i];
  r.valid = true;  r.stepsCmd = steps;   r.stepsActual = emitted;
  r.weightBefore = wBefore; r.weightAfter = wAfter;
  r.segmentsDone = doneSeg; r.segmentsAsked = segments;
  r.flowStalled = stalled;  r.durationMs = millis() - t0;
  strncpy(r.note, note, sizeof(r.note) - 1);

  StaticJsonDocument<512> d;
  d["pump"]            = i + 1;
  d["steps_commanded"] = steps;
  d["steps_actual"]    = emitted;
  d["weight_before_g"] = wBefore;
  d["weight_after_g"]  = isnan(wAfter) ? wPrev : wAfter;
  d["segments_done"]   = doneSeg;
  d["segments_asked"]  = segments;
  d["flow_stalled"]    = stalled;
  d["total_steps"]     = pumps[i].totalSteps;
  d["duration_ms"]     = r.durationMs;
  if (note[0]) d["note"] = note;
  sendJson(d);
}

/** Collect the latched result of the last dose — used after a WiFi dropout. */
static void handleLastDispense() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("pump index must be 1..8");
  DispenseResult& r = lastDispense[i];
  StaticJsonDocument<512> d;
  d["pump"] = i + 1;
  d["valid"] = r.valid;
  if (r.valid) {
    d["steps_commanded"] = r.stepsCmd;   d["steps_actual"]   = r.stepsActual;
    d["weight_before_g"] = r.weightBefore; d["weight_after_g"] = r.weightAfter;
    d["segments_done"]   = r.segmentsDone; d["segments_asked"] = r.segmentsAsked;
    d["flow_stalled"]    = r.flowStalled;  d["duration_ms"]    = r.durationMs;
    if (r.note[0]) d["note"] = r.note;
  }
  sendJson(d);
}

// -------------------------------------------------------------- scales -----

static void handleScaleGet() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("scale index must be 1..8");
  float g = readScale(i, 8);
  StaticJsonDocument<192> d;
  d["scale"]  = i + 1;
  d["grams"]  = isnan(g) ? 0.0f : g;
  d["ready"]  = scales[i].is_ready();
  d["stable"] = scaleStable(i);
  sendJson(d);
}

static void handleScaleRead() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("scale index must be 1..8");
  StaticJsonDocument<128> body;
  bodyJson(body);
  uint8_t samples = body["samples"] | 10;
  uint32_t settle = body["settle_ms"] | 0;
  if (settle) delay(min(settle, 5000UL));
  float g = readScale(i, samples);
  StaticJsonDocument<160> d;
  d["scale"] = i + 1;
  d["grams"] = isnan(g) ? 0.0f : g;
  d["samples"] = samples;
  sendJson(d);
}

static void handleScaleTare() {
  if (!guard()) return;
  int i = pumpIndexFromUri(1);
  if (i < 0) return sendError("scale index must be 1..8");
  StaticJsonDocument<96> body;
  bodyJson(body);
  uint8_t samples = body["samples"] | 20;
  scales[i].tare(samples);
  StaticJsonDocument<128> d;
  d["scale"]  = i + 1;
  d["tare_g"] = 0.0f;                    // tare zeroes the reading by definition
  sendJson(d);
}

// --------------------------------------------------------------- water -----

static void handleWaterGet() {
  if (!guard()) return;
  StaticJsonDocument<160> d;
  d["running"]     = waterRunning;
  d["nominal_lpm"] = WATER_NOMINAL_LPM;
  d["remaining_ms"]= waterRunning && waterStopAtMs > millis() ? waterStopAtMs - millis() : 0;
  sendJson(d);
}

static void setWater(bool on) {
  waterRunning = on;
  digitalWrite(WATER_PUMP_RELAY, on ? HIGH : LOW);
  if (!on) waterStopAtMs = 0;
}

static void handleWaterStart() { if (!guard()) return; setWater(true);
  StaticJsonDocument<96> d; d["running"] = true; sendJson(d); }

static void handleWaterStop()  { if (!guard()) return; setWater(false);
  StaticJsonDocument<96> d; d["running"] = false; sendJson(d); }

/** Timed run. The deadline is held HERE, so the pump still stops if the Python
 *  side dies or WiFi drops. A water pump left running floods the station. */
static void handleWaterRun() {
  if (!guard()) return;
  StaticJsonDocument<128> body;
  if (!bodyJson(body)) return sendError("malformed JSON");
  float secs = body["seconds"] | 0.0f;
  if (secs <= 0) return sendError("seconds must be > 0");
  uint32_t ms = min((uint32_t)(secs * 1000.0f), WATER_MAX_RUN_MS);
  setWater(true);
  waterStopAtMs = millis() + ms;
  StaticJsonDocument<128> d;
  d["running"] = true; d["will_stop_in_ms"] = ms;
  sendJson(d);
}

static void handleFlowGet() {
  if (!guard()) return;
  uint32_t p = flowPulses;
  StaticJsonDocument<160> d;
  d["pulses"] = p;
  d["litres"] = p / FLOW_PULSES_PER_L;
  d["ml"]     = (p / FLOW_PULSES_PER_L) * 1000.0f;
  sendJson(d);
}

static void handleFlowReset() {
  if (!guard()) return;
  noInterrupts(); flowPulses = 0; interrupts();
  StaticJsonDocument<96> d; d["pulses"] = 0; sendJson(d);
}

// ------------------------------------------------- charger, roof, dock -----

static void fillSlot(JsonObject o, uint8_t slot) {
  // Production board reads voltage/current from an INA219 per slot.
  o["slot"]          = slot;
  o["present"]       = false;
  o["charging"]      = false;
  o["voltage"]       = 0.0f;
  o["current_a"]     = 0.0f;
  o["percentage"]    = 0.0f;
  o["temperature_c"] = 25.0f;
  o["battery_id"]    = (const char*)nullptr;
}

static void handleChargerAll() {
  if (!guard()) return;
  StaticJsonDocument<512> d;
  JsonArray arr = d.createNestedArray("slots");
  for (uint8_t s = 1; s <= N_SLOTS; s++) fillSlot(arr.createNestedObject(), s);
  sendJson(d);
}

static void handleRoofGet() {
  if (!guard()) return;
  StaticJsonDocument<160> d;
  d["position"] = roofPosition;
  d["moving"]   = millis() < roofMoveUntil;
  d["travel"]   = roofPosition == "open" ? 1.0f : 0.0f;
  sendJson(d);
}

static void moveRoof(bool open) {
  digitalWrite(ROOF_OPEN_RELAY,  open ? HIGH : LOW);
  digitalWrite(ROOF_CLOSE_RELAY, open ? LOW : HIGH);
  roofMoveUntil = millis() + ROOF_TRAVEL_MS;
  roofPosition  = open ? "opening" : "closing";
}

static void handleRoofOpen()  { if (!guard()) return; moveRoof(true);
  StaticJsonDocument<128> d; d["position"] = roofPosition; sendJson(d); }

static void handleRoofClose() { if (!guard()) return; moveRoof(false);
  StaticJsonDocument<128> d; d["position"] = roofPosition; sendJson(d); }

static void handleDockGet() {
  if (!guard()) return;
  StaticJsonDocument<192> d;
  d["drone_present"]    = digitalRead(DOCK_PRESENCE_PIN) == HIGH;
  d["coupler_engaged"]  = digitalRead(DOCK_COUPLER_PIN) == HIGH;
  d["tank_level_ml"]    = 0.0f;         // float sensor / drone-reported level
  sendJson(d);
}

// -------------------------------------------------------------- status -----

static void handleStatus() {
  if (!guard()) return;
  DynamicJsonDocument d(2048);
  d["station"]   = "HecTerra base station";
  d["uptime_s"]  = millis() / 1000;
  d["rssi"]      = WiFi.RSSI();
  d["ip"]        = WiFi.localIP().toString();
  d["heap_free"] = ESP.getFreeHeap();

  JsonArray carts = d.createNestedArray("cartridges");
  for (uint8_t i = 0; i < N_PUMPS; i++) {
    JsonObject c = carts.createNestedObject();
    float g = readScale(i, 4);
    c["index"]       = i + 1;
    c["grams"]       = isnan(g) ? 0.0f : g;
    c["scale_ready"] = scales[i].is_ready();
    c["pump_running"]= pumps[i].running;
    c["total_steps"] = pumps[i].totalSteps;
  }

  JsonObject w = d.createNestedObject("water");
  w["running"] = waterRunning;
  w["pulses"]  = flowPulses;
  w["litres"]  = flowPulses / FLOW_PULSES_PER_L;

  JsonArray slots = d.createNestedArray("chargers");
  for (uint8_t s = 1; s <= N_SLOTS; s++) fillSlot(slots.createNestedObject(), s);

  JsonObject roof = d.createNestedObject("roof");
  roof["position"] = roofPosition;
  roof["moving"]   = millis() < roofMoveUntil;

  JsonObject dock = d.createNestedObject("dock");
  dock["drone_present"]   = digitalRead(DOCK_PRESENCE_PIN) == HIGH;
  dock["coupler_engaged"] = digitalRead(DOCK_COUPLER_PIN) == HIGH;

  sendJson(d);
}

static void handlePing() {
  // Deliberately unauthenticated so the Python side can tell "wrong token"
  // apart from "station is off". Reveals nothing beyond that it is alive.
  StaticJsonDocument<96> d;
  d["ok"] = true;
  d["uptime_s"] = millis() / 1000;
  sendJson(d);
}

// ------------------------------------------------- emergency stop ----------

static void handleEmergencyStop() {
  if (!guard()) return;
  for (uint8_t i = 0; i < N_PUMPS; i++) pumps[i].abortFlag = true;
  digitalWrite(PUMP_ENABLE, HIGH);        // de-energise every stepper
  setWater(false);
  StaticJsonDocument<128> d;
  d["stopped"] = true;
  sendJson(d);
  Serial.println("EMERGENCY STOP: all pumps and water halted");
}

// ---------------------------------------------------------------- setup ----

static void connectWifi() {
  prefs.begin("hecterra", true);
  String ssid = prefs.getString("ssid", "");
  String pass = prefs.getString("pass", "");
  stationToken = prefs.getString("token", "");
  prefs.end();

  if (ssid.isEmpty()) {
    Serial.println("No WiFi configured. Set it over serial:");
    Serial.println("  prefs: ssid / pass / token in namespace \"hecterra\"");
    return;
  }
  WiFi.mode(WIFI_STA);
  WiFi.setHostname("hecterra-station");
  WiFi.begin(ssid.c_str(), pass.c_str());
  Serial.printf("joining %s", ssid.c_str());
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) {
    delay(500); Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED)
    Serial.printf("station ready at http://%s/\n", WiFi.localIP().toString().c_str());
  else
    Serial.println("WiFi failed; will keep retrying in loop()");
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\nHecTerra base station controller");

  pinMode(PUMP_ENABLE, OUTPUT);
  digitalWrite(PUMP_ENABLE, HIGH);              // drivers off until commanded
  for (uint8_t i = 0; i < N_PUMPS; i++) {
    pinMode(PUMP_STEP[i], OUTPUT); digitalWrite(PUMP_STEP[i], LOW);
    pinMode(PUMP_DIR[i],  OUTPUT); digitalWrite(PUMP_DIR[i],  HIGH);
    scales[i].begin(HX_DOUT[i], HX_SCK);
    // Scale factor is per cell, measured with a known mass. Stored in NVS by
    // the calibration routine; 1.0 here means "uncalibrated", which the Python
    // side treats as a fault rather than trusting the number.
    scales[i].set_scale(1.0f);
  }

  pinMode(WATER_PUMP_RELAY, OUTPUT);  digitalWrite(WATER_PUMP_RELAY, LOW);
  pinMode(ROOF_OPEN_RELAY,  OUTPUT);  digitalWrite(ROOF_OPEN_RELAY,  LOW);
  pinMode(ROOF_CLOSE_RELAY, OUTPUT);  digitalWrite(ROOF_CLOSE_RELAY, LOW);
  pinMode(DOCK_PRESENCE_PIN, INPUT_PULLDOWN);
  pinMode(DOCK_COUPLER_PIN,  INPUT_PULLDOWN);
  pinMode(FLOW_METER_PIN,    INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(FLOW_METER_PIN), onFlowPulse, FALLING);

  connectWifi();

  const char* hdrs[] = { "X-Station-Token" };
  server.collectHeaders(hdrs, 1);

  server.on("/ping",   HTTP_GET,  handlePing);
  server.on("/status", HTTP_GET,  handleStatus);
  server.on("/stop",   HTTP_POST, handleEmergencyStop);

  server.on("/water",       HTTP_GET,  handleWaterGet);
  server.on("/water/start", HTTP_POST, handleWaterStart);
  server.on("/water/stop",  HTTP_POST, handleWaterStop);
  server.on("/water/run",   HTTP_POST, handleWaterRun);
  server.on("/flow",        HTTP_GET,  handleFlowGet);
  server.on("/flow/reset",  HTTP_POST, handleFlowReset);
  server.on("/charger",     HTTP_GET,  handleChargerAll);
  server.on("/roof",        HTTP_GET,  handleRoofGet);
  server.on("/roof/open",   HTTP_POST, handleRoofOpen);
  server.on("/roof/close",  HTTP_POST, handleRoofClose);
  server.on("/dock",        HTTP_GET,  handleDockGet);

  // WebServer has no path parameters, so register each index explicitly.
  for (uint8_t i = 1; i <= N_PUMPS; i++) {
    String p = "/pump/" + String(i);
    server.on(p.c_str(),            HTTP_GET,  handlePumpGet);
    server.on((p + "/run").c_str(), HTTP_POST, handlePumpRun);
    server.on((p + "/stop").c_str(),HTTP_POST, handlePumpStop);

    String s = "/scale/" + String(i);
    server.on(s.c_str(),             HTTP_GET,  handleScaleGet);
    server.on((s + "/read").c_str(), HTTP_POST, handleScaleRead);
    server.on((s + "/tare").c_str(), HTTP_POST, handleScaleTare);

    String d = "/dispense/" + String(i);
    server.on(d.c_str(),             HTTP_POST, handleDispense);
    server.on((d + "/last").c_str(), HTTP_GET,  handleLastDispense);
  }

  server.onNotFound([]() { sendError("no such endpoint", 404); });
  server.begin();
  Serial.println("HTTP server up");
}

void loop() {
  server.handleClient();

  // Water pump deadline, held locally so a dead link cannot flood the station.
  if (waterRunning && waterStopAtMs && millis() >= waterStopAtMs) {
    setWater(false);
    Serial.println("water pump stopped on its own deadline");
  }

  // Roof travel finished.
  if (roofMoveUntil && millis() >= roofMoveUntil) {
    roofMoveUntil = 0;
    roofPosition = (roofPosition == "opening") ? "open" : "closed";
    digitalWrite(ROOF_OPEN_RELAY, LOW);
    digitalWrite(ROOF_CLOSE_RELAY, LOW);
  }

  // Reconnect WiFi if it drops. Pumps keep working regardless; the station is
  // not allowed to become unsafe just because the network went away.
  static uint32_t lastTry = 0;
  if (WiFi.status() != WL_CONNECTED && millis() - lastTry > 10000) {
    lastTry = millis();
    WiFi.reconnect();
  }
}
