"""Tests for the drone companion agent, all flown against ``SimBackend``.

SPEC section 6: the ArduPilot SITL binary cannot be executed in this sandbox, so
``MavlinkBackend`` is checked statically (test 8) and everything else is flown
on the kinematic model.  The whole suite runs in a few seconds because the
simulator integrates at a fixed step under a time multiplier.
"""

from __future__ import annotations

import inspect
import math
import pathlib
import sys
import threading
import time

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from drone.backend import (  # noqa: E402
    MAV_CMD_DO_SPRAYER,
    MAV_CMD_NAV_TAKEOFF,
    MAV_CMD_NAV_WAYPOINT,
    DroneState,
    FlightBackend,
    MissionItem,
    format_waypoints_text,
    haversine_m,
    offset_m,
    parse_waypoints_text,
)
from drone.sim_backend import SimBackend, SimConfig  # noqa: E402
from drone.sortie import (  # noqa: E402
    CoverageLog,
    PathGeometry,
    Phase,
    SortieHooks,
    SortieRunner,
    SprayMonitor,
    SprayPlan,
)
from drone.tank import M2_PER_ACRE, SprayTank, TankConfig, area_acres  # noqa: E402

HOME_LAT = 18.5204
HOME_LON = 73.8567
SEED = 20251222


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def make_sim(multiplier: float = 400.0, **kw) -> SimBackend:
    kw.setdefault("track_log_interval_s", 0.25)
    cfg = SimConfig(
        home_lat=HOME_LAT,
        home_lon=HOME_LON,
        time_multiplier=multiplier,
        seed=SEED,
        **kw,
    )
    sim = SimBackend(cfg)
    assert sim.connect(timeout=10.0)
    return sim


def point_to_segment_m(p: tuple[float, float], a: tuple[float, float],
                       b: tuple[float, float]) -> float:
    """Distance in metres from lat/lon point ``p`` to the segment ``a``-``b``."""
    from drone.backend import meters_per_degree

    m_lat, m_lon = meters_per_degree(a[0])
    ax, ay = 0.0, 0.0
    bx, by = (b[1] - a[1]) * m_lon, (b[0] - a[0]) * m_lat
    px, py = (p[1] - a[1]) * m_lon, (p[0] - a[0]) * m_lat
    dx, dy = bx - ax, by - ay
    den = dx * dx + dy * dy
    t = 0.0 if den <= 1e-12 else max(0.0, min(1.0, (px * dx + py * dy) / den))
    return math.hypot(px - t * dx, py - t * dy)


def coverage_rows(f_lat: float, f_lon: float, rows: int, row_len: float,
                  swath: float, alt: float = 3.0, speed: float = 5.0,
                  start_seq: int = 0) -> list[MissionItem]:
    """A boustrophedon spray path: DO_CHANGE_SPEED, DO_SPRAYER on, rows, off."""
    items: list[MissionItem] = []
    seq = start_seq
    items.append(MissionItem.change_speed(seq, speed))
    seq += 1
    items.append(MissionItem.sprayer(seq, True))
    seq += 1
    for r in range(rows):
        y = r * swath
        xs = (0.0, row_len) if r % 2 == 0 else (row_len, 0.0)
        for x in xs:
            lat, lon = offset_m(f_lat, f_lon, x, y)
            items.append(MissionItem.waypoint(seq, lat, lon, alt))
            seq += 1
    items.append(MissionItem.sprayer(seq, False))
    return items


@pytest.fixture
def sim():
    s = make_sim()
    yield s
    s.close()


# --------------------------------------------------------------------------
# 1. connect / arm / takeoff / land
# --------------------------------------------------------------------------
def test_connect_arm_takeoff_land(sim: SimBackend):
    st = sim.get_state()
    assert st.connected and st.gps_fix_type >= 3 and st.satellites_visible >= 6
    assert not st.armed and st.alt_agl_m == pytest.approx(0.0, abs=0.01)

    assert sim.set_mode("GUIDED")
    assert sim.arm(), "pre-arm should pass with a 3D fix on the ground"
    assert sim.get_state().armed

    assert sim.takeoff(15.0, timeout=120.0), "takeoff did not report reaching altitude"
    st = sim.get_state()
    assert st.alt_agl_m == pytest.approx(15.0, abs=0.6), f"alt {st.alt_agl_m}"
    assert st.alt_msl_m == pytest.approx(15.0 + sim.cfg.home_alt_msl_m, abs=0.6)
    # climb took roughly alt / climb_rate, plus the acceleration ramp
    assert 6.0 <= st.time_s <= 15.0, f"takeoff timing implausible: {st.time_s:.1f}s"
    assert st.battery_remaining_pct < 100.0 and st.battery_voltage_v > 40.0

    assert sim.land(timeout=180.0), "did not land and disarm"
    st = sim.get_state()
    assert not st.armed
    assert st.alt_agl_m == pytest.approx(0.0, abs=0.2)
    assert haversine_m(st.lat, st.lon, HOME_LAT, HOME_LON) < 2.0


