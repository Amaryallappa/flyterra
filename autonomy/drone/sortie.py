"""Flight logic for one spray job: transit, spray, refill-and-resume, flush.

This is the state machine of SPEC section 3, from the drone's side:

    base -> field transit
      -> spray the coverage path from a resume index
      -> tank dry: record the exact breakpoint, sprayer off
      -> field -> base return, land
      -> wait for the station to say "refill done"
      -> fly out, rejoin the breakpoint, resume
      -> ... repeat until the field is covered ...
      -> return, land
      -> wait for "cleaning water loaded"
      -> run the nozzle pump to flush, report "cleaning complete"

It is deliberately free of any database or network code: the station handshake
arrives through plain callables in :class:`SortieHooks`, so the whole thing is
driveable from tests, from the demo in ``__main__`` below, and from
``drone/agent.py`` (which is the module that owns the Supabase polling).

Coverage book-keeping is done in **arclength along the planned spray path**, which
is what makes "no sprayed gap and no double-sprayed overlap at the joins"
checkable: every sortie contributes one interval of the path, and the intervals
must tile ``[0, path_length]``.
"""

from __future__ import annotations

import math
import threading
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Callable, Sequence

from drone.backend import (
    MAV_CMD_DO_SPRAYER,
    MAV_CMD_NAV_WAYPOINT,
    DroneState,
    FlightBackend,
    MissionItem,
    haversine_m,
    meters_per_degree,
)
from drone.tank import SprayTank, area_acres

__all__ = [
    "Phase",
    "demo_plan",
    "SprayPlan",
    "SortieHooks",
    "RefillRequest",
    "SortieRecord",
    "JobResult",
    "PathGeometry",
    "CoverageLog",
    "SprayMonitor",
    "SortieRunner",
]


class Phase(str, Enum):
    """Phases reported through :attr:`SortieHooks.on_phase`."""

    IDLE = "idle"
    PREFLIGHT = "preflight"
    ARMING = "arming"
    TAKEOFF = "takeoff"
    TRANSIT_OUT = "transit_out"
    REJOIN = "rejoin_breakpoint"
    SPRAYING = "spraying"
    TANK_EMPTY = "tank_empty"
    FIELD_DONE = "field_done"
    TRANSIT_BACK = "transit_back"
    LANDING = "landing"
    LANDED = "landed"
    AWAITING_REFILL = "awaiting_refill"
    REFILLED = "refilled"
    AWAITING_CLEANING_WATER = "awaiting_cleaning_water"
    FLUSHING = "flushing"
    CLEANING_COMPLETE = "cleaning_complete"
    JOB_COMPLETE = "job_complete"
    ABORTED = "aborted"


# --------------------------------------------------------------------------
# Plan / hooks / results
# --------------------------------------------------------------------------
@dataclass
class SprayPlan:
    """One booking's worth of flight plan, as the operator set it up.

    ``base_to_field`` / ``field_to_base`` / ``spray_path`` are the three
    ``.waypoints`` missions of SPEC section 5.  The operator-set numbers
    (altitude, speed, swath, dose) come from ``job_configurations`` in the DB.
    """

    job_id: str
    home_lat: float
    home_lon: float
    spray_path: list[MissionItem]
    base_to_field: list[MissionItem] = field(default_factory=list)
    field_to_base: list[MissionItem] = field(default_factory=list)

    # operator settings
    spray_alt_m: float = 3.0
    spray_speed_mps: float = 5.0
    transit_alt_m: float = 25.0
    transit_speed_mps: float = 10.0
    swath_m: float = 4.0
    ml_per_acre: float = 10_000.0          # 10 L/acre water rate
    takeoff_alt_m: float = 10.0

    # cleaning cycle
    cleaning_flush_s: float = 25.0
    nozzle_servo_channel: int = 9
    nozzle_servo_pwm_on: int = 1900
    nozzle_servo_pwm_off: int = 1100

    # safety
    max_sorties: int = 12
    min_battery_pct: float = 20.0

    def area_acres(self) -> float:
        """Area the coverage path sprays at this swath (headland turns excluded)."""
        return area_acres(PathGeometry(self.spray_path).sprayable_length_m(), self.swath_m)

    def required_ml(self) -> float:
        return self.area_acres() * self.ml_per_acre


@dataclass
class RefillRequest:
    """What the drone asks the base station for between sorties."""

    job_id: str
    sortie: int
    resume_seq: int
    resume_lat: float
    resume_lon: float
    remaining_path_m: float
    remaining_acres: float
    requested_ml: float

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "sortie": self.sortie,
            "resume_seq": self.resume_seq,
            "resume_lat": round(self.resume_lat, 7),
            "resume_lon": round(self.resume_lon, 7),
            "remaining_path_m": round(self.remaining_path_m, 1),
            "remaining_acres": round(self.remaining_acres, 3),
            "requested_ml": round(self.requested_ml, 0),
        }


