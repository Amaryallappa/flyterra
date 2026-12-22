# HecTerra autonomous spray-drone system — build spec

Single source of truth for all agents working on this project. Read this first.

## 1. What the system does

A **30 L tank spray drone** works farm fields autonomously from a **base station**.
A farmer books a spray job in a web app; an operator plans the mission; the base
station fills the drone with water + chemicals and verifies the dose two ways; the
drone flies out, sprays, comes back when empty, refills, resumes, and finally flushes
its tank clean. The station then picks up the next booking from the database.

Everything coordinates through one shared **Supabase Postgres database**. There is no
separate API server: web apps, the drone agent and the station agent all talk to
Supabase directly.

## 2. Hardware (measured from the customer's SolidWorks STEP model)

Base station, overall 2100 × 2285 × 1827 mm (X × Y × Z), Y is up, millimetres.

| Part | Qty | Size mm (X,Y,Z) | Volume | Role |
|---|---|---|---|---|
| Frame / landing platform | 1 | 1400 × 1524 × 1400 | — | Drone lands on it; four uprights |
| Water tank | 1 | 1375 × 610 × 1325 | **~1000 L** | Clean water for mixing + tank flush |
| Chemical cartridges | **8** | 519 × 1028 × 321 each | **43.7 L each** | One chemical per cartridge |
| Battery charging slots | 3 | 305 × 400 × 127 each | — | Charges swap batteries |
| Roof halves | 2 | 1050 × 796 × 1800 | — | Open/close over landing pad |
| Pump / aux module | 1 | 659 × 597 × 549 | 58.8 L | Pump manifold + cleaning water |

Cartridge centres (mm): X = ±533.4, Y = 1335, Z = +489, +166, −157, −480.
Four on the right (tanks 1–4), four mirrored on the left (tanks 5–8).

Verified against the model: the water tank is a 1250 × 610 × 1200 rounded box with
flat faces at Y = 205 and Y = 815, interior ≈930–1050 L — comfortably over the
500 L the customer stated. Each cartridge is a hollow cone/cylinder body of 43.7 L.
The roof halves span the full 2100 × 1800 footprint with their undersides at
Y = 1489, just above the platform top at Y = 1524; they part to let the drone in
and out. Landing pad usable area ≈ 1400 × 1400 mm, so the drone must fit inside that.

**Drone:** 30 L spray tank, ≈2 m rotor diameter, quadcopter (X frame).
No CAD supplied — sourced or generated separately, see `cad/`.

### Dispensing hardware, per cartridge
- **Peristaltic pump** driven by a stepper. Calibration `pump_steps_per_ml`
  (nominal 200 steps/ml). Counting steps gives volume estimate #1.
- **Load cell (HX711) under each cartridge.** Weight drop ÷ chemical density gives
  volume estimate #2.
- The two estimates must agree within tolerance or the job stops. This is the
  **two-factor dose verification** the customer requires.

### Water
- Main water pump + flow meter fills the drone's 30 L tank.
- Same pump supplies flush water for tank cleaning after each job.

## 3. Job lifecycle (the state machine everything implements)

```
Farmer books ──> Operator plans mission ──> queued
   │
   ▼
STATION: fill water + dispense 8 chemicals, verify each by steps AND weight
   │  writes station_ready = true
   ▼
DRONE: sees station_ready, takes off, flies base→field transit path
   │
   ▼
DRONE: sprays coverage path, tank runs dry mid-field
   │  records exact waypoint reached
   ▼
DRONE: flies field→base path (reverse of transit), lands
   │
   ▼
STATION: refills only the quantity the remaining area needs, verifies again
   │
   ▼
DRONE: flies back out, RESUMES spray from the recorded waypoint  ──┐
   │                                                                │
   └── repeat until whole field sprayed ◄───────────────────────────┘
   ▼
DRONE: returns, lands
   ▼
STATION: pours flush water into drone tank, says cleaning_water_ready
   ▼
DRONE: runs nozzle pump to flush, reports cleaning_complete
   ▼
STATION: looks up next scheduled booking in DB, starts over
```

Key rule: **the drone and the station hand off through the database only.** Each
waits for the other's flag. Neither commands the other directly.

## 4. Database — Supabase project `autonoumous_drone`

- Project ref: `dxuxbmrkoflzbmpegkye`, region ap-south-1, Postgres 17, PostGIS 3.3.
- URL: `https://dxuxbmrkoflzbmpegkye.supabase.co`
- This is a **working/prototype database, not production** — the customer has
  approved direct changes to it.