# --------------------------------------------------------------------------
# 2. mission upload / download round-trip
# --------------------------------------------------------------------------
def test_mission_upload_download_roundtrip(sim: SimBackend):
    items = [MissionItem.takeoff(0, 15.0, HOME_LAT, HOME_LON)]
    for i in range(1, 6):
        lat, lon = offset_m(HOME_LAT, HOME_LON, 60.0 * i, 40.0 * i)
        items.append(MissionItem.waypoint(i, lat, lon, 15.0 + i))
    assert len(items) == 6

    assert sim.upload_mission(items)
    got = sim.download_mission()
    assert got == items, "mission round-trip is not exact"
    assert sim.get_state().mission_count == 6

    # and the on-disk .waypoints text round-trips too (SPEC section 5).
    # The format carries 8 decimal places of lat/lon, i.e. ~1 mm, so text
    # round-trips are compared positionally rather than bit-for-bit.
    text = format_waypoints_text(items)
    assert text.splitlines()[0] == "QGC WPL 110"
    assert len(text.splitlines()) == 7
    assert text.splitlines()[1].count("\t") == 11
    reparsed = parse_waypoints_text(text)
    assert len(reparsed) == len(items)
    for got_item, want in zip(reparsed, items):
        assert (got_item.seq, got_item.command, got_item.frame, got_item.current,
                got_item.autocontinue) == (want.seq, want.command, want.frame,
                                           want.current, want.autocontinue)
        assert (got_item.p1, got_item.p2, got_item.p3, got_item.p4) == (
            want.p1, want.p2, want.p3, want.p4)
        assert got_item.alt == pytest.approx(want.alt, abs=1e-6)
        assert haversine_m(got_item.lat, got_item.lon, want.lat, want.lon) < 0.002
    assert reparsed[0].command == MAV_CMD_NAV_TAKEOFF
    assert sim.upload_mission(reparsed) and sim.download_mission() == reparsed

    assert sim.clear_mission()
    assert sim.download_mission() == []


# --------------------------------------------------------------------------
# 3. AUTO mission: order, ground track, timing
# --------------------------------------------------------------------------
def test_auto_mission_order_track_and_timing(sim: SimBackend):
    cruise = sim.cfg.cruise_speed_mps
    legs_xy = [(0.0, 0.0), (300.0, 0.0), (600.0, 150.0), (900.0, 150.0), (1200.0, 0.0)]
    alt = 20.0
    items = [MissionItem.takeoff(0, alt, HOME_LAT, HOME_LON)]
    points = []
    for i, (x, y) in enumerate(legs_xy, start=1):
        lat, lon = offset_m(HOME_LAT, HOME_LON, x, y)
        points.append((lat, lon))
        items.append(MissionItem.waypoint(i, lat, lon, alt))

    assert sim.upload_mission(items)
    assert sim.arm() and sim.start_mission()
    assert sim.wait_mission_finished(timeout=900.0), "mission never finished"

    # -- order ---------------------------------------------------------
    assert sim.visited_sequence() == [0, 1, 2, 3, 4, 5]

    events = {e.seq: e for e in sim.waypoint_events}
    for seq, (lat, lon) in zip(range(1, 6), points):
        e = events[seq]
        assert haversine_m(e.lat, e.lon, lat, lon) <= sim.cfg.capture_radius_m + 1.0, (
            f"waypoint {seq} marked reached {haversine_m(e.lat, e.lon, lat, lon):.1f} m away"
        )

    # -- ground track stays on the legs --------------------------------
    t_start, t_end = events[1].t, events[5].t
    deviations = [
        min(point_to_segment_m((s.lat, s.lon), points[i], points[i + 1])
            for i in range(len(points) - 1))
        for s in sim.track
        if t_start <= s.t <= t_end
    ]
    assert deviations, "no track samples recorded during the mission"
    assert max(deviations) <= 15.0, f"worst track deviation {max(deviations):.1f} m"
    assert sum(deviations) / len(deviations) <= 3.0, "mean track deviation too high"

    # -- timing within ~20 % of distance / speed ------------------------
    path_m = sum(haversine_m(*points[i], *points[i + 1]) for i in range(len(points) - 1))
    expected_s = path_m / cruise
    actual_s = t_end - t_start
    assert abs(actual_s - expected_s) / expected_s <= 0.20, (
        f"flew {path_m:.0f} m in {actual_s:.1f}s, expected ~{expected_s:.1f}s"
    )

    # altitude held during the cruise
    cruise_alts = [s.alt_agl_m for s in sim.track if t_start <= s.t <= t_end]
    assert max(abs(a - alt) for a in cruise_alts) <= 1.0