@dataclass
class SortieHooks:
    """The station handshake and phase reporting, as plain callables.

    Nothing here knows about Supabase; ``drone/agent.py`` supplies
    implementations that read and write the ``operations`` / ``drone_commands``
    tables, and tests supply two-line lambdas.

    * ``on_phase(phase, info)`` -- every phase change.
    * ``request_refill(req)`` -- tell the station what is needed (DB write).
    * ``wait_refill_done(timeout_s)`` -- block until the station says it has
      filled and dose-verified the tank.  Return True on success.
    * ``wait_cleaning_water(timeout_s)`` -- block until flush water is in.
    * ``report_cleaning_complete()`` -- tell the station the flush is done.
    * ``on_status(text)`` -- free-text progress line.
    """

    on_phase: Callable[[Phase, dict], None] | None = None
    request_refill: Callable[[RefillRequest], None] | None = None
    wait_refill_done: Callable[[float], bool] | None = None
    wait_cleaning_water: Callable[[float], bool] | None = None
    report_cleaning_complete: Callable[[], None] | None = None
    swap_battery: Callable[[], bool] | None = None
    on_status: Callable[[str], None] | None = None


@dataclass
class SortieRecord:
    """What one out-and-back sortie achieved."""

    index: int
    start_seq: int
    start_s_m: float
    end_seq: int = 0
    end_s_m: float = 0.0
    end_lat: float = 0.0
    end_lon: float = 0.0
    tank_start_ml: float = 0.0
    tank_end_ml: float = 0.0
    sprayed_ml: float = 0.0
    sprayed_m: float = 0.0
    reason: str = ""                 # 'field_complete' | 'tank_empty' | 'aborted'
    t_start_s: float = 0.0
    t_end_s: float = 0.0

    def to_dict(self) -> dict:
        return {
            "index": self.index,
            "start_seq": self.start_seq,
            "end_seq": self.end_seq,
            "start_s_m": round(self.start_s_m, 2),
            "end_s_m": round(self.end_s_m, 2),
            "sprayed_m": round(self.sprayed_m, 2),
            "sprayed_ml": round(self.sprayed_ml, 1),
            "tank_start_ml": round(self.tank_start_ml, 1),
            "tank_end_ml": round(self.tank_end_ml, 1),
            "reason": self.reason,
            "flight_time_s": round(self.t_end_s - self.t_start_s, 1),
        }


@dataclass
class JobResult:
    job_id: str
    completed: bool = False
    cleaning_complete: bool = False
    aborted_reason: str = ""
    sorties: list[SortieRecord] = field(default_factory=list)
    coverage: "CoverageLog | None" = None
    phases: list[tuple[float, Phase, dict]] = field(default_factory=list)
    total_sprayed_ml: float = 0.0

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "completed": self.completed,
            "cleaning_complete": self.cleaning_complete,
            "aborted_reason": self.aborted_reason,
            "sorties": [s.to_dict() for s in self.sorties],
            "total_sprayed_ml": round(self.total_sprayed_ml, 1),
            "coverage": self.coverage.summary() if self.coverage else None,
            "phase_sequence": [p.value for _, p, _ in self.phases],
        }


