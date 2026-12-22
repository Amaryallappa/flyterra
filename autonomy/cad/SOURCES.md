# Drone 3D model — provenance, licence and verified dimensions

## 1. Where the model came from

**Route taken: generated parametrically. No third-party model is used, so there is
no third-party licence to carry.**

The customer asked for a ready-made drone from a free source, scaled to spec. That was
tried first. Result of the search, honestly:

| Source attempted | Reachable? | Outcome |
|---|---|---|
| GitHub REST/search API (`gh api`, repo + code search) | **No** — HTTP 403, no GitHub account linked to this session | Could not search or list repository trees |
| `raw.githubusercontent.com` | **Yes** | Raw blobs download fine, but only with an exact path guessed in advance |
| `PX4/PX4-SITL_gazebo-classic` → `models/iris/meshes/iris.stl` | **Yes**, 4.0 MB downloaded | **Rejected**, see below |
| `PX4/PX4-SITL_gazebo-classic` → `LICENSE`, `LICENSE.md`, `LICENSE.txt`, `COPYING` (both `main` and `master`) | **No** — all 404 | **No licence text could be retrieved, so redistribution terms are unverifiable** |
| `PX4/PX4-Autopilot` → `Tools/simulation/gz/models/x500/...` | No — 404 | Path not reachable without the API to list the tree |
| `ArduPilot/SITL_Models` (`master` and `main` READMEs) | No — 404 | Repository content not reachable |
| `KhronosGroup/glTF-Sample-Assets` → `Models/Models.md` (159 models, all CC0/CC-BY) | **Yes**, full index read | **No drone, quadcopter, UAV or aircraft in the set** |
| PyPI (`pybullet`, zlib licence; `gym-pybullet-drones`) | Partially | `pybullet` ships only a ~0.2 m Crazyflie/quadrotor; nothing near a 30 L sprayer |

### Why `iris.stl` was rejected

It downloads and parses (79 996 triangles, binary STL), but measured:

```
bbox  0.299 x 0.478 x 0.114 m
```

That is a **0.3 m hobby quadcopter body shell** — just the centre pod and arms. It has
**no spray tank, no spray boom, no nozzles, no folding arm joints, no gimbal and no
landing legs**, which are six of the eight features the specification asks for.
Scaling it 4.2× to a 2 m diagonal would produce a hollow shell with 200 mm-thick arms
and still none of the spray hardware. On top of that its licence could not be
verified from this network. Using it would have been worse than useless and legally
unclear, so it was not used. Nothing in `cad/` derives from it.

### What was generated instead

`drone_model.py` builds all 81 solids from primitives with the OpenCascade kernel
(python-OCP / `cadquery-ocp`): boxes, cylinders, spheres, a torus, edge fillets,
boolean cuts, and `BRepOffsetAPI_ThruSections` lofts through twisted elliptical
sections for the propeller blades. Output is genuine B-rep CAD, not a mesh fake.

- **Model licence:** original work produced for this project; the customer owns it.
- **Tooling:** OpenCascade Technology via python-OCP (LGPL-2.1-with-exception —
  a *tool* dependency of the generator script, it imposes nothing on the exported
  geometry).
- **Base station STEP** (`drone_demo.step`, SolidWorks AP203) is the customer's own
  supplied CAD. It is read only, never modified, and not redistributed from here.

## 2. Verified dimensions

Measured by `verify.py` on the B-rep (exact volume integration, not a mesh estimate):

| Quantity | Target | Measured | Error | Status |
|---|---|---|---|---|
| **Spray tank internal volume** | 30.00 L ±2 % | **30.0000 L** | **+0.000 %** | PASS |
| **Motor-to-motor diagonal** | 2000 mm ±5 % | **2000.0 mm** | **+0.000 %** | PASS |
| Adjacent motor pitch | — | 1414.2 mm | — | — |
| Propeller diameter | ~700 mm | 700 mm | — | — |
| Clearance between adjacent prop discs | > 0 | 714.2 mm | — | PASS |
| Rotor span (blades on axis) | — | 2114.2 mm | — | — |
| Overall width (X) | — | 2043.3 mm | — | — |
| Overall height (Y) | — | 879.6 mm | — | — |
| Overall length (Z) | — | 1748.3 mm | — | — |
| Landing-gear footprint | fits 1400 × 1400 | 900 × 1000 mm | 250 / 200 mm margin | PASS |
| Tank ground clearance | legs clear the tank | 300 mm | — | PASS |
| Spray boom height | under the tank | 212 mm (tank bottom 300 mm) | — | PASS |
| Solid part count | — | 81 | — | — |