# --------------------------------------------------------------------------
# 4. DO_SPRAYER items toggle the boom on the right legs
# --------------------------------------------------------------------------
def test_do_sprayer_items_toggle_on_the_right_legs(sim: SimBackend):
    alt = 5.0
    xy = [(0.0, 0.0), (200.0, 0.0), (200.0, 120.0), (400.0, 120.0)]
    pts = [offset_m(HOME_LAT, HOME_LON, x, y) for x, y in xy]

    items = [MissionItem.takeoff(0, alt, HOME_LAT, HOME_LON)]
    items.append(MissionItem.waypoint(1, *pts[0], alt))
    items.append(MissionItem.sprayer(2, True))          # on at the field entry
    items.append(MissionItem.waypoint(3, *pts[1], alt))
    items.append(MissionItem.waypoint(4, *pts[2], alt))
    items.append(MissionItem.sprayer(5, False))         # off at the field exit
    items.append(MissionItem.waypoint(6, *pts[3], alt))

    assert sim.upload_mission(items)
    assert sim.arm() and sim.start_mission()
    assert sim.wait_mission_finished(timeout=900.0)
    assert sim.visited_sequence() == [0, 1, 2, 3, 4, 5, 6]

    ev = {e.seq: e for e in sim.waypoint_events}
    t_on, t_off = ev[2].t, ev[5].t
    assert t_on < t_off

    # the ON item fired at the entry waypoint and the OFF at the exit waypoint
    assert haversine_m(ev[2].lat, ev[2].lon, *pts[0]) <= sim.cfg.capture_radius_m + 1.5
    assert haversine_m(ev[5].lat, ev[5].lon, *pts[2]) <= sim.cfg.capture_radius_m + 1.5

    on_window = [s for s in sim.track if t_on < s.t < t_off]
    before = [s for s in sim.track if s.t < t_on]
    after = [s for s in sim.track if s.t > t_off]
    assert on_window and before and after
    assert all(s.sprayer_on for s in on_window), "sprayer dropped out mid-swath"
    assert not any(s.sprayer_on for s in before), "sprayed before the ON item"
    assert not any(s.sprayer_on for s in after), "still spraying after the OFF item"
    assert not sim.get_state().sprayer_on

    # sprayed length matches the two legs it was commanded on for
    sprayed_m = sum(
        haversine_m(a.lat, a.lon, b.lat, b.lon)
        for a, b in zip(on_window, on_window[1:])
    )
    expected = haversine_m(*pts[0], *pts[1]) + haversine_m(*pts[1], *pts[2])
    assert sprayed_m == pytest.approx(expected, rel=0.10)