# --------------------------------------------------------------------------
# Path geometry and coverage
# --------------------------------------------------------------------------
class PathGeometry:
    """Arclength model of a spray path built from its NAV_WAYPOINT items."""

    def __init__(self, items: Sequence[MissionItem]) -> None:
        self.items = list(items)
        self.nav: list[MissionItem] = [
            it
            for it in self.items
            if it.command == MAV_CMD_NAV_WAYPOINT and not (it.lat == 0.0 and it.lon == 0.0)
        ]
        self.cum: list[float] = [0.0]
        for a, b in zip(self.nav, self.nav[1:]):
            self.cum.append(self.cum[-1] + haversine_m(a.lat, a.lon, b.lat, b.lon))
        self._seq_to_ord = {it.seq: k for k, it in enumerate(self.nav)}
        # for any mission seq, the ordinal of the next nav waypoint at or after it
        self._next_ord: dict[int, int] = {}
        nxt = max(len(self.nav) - 1, 0)
        for it in reversed(self.items):
            if it.seq in self._seq_to_ord:
                nxt = self._seq_to_ord[it.seq]
            self._next_ord[it.seq] = nxt

    # -- basics ----------------------------------------------------------
    @property
    def total_length_m(self) -> float:
        return self.cum[-1] if self.cum else 0.0

    def __len__(self) -> int:
        return len(self.nav)

    def ordinal_for_seq(self, seq: int) -> int:
        """Nav-waypoint ordinal for a mission seq (next nav item if seq is a DO item)."""
        if seq in self._seq_to_ord:
            return self._seq_to_ord[seq]
        return self._next_ord.get(seq, max(len(self.nav) - 1, 0))

    def seq_for_ordinal(self, ordinal: int) -> int:
        ordinal = max(0, min(ordinal, len(self.nav) - 1))
        return self.nav[ordinal].seq

    # -- projection ------------------------------------------------------
    def arclength(self, lat: float, lon: float, target_seq: int) -> float:
        """Distance along the path of a position, given the waypoint being flown to.

        Using the active target removes the ambiguity a nearest-point search has
        on a boustrophedon coverage path, where adjacent rows are one swath
        apart.
        """
        if not self.nav:
            return 0.0
        k = self.ordinal_for_seq(target_seq)
        if k <= 0:
            return 0.0
        a, b = self.nav[k - 1], self.nav[k]
        leg = self.cum[k] - self.cum[k - 1]
        if leg <= 1e-9:
            return self.cum[k]
        m_lat, m_lon = meters_per_degree(a.lat)
        ax, ay = 0.0, 0.0
        bx = (b.lon - a.lon) * m_lon
        by = (b.lat - a.lat) * m_lat
        px = (lon - a.lon) * m_lon
        py = (lat - a.lat) * m_lat
        t = (px * bx + py * by) / (bx * bx + by * by)
        t = max(0.0, min(1.0, t))
        return self.cum[k - 1] + t * leg

    def position_at(self, s: float) -> tuple[float, float]:
        """Lat/lon at arclength ``s`` along the path."""
        if not self.nav:
            return (0.0, 0.0)
        s = max(0.0, min(s, self.total_length_m))
        for k in range(1, len(self.nav)):
            if s <= self.cum[k] or k == len(self.nav) - 1:
                a, b = self.nav[k - 1], self.nav[k]
                leg = self.cum[k] - self.cum[k - 1]
                t = 0.0 if leg <= 1e-9 else (s - self.cum[k - 1]) / leg
                t = max(0.0, min(1.0, t))
                return (a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t)
        return (self.nav[0].lat, self.nav[0].lon)

    def seq_at(self, s: float) -> int:
        """Seq of the first nav waypoint at or beyond arclength ``s``."""
        for k in range(len(self.nav)):
            if self.cum[k] >= s - 1e-6:
                return self.nav[k].seq
        return self.nav[-1].seq if self.nav else 0

    # -- which stretches of the path are meant to be sprayed -------------
    def spray_intervals(self) -> list[tuple[float, float]]:
        """Arclength ranges the mission commands the sprayer on for.

        A coverage path generated per-pass (``common.waypoints`` does this)
        turns the boom off for the headland turn between rows, so the planned
        spray length is shorter than the path length.  Coverage, gaps and
        refill sizing are all measured against these intervals, not against the
        whole path -- otherwise every turn would be reported as an unsprayed gap.

        A path with no DO_SPRAYER items at all is treated as sprayed throughout.
        """
        if not self.nav:
            return []
        has_sprayer_items = any(it.command == MAV_CMD_DO_SPRAYER for it in self.items)
        if not has_sprayer_items:
            return [(0.0, self.total_length_m)]

        intervals: list[tuple[float, float]] = []
        on = False
        start = 0.0
        ordinal = -1                      # last nav waypoint passed
        for it in self.items:
            if it.command == MAV_CMD_NAV_WAYPOINT and not (it.lat == 0.0 and it.lon == 0.0):
                ordinal = self._seq_to_ord.get(it.seq, ordinal)
                continue
            if it.command != MAV_CMD_DO_SPRAYER:
                continue
            s = self.cum[ordinal] if 0 <= ordinal < len(self.cum) else 0.0
            now_on = it.p1 >= 0.5
            if now_on and not on:
                start = s
            elif on and not now_on and s > start:
                intervals.append((start, s))
            on = now_on
        if on and self.total_length_m > start:
            intervals.append((start, self.total_length_m))
        return intervals

    def sprayable_length_m(self) -> float:
        return sum(b - a for a, b in self.spray_intervals())

    def sprayable_remaining_m(self, from_s: float) -> float:
        """Planned spray length still ahead of arclength ``from_s``."""
        return sum(max(0.0, b - max(a, from_s)) for a, b in self.spray_intervals())


class CoverageLog:
    """Which parts of the spray path actually got sprayed, by arclength.

    ``target_intervals`` are the stretches the mission *meant* to spray (see
    :meth:`PathGeometry.spray_intervals`); gaps and coverage percentage are
    measured against them.  With none given the whole path is the target.
    """

    def __init__(self, total_length_m: float,
                 target_intervals: Sequence[tuple[float, float]] | None = None) -> None:
        self.total_length_m = float(total_length_m)
        self.target: list[tuple[float, float]] = (
            [(float(a), float(b)) for a, b in target_intervals]
            if target_intervals
            else [(0.0, self.total_length_m)]
        )
        self.intervals: list[list[float]] = []   # [s0, s1, sortie]
        self._lock = threading.Lock()

    @property
    def target_length_m(self) -> float:
        return sum(b - a for a, b in self.target)

    def add(self, s0: float, s1: float, sortie: int) -> None:
        if s1 < s0:
            s0, s1 = s1, s0
        with self._lock:
            if self.intervals:
                last = self.intervals[-1]
                if int(last[2]) == int(sortie) and s0 <= last[1] + 1e-6:
                    last[1] = max(last[1], s1)
                    return
            self.intervals.append([s0, s1, float(sortie)])

    def segments(self) -> list[tuple[float, float, int]]:
        with self._lock:
            return [(a, b, int(c)) for a, b, c in self.intervals]

    def per_sortie(self) -> dict[int, tuple[float, float]]:
        out: dict[int, tuple[float, float]] = {}
        for a, b, s in self.segments():
            if s in out:
                out[s] = (min(out[s][0], a), max(out[s][1], b))
            else:
                out[s] = (a, b)
        return out

    def merged(self, tol_m: float = 0.5) -> list[tuple[float, float]]:
        segs = sorted((a, b) for a, b, _ in self.segments())
        merged: list[list[float]] = []
        for a, b in segs:
            if merged and a <= merged[-1][1] + tol_m:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        return [(a, b) for a, b in merged]

    def covered_m(self) -> float:
        return sum(b - a for a, b in self.merged())

    def sprayed_m(self) -> float:
        """Total path length sprayed, counting double-sprayed stretches twice."""
        return sum(b - a for a, b, _ in self.segments())

    def overlap_m(self) -> float:
        """Path length sprayed more than once."""
        segs = sorted((a, b) for a, b, _ in self.segments())
        overlap = 0.0
        reach = -math.inf
        for a, b in segs:
            if a < reach:
                overlap += min(b, reach) - a
            reach = max(reach, b)
        return max(0.0, overlap)

    def gaps(self, tol_m: float = 0.5) -> list[tuple[float, float]]:
        """Stretches that should have been sprayed but were not."""
        merged = self.merged(tol_m)
        gaps: list[tuple[float, float]] = []
        for lo, hi in self.target:
            cursor = lo
            for a, b in merged:
                if b <= cursor or a >= hi:
                    continue
                if a - cursor > tol_m:
                    gaps.append((cursor, a))
                cursor = max(cursor, min(b, hi))
            if hi - cursor > tol_m:
                gaps.append((cursor, hi))
        return gaps

    def covered_target_m(self) -> float:
        """Sprayed length that lies inside the planned spray intervals."""
        merged = self.merged()
        total = 0.0
        for lo, hi in self.target:
            for a, b in merged:
                total += max(0.0, min(b, hi) - max(a, lo))
        return total

    def coverage_pct(self) -> float:
        target = self.target_length_m
        if target <= 0:
            return 100.0
        return 100.0 * min(self.covered_target_m(), target) / target

    def summary(self) -> dict:
        return {
            "path_length_m": round(self.total_length_m, 1),
            "planned_spray_m": round(self.target_length_m, 1),
            "covered_m": round(self.covered_m(), 1),
            "coverage_pct": round(self.coverage_pct(), 2),
            "overlap_m": round(self.overlap_m(), 2),
            "gaps": [(round(a, 1), round(b, 1)) for a, b in self.gaps()],
            "segments": [
                {"sortie": s, "from_m": round(a, 1), "to_m": round(b, 1)}
                for a, b, s in self.segments()
            ],
        }