The tank volume is exact by construction, not by luck: `tank_internal_height_mm()`
**solves** for the internal height from `TANK_VOLUME_L`, using the closed-form area of
a rectangle with four corners rounded to radius *r*:

```
A = w·l − (4 − π)·r²          h = V / A
```

giving an internal cavity of 380 × 149.72 × 540 mm inside 4 mm walls. `verify.py`
then measures the modelled cavity solid with `BRepGProp.VolumeProperties_s` and
confirms it, so if any parameter is changed the check still holds or fails loudly.

### Key heights (Y, from ground at the bottom of the skids)

| Feature | mm |
|---|---|
| Skid centreline | 28 |
| Spray boom centreline | 212 |
| Tank bottom | 300 |
| Tank top | 457.7 |
| Body bottom | 449.7 |
| Arm centreline | 543.3 |
| Propeller disc | 653.3 |

## 3. Parameters

Every dimension is a named constant at the top of `drone_model.py`. Change one and
re-run to re-export everything. The main ones:

```python
DIAGONAL_MM              = 2000.0   # motor-to-motor, X configuration
TANK_VOLUME_L            = 30.0     # internal height is SOLVED from this
TANK_WIDTH_MM            = 380.0    # internal, lateral
TANK_LENGTH_MM           = 540.0    # internal, fore-aft
TANK_WALL_MM             = 4.0
TANK_GROUND_CLEARANCE_MM = 300.0
PROP_DIAMETER_MM         = 700.0
PROP_BLADES              = 2
LEG_TRACK_MM             = 900.0    # skid-to-skid
LEG_WHEELBASE_MM         = 1000.0   # skid length
BOOM_SPAN_MM             = 1200.0
NOZZLE_COUNT             = 6
```

## 4. What is modelled

81 solids: centre body with avionics canopy and battery pack; 4 carbon arm tubes
(hollow, 48/42 mm) each with an aluminium folding-hinge sleeve and pivot pin;
4 motor mounts, motors and bells; 4 two-blade 700 mm propellers lofted through
5 twisted elliptical stations; the 30 L tank as a **real hollow shell** (outer solid
minus the cavity solid) with fill pipe, capped fill port and drain sump; 2 landing
skids on 4 splayed struts; the 1200 mm spray boom with 6 nozzles and tips; a
side-mounted spray pump and flow meter with their plumbing; a gimbal camera on a
nose mast with yoke, ball and lens; 2 GNSS masts; a forward obstacle radar.

Design decisions worth knowing:

- **The fill port breaks the top surface.** The base station dispenses from above, so
  the tank fill pipe runs from the tank roof up through the body and ends in a capped
  port on the canopy where the station's spout can reach it. An earlier revision had
  the filler on the tank roof, where it was sealed inside the body and unreachable.
- **The pump and flow meter are side pods.** The body sits directly on the tank roof,
  so there is no gap between them; mounting the pump outboard (|X| > 200 mm) keeps it
  serviceable and visible.
- **The gimbal sits forward of the tank**, not the body — the tank (548 mm) is longer
  than the body (460 mm), so the camera clears the tank's nose face by 28 mm.

## 5. Finding: the supplied station CAD fouls any drone parked on the deck

This matters for the build, so it is recorded here rather than buried.

The landing platform frame (`Boss-Extrude3`) has its **top face at Y = 1524 mm**.
But in the customer's own station model, ten bodies rise **above** that plane:

| Body | rises above deck | X span (mm) | Z span (mm) |
|---|---|---|---|
| `Cut-Extrude1[1]`, `[2]` (roof halves) | +761 mm | ±1050 | ±900 |
| `Revolve2`, `LPattern1[1..3]` (chemical cartridges 1–4) | **+328 mm** | +328.7 … +848 | −640 … +650 |
| `Mirror5[1..4]` (chemical cartridges 5–8) | **+328 mm** | −848 … −328.7 | −640 … +650 |

The roof halves are fine — they open before the drone lands. **The eight chemical
cartridges are not.** They occupy the band 328.7 ≤ |X| ≤ 848 mm and stand 328 mm proud
of the deck, i.e. straight through the volume a parked drone's arms, legs and spray
boom occupy. With the drone's legs on the deck, its arms (out to |X| = 707 mm at
Y ≈ 1524 + 543) and its 1200 mm boom (|X| ≤ 600 at Y ≈ 1524 + 212) both pass through
that band.

