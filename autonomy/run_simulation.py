#!/usr/bin/env python3
"""End-to-end simulation: one farmer's booking, flown start to finish.

Runs the whole system against the real Supabase database:

    farmer books  ->  operator's mission is generated  ->  base station mixes
    and dose-verifies  ->  drone flies out, sprays, runs dry, comes back,
    refills, resumes where it stopped  ->  final return, tank flush  ->  job
    closed, station looks for the next booking.

The station and the drone never call each other. They hand off through flags on
the `operations` row, exactly as they would in the field, and both run in their
own thread here so the handshake is genuinely concurrent rather than staged.

Usage:
    python run_simulation.py                  # 6-acre field, needs 2 refills
    python run_simulation.py --acres 12       # bigger job, more refills
    python run_simulation.py --fault-tank 3   # block a peristaltic tube
    python run_simulation.py --offline        # no database, in-memory handoff
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

from common import coverage, geo, transit, waypoints as wp          # noqa: E402
from drone.backend import MissionItem                               # noqa: E402
from drone.sim_backend import SimBackend                            # noqa: E402
from drone.sortie import Phase, SortieHooks, SortieRunner, SprayPlan  # noqa: E402
from drone.tank import SprayTank, TankConfig                        # noqa: E402
from station.controller import (ControllerConfig, InMemoryJobBoard,  # noqa: E402
                                StationController)
from station.hardware import PumpFault, build_station               # noqa: E402

LOG = logging.getLogger("sim")
ACCOUNTS = Path("/tmp/claude-0/s/920736186569/scratchpad/device_accounts.json")


# --------------------------------------------------------------------------- #
# pretty output
# --------------------------------------------------------------------------- #
class C:
    G = "\033[32m"; Y = "\033[33m"; R = "\033[31m"; B = "\033[36m"
    D = "\033[90m"; BOLD = "\033[1m"; OFF = "\033[0m"


def banner(text: str) -> None:
    print(f"\n{C.BOLD}{C.B}{'=' * 78}\n  {text}\n{'=' * 78}{C.OFF}")


def say(who: str, text: str, colour: str = "") -> None:
    print(f"  {colour}{who:<9}{C.OFF} {text}")


# --------------------------------------------------------------------------- #
# the field
# --------------------------------------------------------------------------- #
def make_field(base_lat: float, base_lon: float, acres: float,
               offset_m: float = 600.0) -> List[tuple]:
    """A rectangular field of roughly `acres`, `offset_m` north-east of base."""
    area_m2 = acres * geo.M2_PER_ACRE
    width = math.sqrt(area_m2 / 2.0)          # 2:1 rectangle, long axis east
    length = area_m2 / width
    clat, clon = geo.destination_point(base_lat, base_lon, 45.0, offset_m)
    half_x, half_y = length / 2.0, width / 2.0
    corners = []
    for dx, dy in ((-half_x, -half_y), (half_x, -half_y), (half_x, half_y), (-half_x, half_y)):
        corners.append(geo.from_local_xy(dx, dy, clat, clon))
    return corners


def build_plan(base_lat: float, base_lon: float, boundary: List[tuple],
               rules: Dict[str, Any], job_id: str) -> SprayPlan:
    """Turn a field boundary into the three missions the drone flies."""
    plan = coverage.plan_coverage_detailed(
        boundary,
        swath_width_m=float(rules["swath_width_m"]),
        overlap_pct=float(rules["swath_overlap_pct"]),
        headland_m=float(rules["headland_m"]),
    )
    entry = plan.waypoints[0]
    out = transit.plan_transit(base_lat, base_lon, entry[0], entry[1],
                               cruise_alt_m=float(rules["transit_altitude_m"]),
                               climb_alt_m=float(rules["transit_altitude_m"]))
    back = transit.reverse_transit(out)

    home = (base_lat, base_lon, 0.0)
    spray_mission = wp.build_spray_mission(
        home, plan.passes,
        spray_alt_m=float(rules["spray_altitude_m"]),
        spray_speed_mps=float(rules["spray_speed_mps"]))
    out_mission = wp.build_transit_mission(
        home, out, speed_mps=float(rules["transit_speed_mps"]))
    back_mission = wp.build_transit_mission(
        home, back, speed_mps=float(rules["transit_speed_mps"]))

    def to_items(mission, drop_takeoff: bool = False) -> List[MissionItem]:
        """Convert a MissionFile to the drone's MissionItem list.

        `build_transit_mission` emits a complete from-the-pad mission including
        NAV_TAKEOFF, which is right for the .waypoints file an operator loads
        into Mission Planner. But the sortie arms and climbs on its own before
        flying the transit, so for the airborne leg the takeoff item must go:
        it carries lat/lon 0,0 and the drone would steer for null island.
        """
        kept = [w for w in mission.items
                if not (drop_takeoff and w.command == 22)]   # MAV_CMD_NAV_TAKEOFF
        # MissionItem is frozen, so renumber by constructing with the new seq.
        return [MissionItem(seq=n, command=w.command, lat=w.lat, lon=w.lon,
                            alt=w.alt, p1=w.p1, p2=w.p2, p3=w.p3, p4=w.p4,
                            frame=w.frame, current=w.current,
                            autocontinue=w.autocontinue)
                for n, w in enumerate(kept)]

    return SprayPlan(
        job_id=job_id, home_lat=base_lat, home_lon=base_lon,
        spray_path=to_items(spray_mission),
        base_to_field=to_items(out_mission, drop_takeoff=True),
        field_to_base=to_items(back_mission, drop_takeoff=True),
        spray_alt_m=float(rules["spray_altitude_m"]),
        spray_speed_mps=float(rules["spray_speed_mps"]),
        transit_alt_m=float(rules["transit_altitude_m"]),
        transit_speed_mps=float(rules["transit_speed_mps"]),
        swath_m=float(rules["swath_width_m"]),
        ml_per_acre=float(rules["spray_rate_l_per_acre"]) * 1000.0,
    ), plan


# --------------------------------------------------------------------------- #
# the run
# --------------------------------------------------------------------------- #
def run(args) -> int:
    rules = {
        "spray_altitude_m": 3.0, "transit_altitude_m": 30.0,
        "spray_speed_mps": 4.0, "transit_speed_mps": 12.0,
        "swath_width_m": 5.0, "swath_overlap_pct": 15.0, "headland_m": 2.0,
        "tank_capacity_l": 30.0, "spray_rate_l_per_acre": 10.0,
    }
    base_lat, base_lon = args.lat, args.lon
    board = None
    db = None
    station_id_db: Optional[int] = None
    operation_id: Optional[int] = None

    banner("HecTerra autonomous spray — end-to-end simulation")

    # -- cloud -------------------------------------------------------------
    if not args.offline:
        from cloud.client import SupabaseClient
        from cloud.jobboard import SupabaseJobBoard
        if not ACCOUNTS.exists():
            print(f"{C.R}No device accounts at {ACCOUNTS}. Run with --offline, "
                  f"or create them first.{C.OFF}")
            return 2
        creds = json.loads(ACCOUNTS.read_text())
        db = SupabaseClient()
        acct = db.sign_in(creds["station"]["email"], creds["station"]["password"])
        say("cloud", f"signed in as {acct['username']} ({acct['role']})", C.G)

        rows = db.select("drone_rules", {"scope": "eq.global"}, limit=1)
        if rows:
            for k in rules:
                if rows[0].get(k) is not None:
                    rules[k] = float(rows[0][k])
            say("cloud", "flight rules loaded from drone_rules", C.G)

        st = db.select("base_stations", select="station_id,station_serial_no,"
                       "last_known_lat,last_known_lng", limit=1)
        if st:
            station_id_db = st[0]["station_id"]
            if st[0].get("last_known_lat"):
                base_lat = float(st[0]["last_known_lat"])
                base_lon = float(st[0]["last_known_lng"])
            say("cloud", f"base station {st[0]['station_serial_no']} at "
                         f"{base_lat:.5f}, {base_lon:.5f}", C.G)

    say("rules", f"spray {rules['spray_altitude_m']:.0f} m @ {rules['spray_speed_mps']:.0f} m/s, "
                 f"transit {rules['transit_altitude_m']:.0f} m, "
                 f"swath {rules['swath_width_m']:.1f} m, "
                 f"{rules['spray_rate_l_per_acre']:.0f} L/acre")

    # -- the field and the mission ----------------------------------------
    banner("1. Operator plans the mission")
    boundary = make_field(base_lat, base_lon, args.acres)
    area = geo.polygon_area_acres(boundary)
    plan, cov = build_plan(base_lat, base_lon, boundary, rules, job_id="SIM-JOB-1")

    say("mission", f"field {area:.2f} acres, {cov.n_passes} passes on bearing "
                   f"{cov.angle_deg:.0f}, {cov.total_length_m/1000:.2f} km of path")
    say("mission", f"spray mission {len(plan.spray_path)} items "
                   f"({sum(1 for i in plan.spray_path if i.command == 216)} sprayer commands), "
                   f"transit out {len(plan.base_to_field)}, back {len(plan.field_to_base)}")
    tankfuls = math.ceil(area * rules["spray_rate_l_per_acre"] / rules["tank_capacity_l"])
    say("mission", f"needs {tankfuls} tankful(s) -> {tankfuls - 1} refill trip(s)",
        C.Y if tankfuls > 1 else "")

    # -- hardware ----------------------------------------------------------
    banner("2. Base station prepares the mix")
    hw = build_station(simulated=True)
    if args.fault_tank:
        i = args.fault_tank - 1
        hw.pumps[i].set_fault(PumpFault.PARTIAL_BLOCKAGE, severity=0.15)
        say("FAULT", f"peristaltic tube on cartridge {args.fault_tank} blocked 15% "
                     f"— the weight check must catch this", C.R)

    chemicals = [
        {"name": "Glyphosate 41% SL", "ml_per_acre": 1000.0},
        {"name": "Imidacloprid 17.8% SL", "ml_per_acre": 60.0},
        {"name": "Propiconazole 25% EC", "ml_per_acre": 200.0},
    ]
    booking = {
        "id": "SIM-JOB-1", "operation_id": operation_id, "booking_id": None,
        "area_acres": area, "field_name": "Simulation field",
        "chemicals": chemicals,
    }

    if args.offline or db is None:
        board = InMemoryJobBoard([booking])
    else:
        from cloud.jobboard import SupabaseJobBoard
        board = SupabaseJobBoard(db, station_id_db or 1)
        # No live booking? fall back to the in-memory queue so the run still
        # demonstrates the full flow rather than idling.
        probe = board.claim_next_booking(str(station_id_db))
        if probe is None:
            say("cloud", "no booking due at this station right now — running the "
                         "flow on an in-memory booking instead", C.Y)
            board = InMemoryJobBoard([booking])
        else:
            booking = probe
            operation_id = probe.get("operation_id")
            say("cloud", f"claimed operation {operation_id} from the database", C.G)

    ctl = StationController(hw, board=board,
                            config=ControllerConfig(station_id="HT-BS-001",
                                                    require_drone_on_pad=False))

    # -- drone -------------------------------------------------------------
    backend = SimBackend(home_lat=base_lat, home_lon=base_lon,
                         time_multiplier=args.speedup, seed=7)
    backend.connect()
    tank = SprayTank(TankConfig(capacity_ml=rules["tank_capacity_l"] * 1000.0))

    # --- the handshake, exactly as in the field: flags only ---------------
    seen_load_seq = {"n": 0}
    events: List[str] = []

    def station_flags() -> Dict[str, Any]:
        if isinstance(board, InMemoryJobBoard):
            return board.read_station(booking["id"])
        return board.read_drone(operation_id) or {}

    def drone_publish(fields: Dict[str, Any]) -> None:
        if isinstance(board, InMemoryJobBoard):
            board.drone_publish(booking["id"], fields)
        elif operation_id:
            try:
                db.update("operations", {"operation_id": f"eq.{operation_id}"}, fields)
            except Exception as exc:                       # noqa: BLE001
                LOG.debug("publish failed: %s", exc)

    def on_phase(phase: Phase, info: Dict[str, Any]) -> None:
        events.append(phase.value)
        colour = {Phase.SPRAYING: C.G, Phase.TANK_EMPTY: C.Y, Phase.ABORTED: C.R,
                  Phase.JOB_COMPLETE: C.G}.get(phase, "")
        say("drone", f"{phase.value}", colour)
        drone_publish({"current_phase": _phase_to_db(phase)})

    def request_refill(req) -> None:
        say("drone", f"tank dry at waypoint {req.resume_seq} — "
                     f"{req.remaining_acres:.2f} acres left, needs "
                     f"{req.requested_ml/1000:.1f} L", C.Y)
        drone_publish({
            "drone_requests_refill": True, "drone_docked": True,
            "remaining_acres": round(req.remaining_acres, 4),
            "resume_waypoint_index": int(req.resume_seq),
            "returned_seq": seen_load_seq["n"],
        })

    def wait_refill_done(timeout_s: float) -> bool:
        """Wait for the station to stamp a NEW load_seq. A stale flag from the
        previous load must not satisfy this wait, which is why it compares
        sequence numbers rather than reading a boolean."""
        deadline = time.time() + min(timeout_s, 120.0)
        while time.time() < deadline:
            f = station_flags()
            seq = int(f.get("load_seq") or 0)
            if f.get("station_ready") and seq > seen_load_seq["n"]:
                seen_load_seq["n"] = seq
                litres = float(f.get("tank_level_l") or 0)
                tank.fill_to(litres * 1000.0 if litres else tank.config.capacity_ml)
                say("station", f"load {seq} verified and aboard "
                               f"({tank.volume_ml/1000:.1f} L)", C.G)
                drone_publish({"drone_requests_refill": False, "drone_docked": False})
                return True
            time.sleep(0.2)
        say("drone", "timed out waiting for the station", C.R)
        return False

    def wait_cleaning_water(timeout_s: float) -> bool:
        deadline = time.time() + min(timeout_s, 90.0)
        while time.time() < deadline:
            if station_flags().get("cleaning_water_ready"):
                say("station", "flush water loaded", C.G)
                tank.fill_to(5000.0)
                return True
            time.sleep(0.2)
        return False

    def report_cleaning_complete() -> None:
        say("drone", "tank flushed clean", C.G)
        drone_publish({"cleaning_complete": True})

    hooks = SortieHooks(
        on_phase=on_phase, request_refill=request_refill,
        wait_refill_done=wait_refill_done, wait_cleaning_water=wait_cleaning_water,
        report_cleaning_complete=report_cleaning_complete,
        on_status=lambda t: say("drone", t, C.D),
    )
    runner = SortieRunner(backend, tank, plan, hooks)

    # -- run both sides concurrently ---------------------------------------
    banner("3. Station and drone run the job together")
    stop = threading.Event()
    station_err: List[BaseException] = []

    def station_loop() -> None:
        try:
            while not stop.is_set():
                ctl.tick()
                if ctl.state.value not in ("idle",):
                    pass
                time.sleep(0.05)
        except BaseException as exc:                        # noqa: BLE001
            station_err.append(exc)

    prev_state = {"s": ""}

    def watch_station() -> None:
        while not stop.is_set():
            s = ctl.state.value
            if s != prev_state["s"]:
                prev_state["s"] = s
                say("station", s.replace("_", " "), C.B)
            time.sleep(0.05)

    t_station = threading.Thread(target=station_loop, daemon=True)
    t_watch = threading.Thread(target=watch_station, daemon=True)
    t_station.start(); t_watch.start()

    t0 = time.time()
    try:
        result = runner.run()
    except Exception as exc:                                # noqa: BLE001
        stop.set()
        print(f"\n{C.R}The flight failed: {exc}{C.OFF}")
        import traceback; traceback.print_exc()
        return 1
    finally:
        stop.set()
        t_station.join(timeout=3)
        t_watch.join(timeout=3)
    wall = time.time() - t0

    if station_err:
        print(f"{C.R}station thread raised: {station_err[0]}{C.OFF}")

    # -- results -----------------------------------------------------------
    banner("4. Result")
    cl = result.coverage
    say("flight", f"{len(result.sorties)} sortie(s), "
                  f"{result.sorties[-1].sortie if result.sorties else 0} refill(s)")
    say("flight", f"coverage {cl.coverage_pct():.2f}% of {cl.total_length_m/1000:.2f} km")
    gaps = cl.gaps()
    if gaps:
        say("flight", f"{len(gaps)} unsprayed gap(s): "
                      f"{', '.join(f'{a:.0f}-{b:.0f} m' for a, b in gaps[:4])}", C.R)
    else:
        say("flight", "no unsprayed gaps at the refill joins", C.G)
    say("flight", f"double-sprayed overlap {cl.overlap_m():.1f} m "
                  f"({100*cl.overlap_m()/max(cl.total_length_m,1):.2f}%)",
        C.G if cl.overlap_m() < 50 else C.Y)
    say("flight", f"simulated in {wall:.1f} s wall clock at {args.speedup}x")

    logs = getattr(board, "dispense_logs", [])
    if logs:
        verified = sum(1 for d in logs if str(d.get("verdict", "")).lower() == "verified")
        failed = [d for d in logs if str(d.get("verdict", "")).lower() not in
                  ("verified", "ok", "pass")]
        say("doses", f"{len(logs)} dispense(s): {verified} verified, {len(failed)} not")
        for d in failed[:5]:
            say("doses", f"  {d.get('chemical') or d.get('chemical_name')}: "
                         f"{d.get('verdict')} — {d.get('reason') or d.get('failure_reason')}", C.R)

    print()
    if args.fault_tank:
        caught = any(str(d.get("verdict", "")).lower() in ("failed", "cartridge_empty")
                     for d in logs)
        print(f"{C.G if caught else C.R}{'PASS' if caught else 'FAIL'}: "
              f"the blocked tube was {'caught by the weight check' if caught else 'NOT caught'}{C.OFF}")
        return 0 if caught else 1

    ok = cl.coverage_pct() >= 99.0 and not gaps
    print(f"{C.G if ok else C.Y}{'PASS' if ok else 'INCOMPLETE'}: "
          f"field {'fully' if ok else 'partially'} sprayed across "
          f"{len(result.sorties)} sortie(s){C.OFF}")
    if db:
        db.close()
    return 0 if ok else 1


def _phase_to_db(phase: Phase) -> str:
    return {
        Phase.TRANSIT_OUT: "Base_To_Field", Phase.REJOIN: "Base_To_Field",
        Phase.SPRAYING: "Spraying", Phase.TANK_EMPTY: "Spraying",
        Phase.TRANSIT_BACK: "Field_To_Base", Phase.LANDING: "Field_To_Base",
        Phase.AWAITING_REFILL: "Refilling", Phase.REFILLED: "Refilling",
        Phase.JOB_COMPLETE: "Complete", Phase.CLEANING_COMPLETE: "Complete",
    }.get(phase, "Idle")


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--acres", type=float, default=6.0, help="field size (default 6)")
    p.add_argument("--lat", type=float, default=20.5922)
    p.add_argument("--lon", type=float, default=78.9596)
    p.add_argument("--speedup", type=float, default=120.0, help="sim time multiplier")
    p.add_argument("--fault-tank", type=int, default=0, metavar="N",
                   help="block the peristaltic tube on cartridge N (1-8)")
    p.add_argument("--offline", action="store_true", help="skip Supabase entirely")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s")
    try:
        return run(args)
    except KeyboardInterrupt:
        print("\ninterrupted")
        return 130


if __name__ == "__main__":
    sys.exit(main())