# --------------------------------------------------------------------------
# 5. the tank drains only while spraying, at the configured rate
# --------------------------------------------------------------------------
def test_tank_drains_only_while_spraying_at_the_configured_rate():
    # -- unit level ----------------------------------------------------
    tank = SprayTank(TankConfig(), start_ml=30_000.0)
    assert tank.volume_ml == 30_000.0 and not tank.is_empty() and not tank.is_low()
    used = tank.spray_distance(1_000.0, 4.0, 10_000.0)
    assert used == pytest.approx(1_000.0 * 4.0 / M2_PER_ACRE * 10_000.0, rel=1e-9)
    assert tank.volume_ml == pytest.approx(30_000.0 - used, rel=1e-9)
    assert tank.spray_distance(0.0, 4.0, 10_000.0) == 0.0

    lows: list[float] = []
    tank.on_low = lows.append
    tank.drain_ml(30_000.0)
    assert tank.is_empty() and tank.volume_ml == 0.0 and lows, "low-level warning never fired"
    assert tank.read_sensor_ml() == pytest.approx(0.0, abs=400.0)

    # -- in flight ------------------------------------------------------
    sim = make_sim()
    try:
        swath, rate, alt = 4.0, 10_000.0, 4.0
        a = offset_m(HOME_LAT, HOME_LON, 0.0, 0.0)
        b = offset_m(HOME_LAT, HOME_LON, 400.0, 0.0)
        c = offset_m(HOME_LAT, HOME_LON, 400.0, 400.0)
        items = [
            MissionItem.takeoff(0, alt, HOME_LAT, HOME_LON),
            MissionItem.waypoint(1, *a, alt),       # dry transit leg
            MissionItem.waypoint(2, *b, alt),
            MissionItem.sprayer(3, True),
            MissionItem.waypoint(4, *c, alt),       # sprayed leg
            MissionItem.sprayer(5, False),
        ]
        flight_tank = SprayTank(TankConfig(), start_ml=30_000.0)
        plan = SprayPlan(job_id="t5", home_lat=HOME_LAT, home_lon=HOME_LON,
                         spray_path=items, swath_m=swath, ml_per_acre=rate)
        monitor = SprayMonitor(sim, flight_tank, PathGeometry(items), plan,
                               CoverageLog(PathGeometry(items).total_length_m))
        # the probe is registered first so it reads the tank *before* the
        # monitor drains it on that same state update
        samples: list[tuple[bool, float]] = []
        sim.add_state_observer(lambda s: samples.append((s.sprayer_on, flight_tank.volume_ml)))
        sim.add_state_observer(monitor)
        monitor.begin(1, 0.0)

        assert sim.upload_mission(items)
        assert sim.arm() and sim.start_mission()
        assert sim.wait_mission_finished(timeout=900.0)
        monitor.end()

        # nothing may drain before the sprayer comes on
        first_on = next(i for i, (on, _v) in enumerate(samples) if on)
        assert first_on > 100, "sprayer came on before the dry transit was flown"
        assert all(v == 30_000.0 for _on, v in samples[:first_on + 1]), (
            "tank drained with the sprayer off"
        )
        assert samples[-1][0] is False and samples[-1][1] < 30_000.0
        leg_m = haversine_m(*b, *c)
        expected_ml = area_acres(leg_m, swath) * rate
        drained = 30_000.0 - flight_tank.volume_ml
        assert drained == pytest.approx(expected_ml, rel=0.05), (
            f"drained {drained:.0f} ml for a {leg_m:.0f} m sprayed leg, expected {expected_ml:.0f}"
        )
        assert monitor.sprayed_ml == pytest.approx(drained, rel=1e-6)
    finally:
        sim.close()


# --------------------------------------------------------------------------
# 6. the full refill-and-resume cycle
# --------------------------------------------------------------------------
def test_refill_and_resume_three_tankfuls_cover_the_field_exactly():
    swath, rate = 4.0, 10_000.0
    tank_cfg = TankConfig(capacity_ml=30_000.0)
    usable_per_tank = tank_cfg.capacity_ml - tank_cfg.empty_ml
    # three tankfuls of path: a bit over two full tanks' worth
    target_m = 2.3 * usable_per_tank / rate * M2_PER_ACRE / swath

    f_lat, f_lon = offset_m(HOME_LAT, HOME_LON, 300.0, 250.0)
    row_len = 200.0
    rows = int(round(target_m / (row_len + swath)))
    spray_path = coverage_rows(f_lat, f_lon, rows=rows, row_len=row_len, swath=swath)
    geom = PathGeometry(spray_path)
    assert geom.total_length_m == pytest.approx(target_m, rel=0.05)

    base_to_field = [
        MissionItem.takeoff(0, 25.0, HOME_LAT, HOME_LON),
        MissionItem.waypoint(1, *offset_m(HOME_LAT, HOME_LON, 150.0, 125.0), 25.0),
        MissionItem.waypoint(2, f_lat, f_lon, 25.0),
        MissionItem.waypoint(3, f_lat, f_lon, 3.0),
    ]
    field_to_base = [
        MissionItem.waypoint(0, f_lat, f_lon, 25.0),
        MissionItem.waypoint(1, *offset_m(HOME_LAT, HOME_LON, 150.0, 125.0), 25.0),
        MissionItem.waypoint(2, HOME_LAT, HOME_LON, 25.0),
    ]
    plan = SprayPlan(
        job_id="t6", home_lat=HOME_LAT, home_lon=HOME_LON, spray_path=spray_path,
        base_to_field=base_to_field, field_to_base=field_to_base,
        swath_m=swath, ml_per_acre=rate,
    )

    sim = make_sim(multiplier=800.0, track_log_interval_s=2.0)
    tank = SprayTank(tank_cfg, start_ml=30_000.0)
    refills: list[dict] = []
    done = threading.Event()

    def request_refill(req) -> None:
        refills.append(req.to_dict())
        tank.fill_to(req.requested_ml)       # the base station's job
        done.set()

    def wait_refill(timeout: float) -> bool:
        ok = done.wait(timeout)
        done.clear()
        return ok

    hooks = SortieHooks(
        request_refill=request_refill,
        wait_refill_done=wait_refill,
        wait_cleaning_water=lambda t: bool(tank.fill_to(8_000.0)),
        report_cleaning_complete=lambda: None,
    )
    try:
        result = SortieRunner(sim, tank, plan, hooks).run()
    finally:
        sim.close()

    assert result.completed, f"job did not complete: {result.aborted_reason}"
    assert len(result.sorties) == 3, [s.to_dict() for s in result.sorties]
    assert [s.reason for s in result.sorties] == ["tank_empty", "tank_empty", "field_complete"]
    assert len(refills) == 2, "should have asked the station for exactly two refills"

    # each refill asks only for what the remaining area needs
    for req in refills:
        expected = area_acres(req["remaining_path_m"], swath) * rate + tank_cfg.empty_ml
        assert req["requested_ml"] == pytest.approx(min(expected, 30_000.0), rel=0.01)

    # -- each sortie resumes exactly where the last one stopped ---------
    for prev, nxt in zip(result.sorties, result.sorties[1:]):
        assert nxt.start_seq == prev.end_seq, "resumed from the wrong mission item"
        assert nxt.start_s_m == pytest.approx(prev.end_s_m, abs=1e-6), (
            "resumed at the wrong point along the path"
        )

    # -- no gap, no double-spray ----------------------------------------
    cov = result.coverage
    assert cov is not None
    assert cov.gaps(tol_m=1.0) == [], f"unsprayed gaps: {cov.gaps(tol_m=1.0)}"
    assert cov.overlap_m() <= 1.0, f"double-sprayed {cov.overlap_m():.2f} m"
    assert cov.coverage_pct() >= 99.5
    assert cov.covered_m() == pytest.approx(geom.total_length_m, rel=0.005)

    per_sortie = cov.per_sortie()
    assert sorted(per_sortie) == [1, 2, 3]
    assert per_sortie[1][0] == pytest.approx(0.0, abs=1.0)
    assert per_sortie[3][1] == pytest.approx(geom.total_length_m, abs=1.0)

    # -- volumes add up --------------------------------------------------
    expected_ml = area_acres(geom.total_length_m, swath) * rate
    assert result.total_sprayed_ml == pytest.approx(expected_ml, rel=0.05)
    assert result.cleaning_complete

    # -- the phase sequence is the one SPEC section 3 describes ----------
    phases = [p.value for _, p, _ in result.phases]
    assert phases.count(Phase.AWAITING_REFILL.value) == 2
    assert phases.count(Phase.TANK_EMPTY.value) == 2
    assert phases.count(Phase.SPRAYING.value) == 3
    assert phases.count(Phase.REJOIN.value) == 2
    assert phases.index(Phase.TANK_EMPTY.value) < phases.index(Phase.AWAITING_REFILL.value)
    assert phases[-1] == Phase.JOB_COMPLETE.value


