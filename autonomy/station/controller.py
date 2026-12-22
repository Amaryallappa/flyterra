"""Base-station state machine -- SPEC.md section 3.

    idle
      -> claim the next scheduled booking from the database
      -> prepare mix (water + chemicals, every dose verified two ways)
      -> signal the drone ready                       [station_ready = true]
      -> wait for the drone's return                  [returned_seq == load_seq]
      -> refill only what the remaining area needs, verified again
      -> wait ... (repeat until remaining area == 0)
      -> final return
      -> load flush water                             [cleaning_water_ready = true]
      -> wait for cleaning complete                   [cleaning_complete = true]
      -> close out the job
      -> look for the next booking

THE HANDOFF RULE (SPEC): the station and the drone never command each other. Each
one writes flags and waits for the other's flags. In production those flags are rows
in Supabase (`operations`, `drone_commands`); here the controller talks to a
`JobBoard`, which is just a bag of plain callables -- so it is fully testable with
no database, and swapping in the real DB client changes nothing above this line.

Race safety: handoffs are sequence-numbered, not boolean. The station publishes
`load_seq = N` with `station_ready`; the drone answers `returned_seq = N` when it
has finished *that* load. A stale "returned" flag from the previous load therefore
can never be mistaken for the answer to the current one -- which, with two agents
polling the same table at different intervals, is a real failure mode and not a
theoretical one.

The controller is driven by `tick()` and never blocks on the other agent, so a
test (or a real supervisor loop) stays in control and can interleave the two sides.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

try:
    from .chemicals import ChemicalRegistry
    from .dispenser import (
        Dispenser, FaultCode, MixRecipe, MixResult, RecipeItem, Verdict,
        WaterFillResult, remaining_area_recipe,
    )
    from .hardware import RoofPosition, StationHardware
except ImportError:  # pragma: no cover - standalone run
    from chemicals import ChemicalRegistry  # type: ignore
    from dispenser import (  # type: ignore
        Dispenser, FaultCode, MixRecipe, MixResult, RecipeItem, Verdict,
        WaterFillResult, remaining_area_recipe,
    )
    from hardware import RoofPosition, StationHardware  # type: ignore

__all__ = [
    "StationState", "JobBoard", "InMemoryJobBoard", "CallbackJobBoard",
    "StationController", "ControllerConfig", "JobProgress", "recipe_from_booking",
]


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class StationState(str, Enum):
    """States of the base station, in lifecycle order."""

    IDLE = "idle"
    CLAIMING_JOB = "claiming_job"
    PREPARING_MIX = "preparing_mix"
    SIGNALLING_READY = "signalling_ready"
    AWAITING_DRONE_RETURN = "awaiting_drone_return"
    REFILLING = "refilling"
    LOADING_FLUSH_WATER = "loading_flush_water"
    AWAITING_CLEANING = "awaiting_cleaning"
    CLOSING_JOB = "closing_job"
    FAULT = "fault"
    MAINTENANCE = "maintenance"


# --------------------------------------------------------------------------- #
# The database seam
# --------------------------------------------------------------------------- #
class JobBoard:
    """What the station needs from the database. Subclass or use CallbackJobBoard.

    Production implementation is a thin Supabase client: `claim_next_booking` is a
    `SELECT ... WHERE status='queued' AND scheduled_at <= now() ORDER BY scheduled_at
    FOR UPDATE SKIP LOCKED` so two stations can never grab the same booking.
    """

    def claim_next_booking(self, station_id: str) -> Optional[Dict[str, Any]]:
        raise NotImplementedError

    def publish(self, job_id: Optional[str], fields: Dict[str, Any]) -> None:
        """Write the station's flags for this job (station_ready, load_seq, ...)."""
        raise NotImplementedError

    def read_drone(self, job_id: Optional[str]) -> Dict[str, Any]:
        """Read the drone's flags (returned_seq, remaining_acres, cleaning_complete)."""
        raise NotImplementedError

    def log_dispense(self, row: Dict[str, Any]) -> None:
        raise NotImplementedError

    def log_health(self, row: Dict[str, Any]) -> None:
        raise NotImplementedError

    def close_job(self, job_id: str, status: str, summary: Dict[str, Any]) -> None:
        raise NotImplementedError


