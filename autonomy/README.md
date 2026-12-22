# HecTerra autonomy stack

The software that flies the drone and runs the base station, alongside the web
app in `../src`. Everything coordinates through the same Supabase database — the
web app, the drone and the station all talk to it, and nothing talks directly to
anything else.

Read **[SPEC.md](SPEC.md)** first: it defines the hardware, the job lifecycle and
the mission-file format that the rest of this follows.

## What is here

| Path | What it is | Tests |
|---|---|---|
| `common/` | Geodesy, boustrophedon coverage planning, `.waypoints` read/write | 123 passing |
| `drone/` | Companion-computer agent: flight backends, tank, sortie logic, video | 12 passing |
| `station/` | Base station: hardware abstraction, chemical registry, dispenser, controller | 35 passing |
| `cloud/` | Supabase bridge — device auth, job board, telemetry, command queue | — |
| `firmware/` | ESP32 sketch for the base station electronics | — |
| `cad/` | Parametric 30 L spray drone: STEP, STL, GLB, renders, viewer | verified |
| `db/` | Real `.waypoints` samples pulled from the production bucket | — |
| `run_simulation.py` | End-to-end: book → mix → fly → refill → resume → flush | — |

```
source .venv/bin/activate          # see Setup below
python -m pytest tests/ -q         # 170 tests
python run_simulation.py --offline # watch a whole job run
```

## How the pieces fit

```
   Farmer / Operator / Admin                 web app (../src), React + Vite
              │
              ▼
      ┌───────────────┐
      │   Supabase    │   bookings, chemicals, station_tanks, dispense_logs,
      │   Postgres    │   operations, drone_commands, drone_state, station_state
      └───────┬───────┘
         ┌────┴────┐
         ▼         ▼
   station/    drone/           they never call each other: both read and write
   controller  sortie           flags on the `operations` row and wait
         │         │
         ▼         ▼
   ESP32 (WiFi)   Pi → MAVLink → flight controller
   8 pumps,       30 L tank, sprayer, camera
   8 load cells,
   water, charger
```

### The handshake

The station fills the drone, then stamps `load_seq`. The drone flies, runs dry,
lands, and echoes that number back in `returned_seq`. The station only treats the
drone as home when the two match.

That is deliberate. With a plain boolean, a stale "the drone is back" flag left
over from the previous load would satisfy the wait for the *current* load, and
the station would try to refill a drone that was still in the air.

### Two-factor dose verification

This is the part that matters most, and it is why the station exists.

Every chemical dose is measured twice, independently:

1. **Stepper count** — steps emitted × the pump's `steps_per_ml`.
2. **Weight** — the cartridge's load-cell drop ÷ that chemical's known density.

If the two disagree by more than the tolerance the mix is abandoned rather than
sprayed. A worn or blocked peristaltic tube passes the step count perfectly — the
motor turns either way — and is caught only by the weight. Both measurements,
the deviation and the verdict go into `dispense_logs` for every dose.

Measured against the simulated hardware: a 15 % blocked tube is caught on 30 of
30 random seeds, with zero false failures across 2 000 healthy dispenses.

**Doses below about 76 mL cannot be weight-verified at all.** Against a ~66 kg
cartridge, ±2 g of load-cell noise swamps the signal. Those are reported as
`Deviation_Warning` with reason `below_verification_limit` rather than being
quietly passed. Dosing smaller volumes accurately needs a finer load cell, not a
software change.

## Setup

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install pymavlink shapely numpy httpx websockets pillow pytest pytest-asyncio
./sim/ardupilot/fetch.sh          # optional: ArduPilot SITL binary, 7 MB
```

The CAD scripts need a separate environment with the OpenCascade kernel; the
exported files in `cad/` need nothing:

```bash
pip install cadquery-ocp numpy pillow    # only to regenerate the model
python cad/verify.py                     # checks tank = 30 L, diagonal = 2 m
```

## Running against the database

The drone and the station sign in as ordinary accounts with role `Operator`,
not with a service-role key. Row-level security therefore still applies to
everything they write, and a stolen device can be revoked on its own.

```bash
export SUPABASE_URL=https://<project>.supabase.co
export STATION_HOST=station.local      # the ESP32 on the station's WiFi
export STATION_TOKEN=...               # shared token the ESP32 checks
python run_simulation.py               # uses the live database
```

## What is proven, and what is not

Verified here, by running it:

- 170 tests across `common/`, `drone/` and `station/`
- Coverage planning: 100 % of square fields, no path outside a concave boundary,
  refill splits that rejoin losslessly
- The three real `.waypoints` files from the production bucket round-trip
  byte-identically
- The dose check catching a blocked tube, and not crying wolf
- The cloud bridge reading and writing the live Supabase project
- The drone CAD: tank exactly 30.000 L, diagonal exactly 2000 mm

**Not** verified, and honestly flagged:

- `drone/mavlink_backend.py` has never been executed. The sandbox this was built
  in blocks running the ArduPilot binary, so every flight test ran against
  `drone/sim_backend.py`, a Python flight model. The MAVLink code is written
  against the installed pymavlink API and reviewed, but it has not flown.
- `firmware/base_station_esp32/` has never been compiled or flashed.
- No real hardware of any kind: every pump, load cell, flow meter and charger
  exercised is simulated.
- **Chemical densities are indicative, not confirmed.** Every seeded row says so
  in `density_source`. A wrong density corrupts the weight half of the dose check
  directly, so each one must be re-entered from the supplier's technical data
  sheet before anything is sprayed on a real field.

## Two defects found in the existing system

Both confirmed in the live `missions` bucket and guarded by regression tests in
`tests/test_common.py`:

1. **Altitudes are inverted.** The stored spray missions fly every spray
   waypoint at **100 m** and the transit legs at **2 m**. That is backwards: 2 m
   over unknown terrain is a crash, and spray released from 100 m does not reach
   the crop. Ours takes both altitudes from the `drone_rules` table.
2. **The sprayer is never switched on.** Not one `DO_SPRAYER` (216) command
   appears in any stored mission, so the aircraft flies a correct pattern and
   dispenses nothing. Ours brackets every working pass and switches off through
   each turn.

## A hardware clash to resolve

The supplied station CAD does not clear a parked drone. The landing deck tops out
at Y = 1524 mm, but the eight chemical cartridges stand **328 mm proud of it**,
across 328.7 ≤ |X| ≤ 848 mm. That leaves a clear corridor only 657 mm wide, and
no 2 m drone fits inside it — the arms, legs and spray boom all pass through the
cartridges. See `cad/views/on_station_front.png`.

Three ways out: drop the cartridge tops below Y = 1524, raise the deck to
Y ≥ 1852, or move the cartridges outboard past |X| = 1060.
`python cad/verify.py --station <file>` re-checks this whenever the station CAD
changes.