# --------------------------------------------------------------------------
# Spray monitor -- runs inside the backend's state-observer thread
# --------------------------------------------------------------------------
class SprayMonitor:
    """Drains the tank, records coverage and cuts the sprayer when dry.

    Registered as a :meth:`FlightBackend.add_state_observer` callback so it sees
    every state update at the backend's own rate.  Polling from the main thread
    instead would overshoot the breakpoint by whole waypoints when the simulator
    runs at a high time multiplier -- and, on the real aircraft, would keep
    spraying air for a second after the tank emptied.
    """

    def __init__(
        self,
        backend: FlightBackend,
        tank: SprayTank,
        geom: PathGeometry,
        plan: SprayPlan,
        coverage: CoverageLog,
    ) -> None:
        self.backend = backend
        self.tank = tank
        self.geom = geom
        self.plan = plan
        self.coverage = coverage

        self.sortie_index = 0
        self.active = False               # only record while the spray run is live
        self.empty_event = threading.Event()
        self.breakpoint_seq: int = 0
        self.breakpoint_lat: float = 0.0
        self.breakpoint_lon: float = 0.0
        self.breakpoint_s: float = 0.0
        self.sprayed_ml = 0.0
        self.sprayed_m = 0.0
        self.last_s: float = 0.0
        self._last_t: float | None = None
        self._resync = True        # don't bridge a boom-off stretch into coverage
        self._lock = threading.Lock()

    # -- control -------------------------------------------------------
    def begin(self, sortie_index: int, start_s: float) -> None:
        with self._lock:
            self.sortie_index = sortie_index
            self.last_s = start_s
            self.sprayed_ml = 0.0
            self.sprayed_m = 0.0
            self._last_t = None
            self._resync = True
            self.empty_event.clear()
            self.breakpoint_seq = 0
            self.active = True

    def end(self) -> None:
        with self._lock:
            self.active = False

    # -- observer ------------------------------------------------------
    def __call__(self, state: DroneState) -> None:
        if not self.active:
            self._last_t = state.time_s
            return
        with self._lock:
            prev_t = self._last_t
            self._last_t = state.time_s
            if prev_t is None:
                return
            dt = state.time_s - prev_t
            if dt <= 0.0:
                return
            if not (state.sprayer_on and state.armed):
                # boom off: the next sprayed stretch starts fresh, so a headland
                # turn is never credited as sprayed ground
                self._resync = True
                return

            # distance over ground from the velocity estimate: differencing the
            # reported position would fold GPS noise into the dose.
            d = max(0.0, state.groundspeed_mps) * dt
            if d <= 0.0:
                return
            used = self.tank.spray_distance(d, self.plan.swath_m, self.plan.ml_per_acre)
            self.sprayed_ml += used
            self.sprayed_m += d

            s = self.geom.arclength(state.lat, state.lon, state.mission_seq)
            s = max(s, self.last_s)                    # monotonic along the path
            if self._resync:
                self._resync = False
                self.last_s = s
            elif s > self.last_s:
                self.coverage.add(self.last_s, s, self.sortie_index)
                self.last_s = s

            if self.tank.is_empty() and not self.empty_event.is_set():
                self.breakpoint_seq = state.mission_seq
                self.breakpoint_lat = state.lat
                self.breakpoint_lon = state.lon
                self.breakpoint_s = self.last_s
                fire = True
            else:
                fire = False
        if fire:
            # outside the lock: this command goes to the flight controller
            self.backend.set_sprayer(False)
            self.empty_event.set()