# --------------------------------------------------------------------------
# 7. the post-job cleaning handshake
# --------------------------------------------------------------------------
def test_cleaning_handshake_runs_in_the_right_order():
    swath, rate = 4.0, 10_000.0
    f_lat, f_lon = offset_m(HOME_LAT, HOME_LON, 120.0, 80.0)
    spray_path = coverage_rows(f_lat, f_lon, rows=2, row_len=80.0, swath=swath)
    plan = SprayPlan(
        job_id="t7", home_lat=HOME_LAT, home_lon=HOME_LON, spray_path=spray_path,
        base_to_field=[MissionItem.takeoff(0, 20.0, HOME_LAT, HOME_LON),
                       MissionItem.waypoint(1, f_lat, f_lon, 20.0)],
        field_to_base=[MissionItem.waypoint(0, HOME_LAT, HOME_LON, 20.0)],
        swath_m=swath, ml_per_acre=rate, cleaning_flush_s=20.0,
    )

    sim = make_sim(multiplier=400.0)
    tank = SprayTank(TankConfig(), start_ml=30_000.0)
    events: list[tuple[str, float]] = []

    def phase(p: Phase, info: dict) -> None:
        events.append((p.value, info.get("t", 0.0)))

    def cleaning_water(timeout: float) -> bool:
        events.append(("station_poured_cleaning_water", sim.get_state().time_s))
        assert not sim.get_state().armed, "station must only fill a landed drone"
        tank.fill_to(9_000.0)
        return True

    def cleaning_done() -> None:
        events.append(("reported_cleaning_complete", sim.get_state().time_s))

    hooks = SortieHooks(on_phase=phase, wait_cleaning_water=cleaning_water,
                        report_cleaning_complete=cleaning_done)
    try:
        result = SortieRunner(sim, tank, plan, hooks).run()
        servo_after = sim.get_servo(plan.nozzle_servo_channel)
        pump_log = [s.text for s in sim.status_log() if "SERVO9" in s.text]
    finally:
        sim.close()

    assert result.completed and result.cleaning_complete
    names = [n for n, _ in events]
    order = [
        Phase.LANDED.value,
        Phase.AWAITING_CLEANING_WATER.value,
        "station_poured_cleaning_water",
        Phase.FLUSHING.value,
        Phase.CLEANING_COMPLETE.value,
        "reported_cleaning_complete",
        Phase.JOB_COMPLETE.value,
    ]
    positions = [names.index(n) for n in order]
    assert positions == sorted(positions), f"cleaning handshake out of order: {names}"

    # the nozzle pump really ran, then was shut off, and the tank is now empty
    assert pump_log[:2] == [f"SERVO9 -> {plan.nozzle_servo_pwm_on}",
                            f"SERVO9 -> {plan.nozzle_servo_pwm_off}"]
    assert servo_after == plan.nozzle_servo_pwm_off
    assert tank.volume_ml == pytest.approx(0.0, abs=1.0), "flush water was not pushed through"

    flush_phase = next(i for _t, p, i in result.phases if p is Phase.FLUSHING)
    assert flush_phase["tank_ml"] == pytest.approx(9_000.0, abs=1.0)