class CallbackJobBoard(JobBoard):
    """A JobBoard made of plain callables -- the seam the task asks for.

    Every argument is optional; anything omitted becomes a no-op (or returns an
    empty dict), so a caller can wire up only the parts it cares about.
    """

    def __init__(
        self,
        claim: Optional[Callable[[str], Optional[Dict[str, Any]]]] = None,
        publish: Optional[Callable[[Optional[str], Dict[str, Any]], None]] = None,
        read_drone: Optional[Callable[[Optional[str]], Dict[str, Any]]] = None,
        log_dispense: Optional[Callable[[Dict[str, Any]], None]] = None,
        log_health: Optional[Callable[[Dict[str, Any]], None]] = None,
        close_job: Optional[Callable[[str, str, Dict[str, Any]], None]] = None,
    ) -> None:
        self._claim = claim
        self._publish = publish
        self._read_drone = read_drone
        self._log_dispense = log_dispense
        self._log_health = log_health
        self._close_job = close_job

    def claim_next_booking(self, station_id: str) -> Optional[Dict[str, Any]]:
        return self._claim(station_id) if self._claim else None

    def publish(self, job_id: Optional[str], fields: Dict[str, Any]) -> None:
        if self._publish:
            self._publish(job_id, fields)

    def read_drone(self, job_id: Optional[str]) -> Dict[str, Any]:
        return self._read_drone(job_id) if self._read_drone else {}

    def log_dispense(self, row: Dict[str, Any]) -> None:
        if self._log_dispense:
            self._log_dispense(row)

    def log_health(self, row: Dict[str, Any]) -> None:
        if self._log_health:
            self._log_health(row)

    def close_job(self, job_id: str, status: str, summary: Dict[str, Any]) -> None:
        if self._close_job:
            self._close_job(job_id, status, summary)


class InMemoryJobBoard(JobBoard):
    """In-process stand-in for the Supabase tables: queue + shared flag rows.

    Mirrors the real schema closely enough that the drone agent can be developed
    against it: `station_flags` <-> what the station writes to `operations`,
    `drone_flags` <-> what the drone writes back.
    """

    def __init__(self, bookings: Optional[Sequence[Dict[str, Any]]] = None) -> None:
        self.queue: List[Dict[str, Any]] = [dict(b) for b in (bookings or ())]
        self.station_flags: Dict[str, Dict[str, Any]] = {}
        self.drone_flags: Dict[str, Dict[str, Any]] = {}
        self.dispense_logs: List[Dict[str, Any]] = []
        self.health_logs: List[Dict[str, Any]] = []
        self.closed: List[Dict[str, Any]] = []
        self.claims: List[str] = []

    # -- station side -------------------------------------------------------- #
    def claim_next_booking(self, station_id: str) -> Optional[Dict[str, Any]]:
        if not self.queue:
            return None
        booking = self.queue.pop(0)
        booking["claimed_by"] = station_id
        booking["claimed_at"] = _utc_now_iso()
        self.claims.append(str(booking.get("id")))
        return booking

    def publish(self, job_id: Optional[str], fields: Dict[str, Any]) -> None:
        key = str(job_id)
        self.station_flags.setdefault(key, {}).update(fields)
        self.station_flags[key]["updated_at"] = _utc_now_iso()

    def read_drone(self, job_id: Optional[str]) -> Dict[str, Any]:
        return dict(self.drone_flags.get(str(job_id), {}))

    def log_dispense(self, row: Dict[str, Any]) -> None:
        self.dispense_logs.append(row)

    def log_health(self, row: Dict[str, Any]) -> None:
        self.health_logs.append(row)

    def close_job(self, job_id: str, status: str, summary: Dict[str, Any]) -> None:
        self.closed.append({"job_id": job_id, "status": status, "summary": summary,
                            "closed_at": _utc_now_iso()})

    # -- drone side (the other agent writes through these) -------------------- #
    def drone_publish(self, job_id: Optional[str], fields: Dict[str, Any]) -> None:
        key = str(job_id)
        self.drone_flags.setdefault(key, {}).update(fields)
        self.drone_flags[key]["updated_at"] = _utc_now_iso()

    def read_station(self, job_id: Optional[str]) -> Dict[str, Any]:
        return dict(self.station_flags.get(str(job_id), {}))

    def add_booking(self, booking: Dict[str, Any]) -> None:
        self.queue.append(dict(booking))