# --------------------------------------------------------------------------
# The sortie runner
# --------------------------------------------------------------------------
class SortieRunner:
    """Flies one spray job to completion, refilling as often as needed."""

    def __init__(
        self,
        backend: FlightBackend,
        tank: SprayTank,
        plan: SprayPlan,
        hooks: SortieHooks | None = None,
    ) -> None:
        self.backend = backend
        self.tank = tank
        self.plan = plan
        self.hooks = hooks or SortieHooks()
        self.geom = PathGeometry(plan.spray_path)
        self.coverage = CoverageLog(
            self.geom.total_length_m, target_intervals=self.geom.spray_intervals()
        )
        self.monitor = SprayMonitor(backend, tank, self.geom, plan, self.coverage)
        self.result = JobResult(job_id=plan.job_id, coverage=self.coverage)
        self._abort = threading.Event()
        self.current_phase = Phase.IDLE

    # -- helpers ---------------------------------------------------------
    def abort(self, reason: str = "operator abort") -> None:
        self.result.aborted_reason = reason
        self._abort.set()

    def _phase(self, phase: Phase, **info) -> None:
        self.current_phase = phase
        t = self.backend.get_state().time_s
        self.result.phases.append((t, phase, info))
        if self.hooks.on_phase:
            self.hooks.on_phase(phase, {"t": t, "job_id": self.plan.job_id, **info})

    def _status(self, text: str) -> None:
        if self.hooks.on_status:
            self.hooks.on_status(text)

    def _check_abort(self) -> None:
        if self._abort.is_set():
            raise _Aborted(self.result.aborted_reason or "aborted")

    def _remaining_m(self, from_s: float) -> float:
        """Planned spray length still ahead -- headland turns do not need chemical."""
        return self.geom.sprayable_remaining_m(from_s)

    def _refill_request(self, sortie: int, resume_seq: int, resume_lat: float,
                        resume_lon: float, from_s: float) -> RefillRequest:
        remaining_m = self._remaining_m(from_s)
        remaining_acres = area_acres(remaining_m, self.plan.swath_m)
        needed = remaining_acres * self.plan.ml_per_acre + self.tank.config.empty_ml
        return RefillRequest(
            job_id=self.plan.job_id,
            sortie=sortie,
            resume_seq=resume_seq,
            resume_lat=resume_lat,
            resume_lon=resume_lon,
            remaining_path_m=remaining_m,
            remaining_acres=remaining_acres,
            requested_ml=min(needed, self.tank.capacity_ml),
        )

    # -- flight building blocks -------------------------------------------
    def _arm_and_takeoff(self) -> None:
        self._phase(Phase.ARMING)
        self.backend.set_mode("GUIDED")
        if not self.backend.arm(timeout=20.0):
            raise _Aborted("arm rejected (pre-arm check failed)")
        self._phase(Phase.TAKEOFF, alt_m=self.plan.takeoff_alt_m)
        if not self.backend.takeoff(self.plan.takeoff_alt_m, timeout=120.0):
            raise _Aborted("takeoff did not reach altitude")

    def _fly_mission(self, items: Sequence[MissionItem], timeout: float,
                     speed_mps: float | None = None) -> bool:
        """Upload, start and wait out an AUTO mission."""
        if not items:
            return True
        if speed_mps:
            self.backend.set_param("WPNAV_SPEED", speed_mps * 100.0)
        self.backend.set_mode("GUIDED")
        self.backend.upload_mission(items)
        self.backend.set_current_waypoint(items[0].seq)
        self.backend.start_mission()
        ok = self.backend.wait_until(
            lambda s: s.mission_finished or not s.armed, timeout=timeout
        )
        return ok

    def _goto_and_wait(self, lat: float, lon: float, alt_m: float,
                       radius_m: float = 2.0, timeout: float = 600.0,
                       speed_mps: float | None = None) -> bool:
        self.backend.goto(lat, lon, alt_m, groundspeed=speed_mps)
        return self.backend.wait_until(
            lambda s: haversine_m(s.lat, s.lon, lat, lon) <= radius_m
            and abs(s.alt_agl_m - alt_m) <= 1.5,
            timeout=timeout,
        )

    def _transit_out(self) -> None:
        self._phase(Phase.TRANSIT_OUT, waypoints=len(self.plan.base_to_field))
        if self.plan.base_to_field:
            if not self._fly_mission(
                self.plan.base_to_field, timeout=1800.0, speed_mps=self.plan.transit_speed_mps
            ):
                raise _Aborted("base->field transit timed out")
        self._check_abort()

    def _transit_back(self) -> None:
        """Climb to transit altitude, rejoin the return path and fly it home."""
        self._phase(Phase.TRANSIT_BACK, waypoints=len(self.plan.field_to_base))
        self.backend.set_sprayer(False)
        st = self.backend.get_state()
        # leave the crop: climb straight up to transit altitude first
        self.backend.set_mode("GUIDED")
        self.backend.goto(st.lat, st.lon, self.plan.transit_alt_m,
                          groundspeed=self.plan.transit_speed_mps)
        self.backend.wait_for_altitude(self.plan.transit_alt_m, tolerance_m=1.5, timeout=180.0)
        self._check_abort()
        if self.plan.field_to_base:
            entry = next((i for i in self.plan.field_to_base if i.command == MAV_CMD_NAV_WAYPOINT
                          and not (i.lat == 0.0 and i.lon == 0.0)), None)
            if entry is not None:
                self._goto_and_wait(entry.lat, entry.lon, self.plan.transit_alt_m,
                                    radius_m=3.0, timeout=1800.0,
                                    speed_mps=self.plan.transit_speed_mps)
            self._check_abort()
            self._fly_mission(self.plan.field_to_base, timeout=1800.0,
                              speed_mps=self.plan.transit_speed_mps)
        else:
            self.backend.rtl()
            self.backend.wait_until(
                lambda s: haversine_m(s.lat, s.lon, self.plan.home_lat, self.plan.home_lon) < 5.0
                or not s.armed,
                timeout=1800.0,
            )
        self._check_abort()
        self._land_at_base()

    def _land_at_base(self) -> None:
        self._phase(Phase.LANDING)
        st = self.backend.get_state()
        if st.armed:
            d_home = haversine_m(st.lat, st.lon, self.plan.home_lat, self.plan.home_lon)
            if d_home > 5.0:
                # not over the pad: RTL puts us there before touching down
                self.backend.rtl()
                self.backend.wait_until(lambda s: not s.armed, timeout=900.0)
            else:
                self.backend.land(timeout=300.0)
        if self.backend.get_state().armed:
            self.backend.disarm(force=True)
        self._phase(Phase.LANDED, alt_agl_m=round(self.backend.get_state().alt_agl_m, 2))

    # -- one spray run -----------------------------------------------------
    def _spray_run(self, sortie_index: int, resume_seq: int, resume_s: float,
                   resume_lat: float | None, resume_lon: float | None) -> SortieRecord:
        """Spray from ``resume_seq`` until the field is done or the tank is dry."""
        plan = self.plan
        rec = SortieRecord(
            index=sortie_index,
            start_seq=resume_seq,
            start_s_m=resume_s,
            tank_start_ml=self.tank.volume_ml,
            t_start_s=self.backend.get_state().time_s,
        )

        # Leave AUTO before swapping the mission in, so the vehicle cannot start
        # flying the new items (and fire their DO_SPRAYER) before the monitor is
        # armed and the resume pointer is set.
        self.backend.set_mode("GUIDED")
        self.backend.upload_mission(plan.spray_path)
        self.backend.set_param("WPNAV_SPEED", plan.spray_speed_mps * 100.0)

        # Rejoin the exact point where the last sortie stopped spraying, with the
        # sprayer off, so the join is a butt joint and not a gap or an overlap.
        if resume_lat is not None and resume_lon is not None:
            self._phase(Phase.REJOIN, seq=resume_seq, lat=resume_lat, lon=resume_lon,
                        s_m=round(resume_s, 1))
            self.backend.set_sprayer(False)
            self._goto_and_wait(resume_lat, resume_lon, plan.spray_alt_m,
                                radius_m=1.5, timeout=1800.0,
                                speed_mps=plan.transit_speed_mps)
            self._check_abort()

        self.backend.set_current_waypoint(resume_seq)
        self.monitor.begin(sortie_index, resume_s)
        self._phase(Phase.SPRAYING, sortie=sortie_index, resume_seq=resume_seq,
                    tank_ml=round(self.tank.volume_ml, 1),
                    from_m=round(resume_s, 1),
                    remaining_m=round(self._remaining_m(resume_s), 1))
        if resume_lat is not None:
            self.backend.set_sprayer(True)
        self.backend.start_mission()

        # Wait for whichever comes first: mission complete or tank dry.
        empty = self._wait_mission_or_empty(timeout=3600.0)
        self.monitor.end()
        self.backend.set_sprayer(False)

        st = self.backend.get_state()
        rec.t_end_s = st.time_s
        rec.tank_end_ml = self.tank.volume_ml
        rec.sprayed_ml = self.monitor.sprayed_ml
        rec.sprayed_m = self.monitor.sprayed_m
        rec.end_s_m = self.monitor.last_s
        if empty:
            rec.reason = "tank_empty"
            rec.end_seq = self.monitor.breakpoint_seq or st.mission_seq
            rec.end_lat = self.monitor.breakpoint_lat
            rec.end_lon = self.monitor.breakpoint_lon
            rec.end_s_m = self.monitor.breakpoint_s
            self._phase(Phase.TANK_EMPTY, sortie=sortie_index, seq=rec.end_seq,
                        at_m=round(rec.end_s_m, 1),
                        remaining_m=round(self._remaining_m(rec.end_s_m), 1))
        else:
            rec.reason = "field_complete"
            rec.end_seq = st.mission_seq
            rec.end_lat, rec.end_lon = st.lat, st.lon
            shortfall = self.geom.total_length_m - self.monitor.last_s
            if 0.0 < shortfall <= FINISH_TOLERANCE_M:
                # the last waypoint was captured within its acceptance radius
                self.coverage.add(self.monitor.last_s, self.geom.total_length_m, sortie_index)
                rec.end_s_m = self.geom.total_length_m
            elif shortfall > FINISH_TOLERANCE_M:
                self._status(
                    f"mission ended {shortfall:.1f} m short of the planned path end"
                )
            self._phase(Phase.FIELD_DONE, sortie=sortie_index,
                        coverage_pct=round(self.coverage.coverage_pct(), 2))
        return rec

    def _wait_mission_or_empty(self, timeout: float) -> bool:
        """True if the tank ran dry, False if the mission finished first."""
        floor = getattr(self.backend, "min_wait_wall_s", 1.0)
        deadline = time.monotonic() + max(floor, timeout / self.backend.time_scale)
        while time.monotonic() < deadline:
            if self.monitor.empty_event.wait(0.002):
                return True
            st = self.backend.get_state()
            if st.mission_finished or not st.armed:
                return False
            if self._abort.is_set():
                raise _Aborted(self.result.aborted_reason or "aborted")
        raise _Aborted("spray run timed out")

    # -- cleaning ----------------------------------------------------------
    def _cleaning_cycle(self) -> bool:
        """SPEC section 3 tail: station pours flush water, drone runs the pump."""
        plan = self.plan
        self._phase(Phase.AWAITING_CLEANING_WATER)
        if self.hooks.wait_cleaning_water:
            if not self.hooks.wait_cleaning_water(600.0):
                self._status("cleaning water never arrived")
                return False
        else:
            # no station attached (bench demo): pretend the water went in
            self.tank.fill_to(max(self.tank.volume_ml, 5_000.0))
        if self.tank.volume_ml <= self.tank.config.empty_ml:
            self._status("station reported cleaning water but the tank reads empty")
            return False

        self._phase(Phase.FLUSHING, seconds=plan.cleaning_flush_s,
                    tank_ml=round(self.tank.volume_ml, 1))
        self.backend.set_servo(plan.nozzle_servo_channel, plan.nozzle_servo_pwm_on)
        self.backend.set_sprayer(True)
        t0 = self.backend.get_state().time_s
        self.backend.wait_until(
            lambda s: s.time_s - t0 >= plan.cleaning_flush_s, timeout=plan.cleaning_flush_s * 3 + 30
        )
        flushed = self.tank.flush(plan.cleaning_flush_s)
        self.backend.set_sprayer(False)
        self.backend.set_servo(plan.nozzle_servo_channel, plan.nozzle_servo_pwm_off)
        self._phase(Phase.CLEANING_COMPLETE, flushed_ml=round(flushed, 1),
                    tank_ml=round(self.tank.volume_ml, 1))
        if self.hooks.report_cleaning_complete:
            self.hooks.report_cleaning_complete()
        return True

    # -- the whole job ------------------------------------------------------
    def run(self) -> JobResult:
        plan = self.plan
        self.backend.add_state_observer(self.monitor)
        try:
            self._phase(Phase.PREFLIGHT,
                        path_m=round(self.geom.total_length_m, 1),
                        acres=round(plan.area_acres(), 3),
                        required_ml=round(plan.required_ml(), 0),
                        tank_ml=round(self.tank.volume_ml, 1))
            st = self.backend.get_state()
            if not st.connected:
                raise _Aborted("flight controller not connected")
            if st.gps_fix_type < 3:
                raise _Aborted("no 3D GPS fix")
            if not self.geom.nav:
                raise _Aborted("spray path has no waypoints")

            resume_seq = plan.spray_path[0].seq
            resume_s = 0.0
            resume_lat: float | None = None
            resume_lon: float | None = None

            for sortie_index in range(1, plan.max_sorties + 1):
                self._check_abort()
                # the station fills before it raises station_ready; if the tank
                # is dry here, ask for a fill before leaving the pad
                if self.tank.is_empty():
                    if not self._await_refill(sortie_index, resume_seq, resume_s,
                                              resume_lat, resume_lon):
                        raise _Aborted("station did not refill the tank")

                batt = self.backend.get_state().battery_remaining_pct
                if batt < plan.min_battery_pct:
                    raise _Aborted(
                        f"battery {batt:.0f}% below the {plan.min_battery_pct:.0f}% launch minimum"
                    )
                self._arm_and_takeoff()
                self._transit_out()
                rec = self._spray_run(sortie_index, resume_seq, resume_s, resume_lat, resume_lon)
                self.result.sorties.append(rec)
                self.result.total_sprayed_ml += rec.sprayed_ml
                self._transit_back()

                if rec.reason == "field_complete":
                    self.result.completed = True
                    break

                resume_seq = rec.end_seq
                resume_s = rec.end_s_m
                resume_lat, resume_lon = rec.end_lat, rec.end_lon
                if self._remaining_m(resume_s) <= max(1.0, plan.swath_m * 0.25):
                    self.result.completed = True
                    break
                if not self._await_refill(sortie_index + 1, resume_seq, resume_s,
                                          resume_lat, resume_lon):
                    raise _Aborted("station did not refill the tank")
            else:
                raise _Aborted(f"field not finished within {plan.max_sorties} sorties")

            self.result.cleaning_complete = self._cleaning_cycle()
            self._phase(Phase.JOB_COMPLETE,
                        sorties=len(self.result.sorties),
                        coverage_pct=round(self.coverage.coverage_pct(), 2),
                        sprayed_ml=round(self.result.total_sprayed_ml, 1))
        except _Aborted as exc:
            self.result.completed = False
            self.result.aborted_reason = str(exc)
            self._phase(Phase.ABORTED, reason=str(exc))
            try:
                self.backend.set_sprayer(False)
            except Exception:                                 # pragma: no cover
                pass
        finally:
            self.monitor.end()
            self.backend.remove_state_observer(self.monitor)
        return self.result

    def _await_refill(self, sortie: int, resume_seq: int, resume_s: float,
                      resume_lat: float | None, resume_lon: float | None) -> bool:
        req = self._refill_request(sortie, resume_seq,
                                   resume_lat if resume_lat is not None else plan_lat(self.plan),
                                   resume_lon if resume_lon is not None else plan_lon(self.plan),
                                   resume_s)
        self._phase(Phase.AWAITING_REFILL, **req.to_dict())
        if self.hooks.request_refill:
            self.hooks.request_refill(req)
        if self.hooks.wait_refill_done:
            if not self.hooks.wait_refill_done(900.0):
                return False
        else:
            # bench demo with no station attached
            self.tank.fill_to(req.requested_ml)
        if self.tank.is_empty():
            return False
        # The base station has three charging slots and swaps the pack between
        # sorties (SPEC section 2); without that the drone cannot make a second
        # trip on one battery.
        batt = self.backend.get_state().battery_remaining_pct
        if batt < self.plan.min_battery_pct + 20.0:
            swapped = False
            if self.hooks.swap_battery:
                swapped = bool(self.hooks.swap_battery())
            else:
                sim_swap = getattr(self.backend, "simulate_battery_swap", None)
                if callable(sim_swap):
                    sim_swap()
                    swapped = True
            if swapped:
                self._status(f"battery swapped at {batt:.0f}%")
        self._phase(Phase.REFILLED, tank_ml=round(self.tank.volume_ml, 1),
                    sortie=sortie,
                    battery_pct=round(self.backend.get_state().battery_remaining_pct, 1))
        return True