# --------------------------------------------------------------------------
# 8. MavlinkBackend: static interface conformance only (cannot be run here)
# --------------------------------------------------------------------------
def test_mavlink_backend_implements_the_interface_statically():
    from drone.mavlink_backend import MavlinkBackend, MavlinkConfig

    assert issubclass(MavlinkBackend, FlightBackend)
    assert not inspect.isabstract(MavlinkBackend), "abstract methods left unimplemented"

    abstracts = sorted(FlightBackend.__abstractmethods__)
    assert len(abstracts) >= 20
    for name in abstracts:
        base = getattr(FlightBackend, name)
        impl = getattr(MavlinkBackend, name, None)
        assert impl is not None, f"{name} missing"
        assert impl is not base, f"{name} is not overridden"
        if isinstance(base, property) or isinstance(impl, property):
            continue
        base_sig, impl_sig = inspect.signature(base), inspect.signature(impl)
        assert list(base_sig.parameters) == list(impl_sig.parameters), (
            f"{name}{impl_sig} does not match {name}{base_sig}"
        )

    # constructing it must not touch the network
    b = MavlinkBackend(MavlinkConfig(device="tcp:127.0.0.1:5760"))
    assert b.connected is False
    assert isinstance(b.get_state(), DroneState)
    assert b.status_log() == []
    assert b.cfg.device == "tcp:127.0.0.1:5760"

    # the command numbers it sends are the ones SPEC section 5 lists
    from pymavlink.dialects.v20 import ardupilotmega as mav

    assert (MAV_CMD_DO_SPRAYER, MAV_CMD_NAV_WAYPOINT, MAV_CMD_NAV_TAKEOFF) == (
        mav.MAV_CMD_DO_SPRAYER, mav.MAV_CMD_NAV_WAYPOINT, mav.MAV_CMD_NAV_TAKEOFF
    )

    # a few methods an operator needs from Mission Planner over telemetry
    for extra in ("configure_sprayer", "set_groundspeed", "pause", "resume",
                  "condition_yaw", "set_roi", "mode_id"):
        assert callable(getattr(MavlinkBackend, extra)), extra


# --------------------------------------------------------------------------
# extra: the model is reproducible for a seed
# --------------------------------------------------------------------------
def _scripted_run() -> tuple[list, list]:
    """Same mission twice, with every command issued before the clock starts."""
    sim = SimBackend(
        SimConfig(home_lat=HOME_LAT, home_lon=HOME_LON, time_multiplier=600.0,
                  seed=SEED, track_log_interval_s=1.0, autostart_clock=False)
    )
    try:
        assert sim.connect()
        pts = [offset_m(HOME_LAT, HOME_LON, x, y)
               for x, y in ((0.0, 0.0), (250.0, 120.0), (250.0, 300.0))]
        items = [MissionItem.takeoff(0, 12.0, HOME_LAT, HOME_LON)]
        items += [MissionItem.waypoint(i, *p, 12.0) for i, p in enumerate(pts, start=1)]
        assert sim.upload_mission(items)
        assert sim.arm() and sim.start_mission()
        sim.start_clock()
        assert sim.wait_mission_finished(timeout=900.0)
        # truncate at the last mission event: how many extra samples get logged
        # after that depends on when the caller happens to call close(), which
        # is wall-clock, not model, behaviour
        events = [(e.seq, round(e.t, 9), e.lat, e.lon) for e in sim.waypoint_events]
        t_end = sim.waypoint_events[-1].t
        return (
            events,
            [(round(s.t, 9), s.lat, s.lon, s.alt_agl_m, s.battery_pct)
             for s in sim.track if s.t <= t_end],
        )
    finally:
        sim.close()