# --------------------------------------------------------------------------- #
# Booking -> recipe
# --------------------------------------------------------------------------- #
def recipe_from_booking(booking: Dict[str, Any],
                        default_spray_rate_l_per_acre: float = 10.0) -> MixRecipe:
    """Translate a `bookings` + `booking_chemicals` row set into a MixRecipe."""
    items: List[RecipeItem] = []
    for entry in booking.get("chemicals", []) or []:
        if isinstance(entry, str):
            items.append(RecipeItem(entry))
        else:
            items.append(RecipeItem(
                name=entry["name"],
                ml_per_acre=entry.get("ml_per_acre") or entry.get("dose_ml_per_acre"),
            ))
    return MixRecipe(
        area_acres=float(booking.get("area_acres", 0.0)),
        chemicals=items,
        spray_rate_l_per_acre=float(
            booking.get("spray_rate_l_per_acre") or default_spray_rate_l_per_acre),
        job_id=str(booking.get("id")) if booking.get("id") is not None else None,
        field_id=(str(booking["field_id"]) if booking.get("field_id") is not None
                  else None),
        note=str(booking.get("note", "")),
    )


# --------------------------------------------------------------------------- #
# Config + progress
# --------------------------------------------------------------------------- #
@dataclass
class ControllerConfig:
    station_id: str = "SIM-STATION-01"
    default_spray_rate_l_per_acre: float = 10.0
    flush_litres: float = 5.0
    health_interval_s: float = 60.0
    max_loads_per_job: int = 20          # runaway guard
    close_roof_when_idle: bool = True
    require_drone_on_pad: bool = True
    min_charged_batteries: int = 1       # don't release the drone with no spare
    battery_ready_pct: float = 90.0


@dataclass
class JobProgress:
    """Everything the station tracks about the job it is currently serving."""

    job_id: str
    booking: Dict[str, Any]
    recipe: MixRecipe
    total_acres: float
    remaining_acres: float
    load_seq: int = 0
    loads: List[MixResult] = field(default_factory=list)
    flush: Optional[WaterFillResult] = None
    sprayed_acres: float = 0.0
    started_at: str = field(default_factory=_utc_now_iso)
    finished_at: Optional[str] = None
    fault: Optional[str] = None
    registry: Optional[ChemicalRegistry] = None

    @property
    def load_count(self) -> int:
        return len(self.loads)

    @property
    def refill_count(self) -> int:
        return max(0, len(self.loads) - 1)

    def chemical_totals(self) -> Dict[str, float]:
        totals: Dict[str, float] = {}
        for mix in self.loads:
            for d in mix.dispenses:
                totals[d.chemical] = totals.get(d.chemical, 0.0) + d.dispensed_ml
        return totals

    def water_total_ml(self) -> float:
        return sum(m.water_ml_total for m in self.loads) + (
            self.flush.dispensed_ml if self.flush else 0.0)

    def chemical_cost_inr(self) -> float:
        """Billable chemical cost from what was ACTUALLY dispensed (by weight),
        not from what the booking asked for."""
        if self.registry is None:
            return 0.0
        total = 0.0
        for name, ml in self.chemical_totals().items():
            if self.registry.has(name):
                total += self.registry.get(name).cost_for_ml(ml)
        return total

    def summary(self) -> Dict[str, Any]:
        return {
            "job_id": self.job_id,
            "station_id": self.booking.get("claimed_by"),
            "field_id": self.recipe.field_id,
            "total_acres": round(self.total_acres, 4),
            "sprayed_acres": round(self.sprayed_acres, 4),
            "remaining_acres": round(self.remaining_acres, 4),
            "loads": self.load_count,
            "refills": self.refill_count,
            "chemical_ml": {k: round(v, 1) for k, v in self.chemical_totals().items()},
            "water_l": round(self.water_total_ml() / 1000.0, 2),
            "flush_l": round((self.flush.dispensed_ml / 1000.0) if self.flush else 0.0, 2),
            "chemical_cost_inr": round(self.chemical_cost_inr(), 2),
            "fault": self.fault,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "load_details": [m.to_dict() for m in self.loads],
        }