The only clear corridor above the deck is |X| < 328.7 mm — 657 mm wide, which no 2 m
drone fits inside.

This is a defect in the supplied concept CAD, not in the drone. Three ways out, for
the customer to choose:

1. Lower the cartridge tops below Y = 1524 mm (they are 1028 mm tall and currently
   span Y 824 … 1852, so dropping them 328 mm clears the deck).
2. Raise the landing deck to Y ≥ 1852 mm, above the cartridges.
3. Move the cartridges outboard past |X| = 1060 mm, clear of the rotor span.

`verify.py --station <file>` prints this table on every run, so the check stays live
if the station CAD is revised. It is reported, not treated as a drone failure — the
drone itself passes its own footprint check against the 1400 × 1400 mm deck with
250 mm margin each side.

## 6. Files

| File | What it is |
|---|---|
| `drone_model.py` | the parametric model; `python drone_model.py --out . [--station <step>]` |
| `verify.py` | dimensional checks; asserts tank 30 L ±2 % and diagonal 2.0 m ±5 % |
| `render.py` | software offscreen renderer (numpy + Pillow, no GPU, no display) |
| `viewer.html` | standalone WebGL viewer — no CDN, no three.js, no build step |
| `drone.step` | B-rep CAD, AP214, per-solid names and colours — for engineering |
| `drone.stl` | binary mesh, 49 608 triangles — for printing / meshing |
| `drone.glb` | glTF 2.0 binary, 81 meshes, 15 PBR materials — **for the web app viewer** |
| `drone_on_station.glb` | drone parked on the customer's base station, one scene |
| `parts.json` | every parameter, every measurement, every part name |
| `views/*.png` | labelled front / side / top / isometric renders |

### Coordinate system

`+X` right (starboard), `+Y` up, `−Z` forward (nose). Millimetres. Origin at the
centre of the landing footprint, at ground level. This matches both the customer's
station STEP (Y up, mm) and the glTF convention, so no axis fixing is needed in the
browser.

### Running it

The CAD kernel lives in a separate virtualenv (OCP is not in the project `.venv`):

```bash
source /tmp/claude-0/s/920736186569/scratchpad/cadenv/bin/activate
cd /home/user/agridrone/cad
python drone_model.py --out . --station /path/to/drone_demo.step
python verify.py --station /path/to/drone_demo.step
```

`render.py` deliberately needs **only numpy + Pillow**, so it runs in the project venv
with no CAD kernel:

```bash
source /home/user/agridrone/.venv/bin/activate
python render.py --glb drone.glb --out views
```

It parses the GLB itself (container header, chunk table, accessors, buffer views,
node transforms, materials), which doubles as the validity check on that file — if
the GLB were malformed the renders would not be produced.

### Browser viewer

`viewer.html` is a self-contained WebGL viewer: the GLB parser and the renderer are
both inline, so there is **no CDN fetch and no three.js dependency** — it works
offline and drops straight into the web app. It needs http (not `file://`) because
it uses `fetch`:

```bash
cd /home/user/agridrone/cad && python3 -m http.server 8000
# http://localhost:8000/viewer.html
```

Orbit with drag, zoom with the wheel, pan with right-drag or shift-drag; buttons for
iso/front/side/top; a dropdown switches between the drone alone and the drone on the
station. To embed it: `<iframe src="cad/viewer.html?model=drone.glb">`.

It reads `baseColorFactor` as linear and gamma-encodes in the fragment shader, the
same correction `render.py` applies — without it every surface comes out about two
stops too dark.

### Validation performed

| Check | Result |
|---|---|
| `drone.step` re-read and `BRepCheck_Analyzer` on every solid | 81 solids read back, **0 invalid** |
| `drone.glb` parsed independently by `render.py` | glTF 2.0, 81 meshes, 15 materials, 49 608 triangles |
| `drone_on_station.glb` parsed independently | 95 meshes, 16 materials, 35 040 triangles |
| `verify.py` assertions | **ALL CHECKS PASSED** |
| `viewer.html` JavaScript | parses clean under `node --check` |

The browser viewer itself was **not** run — this machine has no display or GPU, so
it is checked by syntax and by sharing its parsing logic with `render.py`, which does
run here against the same files.

> Note: that scratchpad venv is session scratch and can be cleared. The **exports**
> (`drone.step`, `drone.stl`, `drone.glb`) need no kernel to use — only regenerating
> the geometry does. To rebuild after a clean, `pip install cadquery-ocp numpy pillow`
> into any Python 3.11+ venv is enough.