def test_simulation_is_reproducible_for_a_seed():
    events_a, track_a = _scripted_run()
    events_b, track_b = _scripted_run()
    assert events_a == events_b, "waypoint timing differs between identical runs"
    assert track_a == track_b, "ground track differs between identical runs"
    assert len(track_a) > 10


# --------------------------------------------------------------------------
# extra: the operator interface (HTTP + WebSocket) on the agent
# --------------------------------------------------------------------------
def test_agent_operator_interface_http_and_websocket():
    import json
    import urllib.request

    from websockets.sync.client import connect

    from drone.agent import AgentConfig, DroneAgent

    agent = DroneAgent(
        AgentConfig(backend="sim", time_multiplier=300.0, http_port=0, ws_port=0,
                    video_port=0, video_fps=4.0, home_lat=HOME_LAT, home_lon=HOME_LON)
    )
    agent.start()
    base = f"http://127.0.0.1:{agent.cfg.http_port}"

    def post(path: str, payload: dict) -> dict:
        req = urllib.request.Request(
            base + path, data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        return json.loads(urllib.request.urlopen(req, timeout=30).read())

    def get(path: str) -> dict:
        return json.loads(urllib.request.urlopen(base + path, timeout=10).read())

    try:
        assert get("/health")["ok"]
        agent.tank.fill_to(30_000.0)

        assert post("/command", {"cmd": "arm"})["ok"]
        assert post("/command", {"cmd": "takeoff", "alt_m": 12.0})["ok"]
        tele = get("/telemetry")
        assert tele["alt_agl_m"] == pytest.approx(12.0, abs=0.8)
        assert tele["armed"] and tele["tank_ml"] == 30_000.0
        assert tele["drone_id"] == "drone-001" and tele["backend"] == "sim"

        wps = format_waypoints_text(
            [MissionItem.takeoff(0, 12.0, HOME_LAT, HOME_LON),
             MissionItem.waypoint(1, *offset_m(HOME_LAT, HOME_LON, 80.0, 60.0), 12.0)]
        )
        assert post("/mission", {"waypoints": wps})["count"] == 2
        down = post("/command", {"cmd": "mission_download"})
        assert len(down["items"]) == 2
        assert down["waypoints"].startswith("QGC WPL 110")

        assert post("/command", {"cmd": "sprayer", "on": True})["ok"]
        assert get("/telemetry")["sprayer_on"] is True
        assert post("/command", {"cmd": "sprayer", "on": False})["ok"]
        assert post("/command", {"cmd": "param_set", "name": "SPRAY_ENABLE",
                                 "value": 1.0})["ok"]
        assert post("/command", {"cmd": "param_get", "name": "SPRAY_ENABLE"})["value"] == 1.0
        assert post("/command", {"cmd": "servo", "channel": 9, "pwm": 1500})["ok"]
        assert post("/command", {"cmd": "bogus"})["ok"] is False
        assert post("/command", {"cmd": "rtl"})["ok"]

        # websocket: telemetry stream plus commands over the same socket
        with connect(f"ws://127.0.0.1:{agent.cfg.ws_port}", open_timeout=10) as ws:
            first = json.loads(ws.recv(timeout=5))
            assert first["type"] == "telemetry" and "lat" in first["data"]
            ws.send(json.dumps({"id": 42, "cmd": "mode", "params": {"mode": "LOITER"}}))
            ack = None
            for _ in range(12):
                msg = json.loads(ws.recv(timeout=5))
                if msg.get("type") == "ack":
                    ack = msg
                    break
            assert ack is not None and ack["ok"] and ack["id"] == 42
        assert agent.backend.get_state().mode == "LOITER"
        assert agent.video is not None and agent.video.frames_rendered >= 1
        assert len(agent.video.latest_jpeg()) > 1000
    finally:
        agent.stop()


# --------------------------------------------------------------------------
# extra: fly a mission generated by common/ (the operator-side mission library)
# --------------------------------------------------------------------------
def test_flies_a_mission_generated_by_the_common_library():
    """Interop check: real .waypoints files from ``common/`` fly end to end.

    Skipped when ``common/`` is absent or its API has moved -- it belongs to a
    sibling agent and this suite must not depend on its state.
    """
    coverage_mod = pytest.importorskip("common.coverage")
    waypoints_mod = pytest.importorskip("common.waypoints")
    transit_mod = pytest.importorskip("common.transit")

    f0 = offset_m(HOME_LAT, HOME_LON, 300.0, 250.0)
    poly = [f0, offset_m(*f0, 120.0, 0.0), offset_m(*f0, 120.0, 70.0), offset_m(*f0, 0.0, 70.0)]
    try:
        plan_c = coverage_mod.plan_coverage_detailed(poly, swath_width_m=4.0, overlap_pct=10.0)
        passes = [p.points for p in plan_c.passes]
        spray_text = waypoints_mod.build_spray_mission(
            (HOME_LAT, HOME_LON), passes, spray_alt_m=3.0, spray_speed_mps=5.0
        ).to_text()
        entry = transit_mod.plan_transit(
            HOME_LAT, HOME_LON, *passes[0][0], cruise_alt_m=25.0, climb_alt_m=10.0
        )
        out_text = waypoints_mod.build_transit_mission((HOME_LAT, HOME_LON), entry).to_text()
        back_text = waypoints_mod.build_return_mission(
            (HOME_LAT, HOME_LON), transit_mod.reverse_transit(entry)
        ).to_text()
    except (AttributeError, TypeError) as exc:            # sibling API moved
        pytest.skip(f"common/ API mismatch: {exc}")

    spray = parse_waypoints_text(spray_text)
    assert spray[0].command == MAV_CMD_NAV_WAYPOINT and spray[0].current == 1, (
        "expected a Mission Planner home line at seq 0"
    )
    geom = PathGeometry(spray)
    intervals = geom.spray_intervals()
    assert len(intervals) > 1, "a per-pass path should toggle the boom per row"
    assert geom.sprayable_length_m() < geom.total_length_m, "turns must not be sprayed"

    plan = SprayPlan(
        job_id="interop", home_lat=HOME_LAT, home_lon=HOME_LON, spray_path=spray,
        base_to_field=parse_waypoints_text(out_text),
        field_to_base=parse_waypoints_text(back_text),
        swath_m=4.0, ml_per_acre=10_000.0,
    )
    sim = make_sim(multiplier=800.0, track_log_interval_s=2.0)
    tank = SprayTank(TankConfig(), start_ml=30_000.0)
    done = threading.Event()

    def request_refill(req) -> None:
        tank.fill_to(req.requested_ml)
        done.set()

    def wait_refill(timeout: float) -> bool:
        ok = done.wait(timeout)
        done.clear()
        return ok

    hooks = SortieHooks(request_refill=request_refill, wait_refill_done=wait_refill,
                        wait_cleaning_water=lambda t: bool(tank.fill_to(8_000.0)),
                        report_cleaning_complete=lambda: None)
    try:
        result = SortieRunner(sim, tank, plan, hooks).run()
    finally:
        sim.close()

    assert result.completed, result.aborted_reason
    assert result.cleaning_complete
    cov = result.coverage
    # the boom shuts off inside each row-end acceptance radius, so a metre or so
    # per row is legitimately unsprayed; everything else must be covered
    assert cov.coverage_pct() >= 98.0, cov.summary()
    assert cov.overlap_m() <= 2.0
    assert all(b - a <= 2.0 for a, b in cov.gaps(tol_m=1.0)), cov.gaps(tol_m=1.0)


# --------------------------------------------------------------------------
# extra: coverage book-keeping itself
# --------------------------------------------------------------------------
def test_coverage_log_detects_gaps_and_overlaps():
    cov = CoverageLog(100.0)
    cov.add(0.0, 40.0, 1)
    cov.add(40.0, 100.0, 2)
    assert cov.gaps() == [] and cov.overlap_m() == 0.0
    assert cov.coverage_pct() == pytest.approx(100.0)

    cov2 = CoverageLog(100.0)
    cov2.add(0.0, 40.0, 1)
    cov2.add(50.0, 100.0, 2)
    assert cov2.gaps() == [(40.0, 50.0)]
    assert cov2.coverage_pct() == pytest.approx(90.0)

    cov3 = CoverageLog(100.0)
    cov3.add(0.0, 60.0, 1)
    cov3.add(50.0, 100.0, 2)
    assert cov3.gaps() == [] and cov3.overlap_m() == pytest.approx(10.0)


def test_path_geometry_projection():
    pts = [offset_m(HOME_LAT, HOME_LON, x, 0.0) for x in (0.0, 100.0, 200.0)]
    items = [MissionItem.waypoint(i, lat, lon, 3.0) for i, (lat, lon) in enumerate(pts)]
    geom = PathGeometry(items)
    assert geom.total_length_m == pytest.approx(200.0, rel=1e-3)
    mid = offset_m(HOME_LAT, HOME_LON, 150.0, 0.0)
    assert geom.arclength(*mid, 2) == pytest.approx(150.0, rel=1e-3)
    # a point off to the side projects onto the leg
    off = offset_m(HOME_LAT, HOME_LON, 150.0, 7.0)
    assert geom.arclength(*off, 2) == pytest.approx(150.0, rel=1e-2)
    lat, lon = geom.position_at(50.0)
    assert haversine_m(lat, lon, *offset_m(HOME_LAT, HOME_LON, 50.0, 0.0)) < 0.5