def plan_lat(plan: SprayPlan) -> float:
    return plan.spray_path[0].lat if plan.spray_path else plan.home_lat


def plan_lon(plan: SprayPlan) -> float:
    return plan.spray_path[0].lon if plan.spray_path else plan.home_lon


#: How much of the path may be credited at the end of a run without having been
#: measured: the vehicle stops spraying inside the waypoint acceptance radius,
#: so the projection falls a couple of metres short of the final waypoint.
#: Anything larger than this stays visible as a gap rather than being papered over.
FINISH_TOLERANCE_M = 5.0


class _Aborted(RuntimeError):
    """Internal control-flow exception for an aborted job."""


# --------------------------------------------------------------------------
# Standalone demo: a whole job on the simulator, no DB, no station.
# --------------------------------------------------------------------------
def demo_plan(home_lat: float, home_lon: float, rows: int = 10, row_len: float = 180.0,
               swath: float = 4.0) -> SprayPlan:
    """A boustrophedon coverage path, built locally so this module stands alone.

    ``common/`` owns real coverage-path generation from a field polygon.
    """
    from drone.backend import offset_m

    # field entry 400 m north-east of the base
    f_lat, f_lon = offset_m(home_lat, home_lon, 300.0, 250.0)
    items: list[MissionItem] = []
    seq = 0
    items.append(MissionItem.change_speed(seq, 5.0)); seq += 1
    items.append(MissionItem.sprayer(seq, True)); seq += 1
    for r in range(rows):
        y = r * swath
        x0, x1 = (0.0, row_len) if r % 2 == 0 else (row_len, 0.0)
        for x in (x0, x1):
            lat, lon = offset_m(f_lat, f_lon, x, y)
            items.append(MissionItem.waypoint(seq, lat, lon, 3.0)); seq += 1
    items.append(MissionItem.sprayer(seq, False)); seq += 1

    base_to_field = [
        MissionItem.takeoff(0, 25.0, home_lat, home_lon),
        MissionItem.waypoint(1, *offset_m(home_lat, home_lon, 150.0, 125.0), 25.0),
        MissionItem.waypoint(2, f_lat, f_lon, 25.0),
        MissionItem.waypoint(3, f_lat, f_lon, 3.0),
    ]
    field_to_base = [
        MissionItem.waypoint(0, f_lat, f_lon, 25.0),
        MissionItem.waypoint(1, *offset_m(home_lat, home_lon, 150.0, 125.0), 25.0),
        MissionItem.waypoint(2, home_lat, home_lon, 25.0),
    ]
    return SprayPlan(
        job_id="demo-job",
        home_lat=home_lat,
        home_lon=home_lon,
        spray_path=items,
        base_to_field=base_to_field,
        field_to_base=field_to_base,
        swath_m=swath,
    )