# --------------------------------------------------------------------------- #
# The controller
# --------------------------------------------------------------------------- #
class StationController:
    """Drives the base station through the job lifecycle.

    Usage (real station):
        hw = build_station(simulated=False)
        ctl = StationController(hw, board=SupabaseJobBoard(...))
        while True:
            ctl.tick()
            time.sleep(1.0)

    Usage (tests / simulation): call `tick()` and let the fake drone act between
    ticks. `tick()` performs at most one transition and never blocks on the drone.
    """

    def __init__(
        self,
        hardware: StationHardware,
        board: Optional[JobBoard] = None,
        dispenser: Optional[Dispenser] = None,
        registry: Optional[ChemicalRegistry] = None,
        config: Optional[ControllerConfig] = None,
        telemetry: Optional[Any] = None,
    ) -> None:
        self.hw = hardware
        self.cfg = config or ControllerConfig(
            station_id=getattr(hardware, "station_id", "SIM-STATION-01"))
        self.board = board or InMemoryJobBoard()
        self.registry = registry or getattr(hardware, "registry", None) \
            or ChemicalRegistry.defaults()
        self.dispenser = dispenser or Dispenser(
            hardware, registry=self.registry, station_id=self.cfg.station_id,
            log_sink=self.board.log_dispense)
        self.telemetry = telemetry
        self.clock = hardware.clock

        self.state: StationState = StationState.IDLE
        self.job: Optional[JobProgress] = None
        self.history: List[Tuple[str, float]] = [(self.state.value, self.clock.now())]
        self.fault_message: Optional[str] = None
        self.jobs_completed = 0
        self.jobs_failed = 0
        self._last_health = -1e9
        self._pending_booking: Optional[Dict[str, Any]] = None

    # -- state plumbing ------------------------------------------------------ #
    def _goto(self, state: StationState) -> StationState:
        if state is not self.state:
            self.state = state
            self.history.append((state.value, self.clock.now()))
            self._publish({"station_state": state.value})
        return self.state

    def state_sequence(self) -> List[str]:
        return [s for s, _ in self.history]

    def _publish(self, fields: Dict[str, Any]) -> None:
        job_id = self.job.job_id if self.job else None
        payload = dict(fields)
        payload.setdefault("station_id", self.cfg.station_id)
        self.board.publish(job_id, payload)

    def _drone(self) -> Dict[str, Any]:
        return self.board.read_drone(self.job.job_id if self.job else None)

    def _fault(self, message: str, close_status: str = "failed") -> StationState:
        self.fault_message = message
        if self.job is not None:
            self.job.fault = message
            self.job.finished_at = _utc_now_iso()
        self._publish({
            "station_ready": False,
            "cleaning_water_ready": False,
            "station_fault": message,
            "station_state": StationState.FAULT.value,
        })
        if self.job is not None:
            self.board.close_job(self.job.job_id, close_status, self.job.summary())
            self.jobs_failed += 1
        return self._goto(StationState.FAULT)

    def clear_fault(self, operator: str = "operator") -> StationState:
        """Operator acknowledgement after a failed dose: the partial mix has been
        drained and the tube/cartridge dealt with. Only then may work resume."""
        if self.state is not StationState.FAULT:
            return self.state
        self.fault_message = None
        self.job = None
        self._pending_booking = None
        self.board.publish(None, {"station_id": self.cfg.station_id,
                                  "station_fault": None,
                                  "fault_cleared_by": operator,
                                  "fault_cleared_at": _utc_now_iso()})
        return self._goto(StationState.IDLE)

    # -- the tick ------------------------------------------------------------ #
    def tick(self) -> StationState:
        """Advance the machine by at most one transition. Returns the new state."""
        self._maybe_log_health()
        handler = {
            StationState.IDLE: self._tick_idle,
            StationState.CLAIMING_JOB: self._tick_claiming,
            StationState.PREPARING_MIX: self._tick_preparing,
            StationState.SIGNALLING_READY: self._tick_signalling,
            StationState.AWAITING_DRONE_RETURN: self._tick_awaiting_return,
            StationState.REFILLING: self._tick_refilling,
            StationState.LOADING_FLUSH_WATER: self._tick_flush_water,
            StationState.AWAITING_CLEANING: self._tick_awaiting_cleaning,
            StationState.CLOSING_JOB: self._tick_closing,
            StationState.FAULT: lambda: self.state,
            StationState.MAINTENANCE: lambda: self.state,
        }[self.state]
        return handler()

    def run(self, max_ticks: int = 200,
            between: Optional[Callable[[StationState, int], None]] = None,
            stop_states: Sequence[StationState] = ()) -> StationState:
        """Tick repeatedly. `between(state, i)` runs after each tick -- that is where
        a test (or the real world) lets the drone act."""
        for i in range(max_ticks):
            self.tick()
            if between is not None:
                between(self.state, i)
            if self.state in stop_states:
                break
        return self.state

    # -- state handlers ------------------------------------------------------- #
    def _tick_idle(self) -> StationState:
        """Park with the roof shut and poll the database for the next booking.

        Staying in IDLE while the queue is empty (rather than bouncing through
        CLAIMING_JOB) keeps the state history meaningful: one CLAIMING_JOB entry
        per job actually claimed.
        """
        if self.cfg.close_roof_when_idle and self.hw.roof.position not in (
                RoofPosition.CLOSED, RoofPosition.FAULT):
            self.hw.roof.close()
        booking = self.board.claim_next_booking(self.cfg.station_id)
        if booking is None:
            return self.state                          # nothing queued; keep polling
        self._pending_booking = booking
        return self._goto(StationState.CLAIMING_JOB)

    def _tick_claiming(self) -> StationState:
        booking = self._pending_booking or self.board.claim_next_booking(
            self.cfg.station_id)
        self._pending_booking = None
        if booking is None:
            return self._goto(StationState.IDLE)       # booking vanished; keep polling

        recipe = recipe_from_booking(booking, self.cfg.default_spray_rate_l_per_acre)
        if recipe.area_acres <= 0:
            self.board.close_job(str(booking.get("id")), "invalid",
                                 {"reason": "area_acres must be > 0"})
            return self._goto(StationState.IDLE)

        self.job = JobProgress(
            job_id=str(booking.get("id")), booking=booking, recipe=recipe,
            total_acres=recipe.area_acres, remaining_acres=recipe.area_acres,
            registry=self.registry)
        self._publish({
            "job_id": self.job.job_id, "field_id": recipe.field_id,
            "station_ready": False, "cleaning_water_ready": False,
            "cleaning_complete": False, "station_fault": None,
            "total_acres": round(recipe.area_acres, 4),
            "remaining_acres": round(recipe.area_acres, 4), "load_seq": 0,
            "spray_rate_l_per_acre": recipe.spray_rate_l_per_acre,
            "claimed_at": _utc_now_iso(),
        })

        ok, problems = self.dispenser.can_serve(
            remaining_area_recipe(recipe, recipe.area_acres,
                                  self.hw.dock.tank_capacity_ml / 1000.0))
        if not ok:
            return self._fault("cannot serve booking " + self.job.job_id + ": "
                               + "; ".join(problems), close_status="blocked")
        return self._goto(StationState.PREPARING_MIX)

    def _prepare_load(self, is_refill: bool) -> StationState:
        assert self.job is not None
        job = self.job
        if job.load_count >= self.cfg.max_loads_per_job:
            return self._fault(f"job {job.job_id} exceeded "
                               f"{self.cfg.max_loads_per_job} tank loads")
        if self.cfg.require_drone_on_pad and not self.hw.dock.drone_present:
            self._publish({"station_ready": False,
                           "station_note": "waiting for the drone on the pad"})
            return self.state                      # stay put, try again next tick

        mix = self.dispenser.prepare_refill(job.recipe, job.remaining_acres,
                                            job_id=job.job_id) if is_refill else \
            self.dispenser.prepare_mix(
                remaining_area_recipe(job.recipe, job.remaining_acres,
                                      self.hw.dock.tank_capacity_ml / 1000.0),
                job_id=job.job_id)
        job.loads.append(mix)
        self._publish({
            "load_index": job.load_count,
            "load_area_acres": round(mix.recipe.area_acres, 4),
            "load_verdict": mix.verdict.value,
            "load_tank_litres": round(mix.tank_ml_total / 1000.0, 3),
            "load_chemicals_ml": {d.chemical: round(d.dispensed_ml, 1)
                                  for d in mix.dispenses},
            "mix_message": mix.message,
        })
        if not mix.ok:
            return self._fault(
                f"dose verification failed on load {job.load_count} of job "
                f"{job.job_id}: {mix.message}")
        return self._goto(StationState.SIGNALLING_READY)

    def _tick_preparing(self) -> StationState:
        return self._prepare_load(is_refill=False)

    def _tick_refilling(self) -> StationState:
        return self._prepare_load(is_refill=True)

    def _tick_signalling(self) -> StationState:
        assert self.job is not None
        job = self.job
        # roof must be open before the drone can leave or land
        if self.hw.roof.position is not RoofPosition.OPEN:
            self.hw.roof.open()
            if self.hw.roof.position is not RoofPosition.OPEN:
                return self._fault("roof actuator did not reach OPEN -- "
                                   "cannot release the drone")
        ready_batteries = self.hw.charger.ready_slots(self.cfg.battery_ready_pct)
        job.load_seq += 1
        self._publish({
            "station_ready": True,
            "load_seq": job.load_seq,
            "load_area_acres": round(job.loads[-1].recipe.area_acres, 4),
            "remaining_acres": round(job.remaining_acres, 4),
            "roof": self.hw.roof.position.value,
            "charged_batteries": ready_batteries,
            "tank_litres": round(job.loads[-1].tank_ml_total / 1000.0, 3),
            "station_note": "mix verified, drone cleared to depart",
            "ready_at": _utc_now_iso(),
        })
        return self._goto(StationState.AWAITING_DRONE_RETURN)

    def _tick_awaiting_return(self) -> StationState:
        assert self.job is not None
        job = self.job
        flags = self._drone()
        if flags.get("drone_fault"):
            return self._fault(f"drone reported a fault: {flags['drone_fault']}")

        # sequence-numbered handoff: only an answer to THIS load counts
        if int(flags.get("returned_seq", -1)) != job.load_seq:
            return self.state                       # still out there; keep waiting

        remaining = float(flags.get("remaining_acres", 0.0) or 0.0)
        remaining = max(0.0, min(remaining, job.total_acres))
        job.remaining_acres = remaining
        job.sprayed_acres = max(0.0, job.total_acres - remaining)
        self._publish({
            "station_ready": False,
            "remaining_acres": round(remaining, 4),
            "sprayed_acres": round(job.sprayed_acres, 4),
            "resume_waypoint": flags.get("resume_waypoint"),
            "drone_returned_at": _utc_now_iso(),
        })
        if remaining > 1e-6:
            return self._goto(StationState.REFILLING)
        return self._goto(StationState.LOADING_FLUSH_WATER)

    def _tick_flush_water(self) -> StationState:
        assert self.job is not None
        job = self.job
        if self.cfg.require_drone_on_pad and not self.hw.dock.drone_present:
            self._publish({"station_note": "waiting for the drone to land for flush"})
            return self.state
        flush = self.dispenser.flush_cycle(self.cfg.flush_litres, job_id=job.job_id)
        job.flush = flush
        self._publish({
            "cleaning_water_ready": bool(flush.ok),
            "cleaning_complete": False,
            "flush_litres": round(flush.dispensed_ml / 1000.0, 3),
            "flush_verdict": flush.verdict.value,
            "flush_message": flush.message,
        })
        if not flush.ok:
            return self._fault(f"could not load flush water: {flush.message}",
                               close_status="completed_no_flush")
        return self._goto(StationState.AWAITING_CLEANING)

    def _tick_awaiting_cleaning(self) -> StationState:
        flags = self._drone()
        if flags.get("drone_fault"):
            return self._fault(f"drone reported a fault during cleaning: "
                               f"{flags['drone_fault']}")
        if not flags.get("cleaning_complete"):
            return self.state
        self._publish({"cleaning_water_ready": False,
                       "cleaning_complete": True,
                       "cleaned_at": _utc_now_iso()})
        return self._goto(StationState.CLOSING_JOB)

    def _tick_closing(self) -> StationState:
        assert self.job is not None
        job = self.job
        job.finished_at = _utc_now_iso()
        summary = job.summary()
        summary["verdicts"] = [m.verdict.value for m in job.loads]
        summary["warnings"] = sum(len(m.warnings()) for m in job.loads)
        self._publish({
            "station_ready": False, "cleaning_water_ready": False,
            "job_status": "completed", "completed_at": job.finished_at,
            "loads": job.load_count, "refills": job.refill_count,
        })
        self.board.close_job(job.job_id, "completed", summary)
        self.jobs_completed += 1
        self.job = None
        # straight back to looking for the next scheduled booking (SPEC section 3)
        return self._goto(StationState.IDLE)

    # -- health -------------------------------------------------------------- #
    def _maybe_log_health(self) -> None:
        now = self.clock.now()
        if now - self._last_health < self.cfg.health_interval_s:
            return
        self._last_health = now
        if self.telemetry is not None:
            try:
                self.board.log_health(self.telemetry.snapshot())
            except Exception as exc:  # health logging must never break the machine
                self.board.log_health({"error": f"telemetry failed: {exc}"})

    # -- introspection --------------------------------------------------------- #
    def status(self) -> Dict[str, Any]:
        return {
            "station_id": self.cfg.station_id,
            "state": self.state.value,
            "job_id": self.job.job_id if self.job else None,
            "remaining_acres": round(self.job.remaining_acres, 4) if self.job else None,
            "loads_done": self.job.load_count if self.job else 0,
            "fault": self.fault_message,
            "jobs_completed": self.jobs_completed,
            "jobs_failed": self.jobs_failed,
            "roof": self.hw.roof.position.value,
            "water_l": round(self.hw.water_level_l(), 1),
            "clock_s": round(self.clock.now(), 1),
        }