Existing tables already in use: `accounts` (role Farmer/Operator/Admin, keyed to
`auth.users`), `farmers`, `operators`, `base_stations`, `drones`, `batteries`,
`fields` (polygon + mission file paths), `bookings`, `booking_fields`,
`operations` (mission phase), `payments`, `wallet_transactions`,
`drone_flight_logs`, `station_health_logs`, `battery_swap_logs`,
`job_configurations`, `system_settings`, `notifications`, `field_years`.

New tables added for this build (see `db/migrations/`): `chemicals`,
`station_tanks`, `dispense_logs`, `booking_chemicals`, `drone_commands`,
`drone_rules`, `pricing_rules`.

Storage buckets: `missions` (.waypoints files), `hecterra-media`.

## 5. Mission file format

Mission Planner / QGroundControl **`.waypoints`** text format, which the existing
system already stores in the `missions` bucket:

```
QGC WPL 110
<seq>\t<current>\t<frame>\t<command>\t<p1>\t<p2>\t<p3>\t<p4>\t<lat>\t<lon>\t<alt>\t<autocontinue>
```

- frame 0 = absolute alt, 3 = relative to home.
- Commands used: 16 NAV_WAYPOINT, 22 NAV_TAKEOFF, 20 RETURN_TO_LAUNCH,
  178 DO_CHANGE_SPEED, 183 DO_SET_SERVO, 216 DO_SPRAYER (p1 = 1 on / 0 off).

Three files per field, matching the existing naming in the bucket:
`field_<id>/base_to_field_<ts>.waypoints`, `field_<id>/field_to_base_<ts>.waypoints`,
`field_<id>/polygon_spray_<ts>.waypoints`.

## 6. Flight simulation

**Constraint: the ArduPilot SITL binary cannot be executed in this build environment.**
It was downloaded to `sim/ardupilot/` and is the right binary for deployment, but the
sandbox blocks running it. Do not try to launch it, in the background or otherwise.

So the drone flight layer is built against a **pluggable backend** with two
implementations behind one interface:

- `SimBackend` — a pure-Python kinematic flight model written for this project
  (position, velocity, heading, climb rate, waypoint capture, battery drain, tank
  drain). This is what every test and the end-to-end demo run against here.
- `MavlinkBackend` — real pymavlink talking to ArduPilot over `tcp:127.0.0.1:5760`,
  for the actual aircraft and for SITL on a machine that permits it. Written and
  code-reviewed here but **not executed**, and must be labelled as such.

Everything above the backend (sortie logic, refill-and-resume, cleaning, telemetry,
operator commands) is backend-agnostic and fully exercised by `SimBackend`.

Sprayer on the real vehicle: `SPRAY_ENABLE=1`, `SERVO9_FUNCTION=22`, commanded with
MAV_CMD_DO_SPRAYER (216).

No GPU on this machine — everything headless, no Gazebo, no 3D rendering in the loop.

## 7. Repository layout — do not write outside your own directory

```
/home/user/agridrone/
├── SPEC.md           ← this file
├── .venv/            ← python venv: pymavlink shapely fastapi numpy pillow httpx websockets pytest
├── sim/ardupilot/    ← SITL binary + params
├── common/           ← shared geo + mission-file library   (agent: mission)
├── drone/            ← drone companion agent               (agent: drone)
├── station/          ← base station agent                  (agent: station)
├── cad/              ← drone 3D model                      (agent: cad)
├── webapp/           ← farmer / operator / admin web apps  (lead)
├── db/               ← SQL migrations + seed data          (lead)
└── tests/            ← each agent adds its own test file
```

Use the venv: `source /home/user/agridrone/.venv/bin/activate`.
Scratch files go in `/tmp/claude-0/s/920736186569/scratchpad/`, never in the project.

## 8. Engineering rules

- Plain Python 3.13, standard library + the installed packages. No new heavy deps
  without need; no network calls at import time.
- Every module must be runnable standalone for testing and importable as a library.
- Write real working code, not stubs or `pass` placeholders. If something cannot be
  done here (no GPU, no real hardware), write the simulated driver behind the same
  interface the real one will implement, and say so in a comment.
- Units: metres, seconds, millilitres, grams, degrees. Lat/lon in WGS84 decimal degrees.
- Test what you build. Report honestly what passed and what did not.