if __name__ == "__main__":  # pragma: no cover - manual end-to-end demo
    import json

    from drone.sim_backend import SimBackend, SimConfig
    from drone.tank import SprayTank, TankConfig

    cfg = SimConfig(time_multiplier=400.0, track_log_interval_s=1.0)
    sim = SimBackend(cfg)
    sim.connect()
    tank = SprayTank(TankConfig(), start_ml=30_000.0)
    plan = demo_plan(cfg.home_lat, cfg.home_lon)

    refill_flag = threading.Event()

    def request_refill(req: RefillRequest) -> None:
        print("  station <- refill request:", json.dumps(req.to_dict()))
        tank.fill_to(req.requested_ml)      # the station's job, stubbed here
        refill_flag.set()

    def wait_refill(timeout: float) -> bool:
        ok = refill_flag.wait(timeout)
        refill_flag.clear()
        return ok

    hooks = SortieHooks(
        on_phase=lambda p, i: print(f"[{i['t']:8.1f}s] {p.value:24s} {i}"),
        request_refill=request_refill,
        wait_refill_done=wait_refill,
        wait_cleaning_water=lambda t: bool(tank.fill_to(8_000.0) or True),
        report_cleaning_complete=lambda: print("  station <- cleaning_complete"),
    )
    t0 = time.monotonic()
    res = SortieRunner(sim, tank, plan, hooks).run()
    print(json.dumps(res.to_dict(), indent=2))
    print(f"wall clock {time.monotonic() - t0:.1f}s, sim clock {sim.get_state().time_s:.0f}s")
    sim.close()