if __name__ == "__main__":  # pragma: no cover - end-to-end demo with a fake drone
    try:
        from .hardware import SimClock, build_simulated_station
        from .telemetry import StationTelemetry
    except ImportError:
        from hardware import SimClock, build_simulated_station  # type: ignore
        from telemetry import StationTelemetry  # type: ignore

    clock = SimClock()
    hw = build_simulated_station(clock=clock)
    board = InMemoryJobBoard(bookings=[{
        "id": "BK-1001", "field_id": "F-77", "area_acres": 7.5,
        "spray_rate_l_per_acre": 10.0,
        "chemicals": [{"name": "Glyphosate 41% SL"},
                      {"name": "Imidacloprid 17.8% SL"},
                      {"name": "Mancozeb 75% WP"}],
    }])
    ctl = StationController(hw, board=board)
    ctl.telemetry = StationTelemetry(hw, controller=ctl, dispenser=ctl.dispenser)

    def fake_drone(state, i):
        """Minimal drone: departs when cleared, sprays a tankful, comes back."""
        job_id = ctl.job.job_id if ctl.job else None
        flags = board.read_station(job_id)
        if state is StationState.AWAITING_DRONE_RETURN and flags.get("station_ready"):
            seq = flags["load_seq"]
            area = float(flags.get("load_area_acres", 0.0))
            hw.dock.set_drone_present(False)
            clock.sleep(600.0)
            hw.dock.drain_tank()
            hw.dock.set_drone_present(True)
            done = float(flags.get("remaining_acres", 0.0)) - area
            board.drone_publish(job_id, {"returned_seq": seq,
                                         "remaining_acres": max(0.0, done),
                                         "resume_waypoint": 12 * seq})
        elif state is StationState.AWAITING_CLEANING and flags.get(
                "cleaning_water_ready"):
            clock.sleep(120.0)
            hw.dock.drain_tank()
            board.drone_publish(job_id, {"cleaning_complete": True})

    ctl.run(max_ticks=60, between=fake_drone, stop_states=(StationState.FAULT,))
    print("state path:")
    for s, t in ctl.history:
        print(f"  t={t / 60:7.1f} min  {s}")
    print("\nstatus:", json.dumps(ctl.status(), indent=2))
    for closed in board.closed:
        print(f"\nclosed {closed['job_id']} -> {closed['status']}")
        s = closed["summary"]
        print(f"  {s['loads']} loads ({s['refills']} refills), "
              f"{s['sprayed_acres']} ac sprayed, water {s['water_l']} L")
        print(f"  chemicals: {s['chemical_ml']}")
    print(f"\n{len(board.dispense_logs)} dispense log rows, "
          f"{len(board.health_logs)} health snapshots")
