"""Dispense engine for the HecTerra base station -- two-factor dose verification.

THE CUSTOMER'S CORE SAFETY REQUIREMENT lives in this file.

Every millilitre of chemical that enters the drone's 30 L tank is measured twice,
by two physically independent instruments:

    estimate #1  volume_by_steps_ml  = steps_commanded / pump_steps_per_ml
    estimate #2  volume_by_weight_ml = (weight_before_g - weight_after_g)
                                       / density_g_per_ml

and the two are compared:

    deviation_pct = 100 * (by_weight - by_steps) / by_steps

      |deviation| <= warn tolerance (3%)  -> Verified
      |deviation| <= fail tolerance (8%)  -> Deviation_Warning  (logged, job continues)
      |deviation|  > fail tolerance       -> Failed             (job STOPS)

Why both: the step count alone is a *command*, not a measurement. A peristaltic
tube that is kinked, worn flat, air-locked, or feeding a cartridge that has run dry
below its suction inlet will happily accept 100 000 step pulses and move half the
liquid, and nothing in the step count will ever say so. The load cell measures mass
that actually left the cartridge, which is the only honest witness. Conversely the
step count catches a load cell that has drifted, come loose or been knocked.

Because the weight check is the trustworthy one, `DispenseResult.dispensed_ml`
reports the weight-derived volume, not the commanded one.

Noise floor: the weight estimate has a finite resolution (load-cell noise / density).
For very small doses that resolution can be worse than the 3% tolerance, so the
tolerances are widened to the measurable floor rather than raising false alarms --
and `noise_floor_pct` is logged so the limitation is visible, never hidden.

Runs against station.hardware's interfaces only -- simulated today, GPIO tomorrow.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, List, Optional, Tuple

try:
    from .chemicals import Chemical, ChemicalRegistry, UnknownChemical
    from .hardware import (
        DRONE_TANK_CAPACITY_L, Clock, LoadCell, PeristalticPump, StationHardware,
    )
except ImportError:  # pragma: no cover - standalone run
    from chemicals import Chemical, ChemicalRegistry, UnknownChemical  # type: ignore
    from hardware import (  # type: ignore
        DRONE_TANK_CAPACITY_L, Clock, LoadCell, PeristalticPump, StationHardware,
    )

__all__ = [
    "Verdict", "FaultCode", "DispenseResult", "WaterFillResult", "MixResult",
    "RecipeItem", "MixRecipe", "DispenserConfig", "Dispenser",
    "plan_loads", "remaining_area_recipe",
]


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class Verdict(str, Enum):
    """Outcome of a verified transfer. str-valued so `verdict == "Failed"` works."""

    VERIFIED = "Verified"
    DEVIATION_WARNING = "Deviation_Warning"
    FAILED = "Failed"
    SKIPPED = "Skipped"            # nothing to dispense (zero dose)

    @property
    def ok(self) -> bool:
        return self in (Verdict.VERIFIED, Verdict.DEVIATION_WARNING, Verdict.SKIPPED)


class FaultCode(str, Enum):
    NONE = ""
    DOSE_DEVIATION = "dose_deviation"           # steps and weight disagree
    BELOW_VERIFICATION_LIMIT = "below_verification_limit"   # dose too small to weigh
    CARTRIDGE_EMPTY = "cartridge_empty"         # ran dry mid-dispense
    INSUFFICIENT_STOCK = "insufficient_stock"   # refused before starting
    PUMP_STALL = "pump_stall"                   # driver emitted fewer steps
    NO_CHEMICAL = "no_chemical_assigned"
    UNKNOWN_DENSITY = "unknown_density"
    WATER_SOURCE_DRY = "water_source_dry"
    NO_FLOW = "no_flow"
    TANK_OVERFLOW = "tank_overflow"
    NO_DRONE = "no_drone_on_pad"
    FILL_DEVIATION = "fill_deviation"


# --------------------------------------------------------------------------- #
# Results
# --------------------------------------------------------------------------- #
@dataclass
class DispenseResult:
    """One chemical transfer, with both independent measurements and the verdict.

    This is the row written to the `dispense_logs` table. Both raw readings are
    kept (not just the derived volumes) so an auditor can re-derive the verdict.
    """

    tank_index: int
    chemical: str
    requested_ml: float

    # -- estimate #1: stepper flow count
    steps_commanded: int = 0
    steps_executed: int = 0
    pump_steps_per_ml: float = 0.0
    volume_by_steps_ml: float = 0.0

    # -- estimate #2: load cell + known density
    weight_before_g: float = 0.0
    weight_after_g: float = 0.0
    weight_delta_g: float = 0.0
    density_kg_per_l: float = 0.0
    volume_by_weight_ml: float = 0.0

    # -- comparison
    deviation_pct: float = 0.0        # signed: negative == under-delivered
    tolerance_pct: float = 0.0        # effective warn tolerance actually applied
    fail_tolerance_pct: float = 0.0
    noise_floor_pct: float = 0.0      # measurement resolution at this dose size
    verdict: Verdict = Verdict.SKIPPED
    fault_code: FaultCode = FaultCode.NONE
    message: str = ""

    # -- context
    job_id: Optional[str] = None
    station_id: Optional[str] = None
    segments: int = 0
    dry_segments: int = 0
    level_before_ml: float = 0.0
    level_after_ml: float = 0.0
    started_at: str = field(default_factory=_utc_now_iso)
    finished_at: Optional[str] = None
    duration_s: float = 0.0
    weight_trace: List[Tuple[int, float]] = field(default_factory=list)

    @property
    def dispensed_ml(self) -> float:
        """Best estimate of what actually went in: the weight measurement."""
        return self.volume_by_weight_ml

    @property
    def short_ml(self) -> float:
        return max(0.0, self.requested_ml - self.dispensed_ml)

    @property
    def ok(self) -> bool:
        return self.verdict.ok

    def to_log_dict(self) -> Dict[str, Any]:
        """Row for `dispense_logs` (Supabase). Trace excluded -- debug only."""
        return {
            "job_id": self.job_id,
            "station_id": self.station_id,
            "tank_index": self.tank_index,
            "chemical_name": self.chemical,
            "requested_ml": round(self.requested_ml, 2),
            "steps_commanded": self.steps_commanded,
            "steps_executed": self.steps_executed,
            "pump_steps_per_ml": self.pump_steps_per_ml,
            "volume_by_steps_ml": round(self.volume_by_steps_ml, 2),
            "weight_before_g": round(self.weight_before_g, 2),
            "weight_after_g": round(self.weight_after_g, 2),
            "weight_delta_g": round(self.weight_delta_g, 2),
            "density_kg_per_l": self.density_kg_per_l,
            "volume_by_weight_ml": round(self.volume_by_weight_ml, 2),
            "dispensed_ml": round(self.dispensed_ml, 2),
            "deviation_pct": round(self.deviation_pct, 3),
            "tolerance_pct": round(self.tolerance_pct, 3),
            "fail_tolerance_pct": round(self.fail_tolerance_pct, 3),
            "noise_floor_pct": round(self.noise_floor_pct, 3),
            "verdict": self.verdict.value,
            "fault_code": self.fault_code.value or None,
            "message": self.message,
            "level_before_ml": round(self.level_before_ml, 1),
            "level_after_ml": round(self.level_after_ml, 1),
            "segments": self.segments,
            "dry_segments": self.dry_segments,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "duration_s": round(self.duration_s, 2),
        }

    def summary(self) -> str:
        return (f"tank {self.tank_index + 1} {self.chemical}: "
                f"asked {self.requested_ml:.0f} mL, "
                f"steps say {self.volume_by_steps_ml:.1f} mL, "
                f"weight says {self.volume_by_weight_ml:.1f} mL "
                f"({self.weight_delta_g:.1f} g / {self.density_kg_per_l:.2f}), "
                f"dev {self.deviation_pct:+.2f}% "
                f"(tol +-{self.tolerance_pct:.2f}/{self.fail_tolerance_pct:.2f}%) "
                f"-> {self.verdict.value}"
                + (f" [{self.fault_code.value}]" if self.fault_code.value else ""))


@dataclass
class WaterFillResult:
    """Water transfer, cross-checked flow meter vs. the drone's own tank sensor."""

    requested_ml: float
    flow_meter_ml: float = 0.0        # estimate #1
    tank_delta_ml: float = 0.0        # estimate #2
    tank_level_before_ml: float = 0.0
    tank_level_after_ml: float = 0.0
    flow_pulses: int = 0
    pulses_per_litre: float = 0.0
    deviation_pct: float = 0.0
    tolerance_pct: float = 0.0
    noise_floor_pct: float = 0.0
    verdict: Verdict = Verdict.SKIPPED
    fault_code: FaultCode = FaultCode.NONE
    message: str = ""
    purpose: str = "mix"              # mix | topup | flush
    job_id: Optional[str] = None
    station_id: Optional[str] = None
    pump_seconds: float = 0.0
    started_at: str = field(default_factory=_utc_now_iso)
    finished_at: Optional[str] = None
    duration_s: float = 0.0

    @property
    def dispensed_ml(self) -> float:
        """Flow meter is the primary for water; the tank sensor is the cross-check."""
        return self.flow_meter_ml

    @property
    def litres(self) -> float:
        return self.flow_meter_ml / 1000.0

    @property
    def ok(self) -> bool:
        return self.verdict.ok

    def to_log_dict(self) -> Dict[str, Any]:
        return {
            "job_id": self.job_id,
            "station_id": self.station_id,
            "tank_index": None,
            "chemical_name": "Water",
            "purpose": self.purpose,
            "requested_ml": round(self.requested_ml, 1),
            "flow_meter_ml": round(self.flow_meter_ml, 1),
            "flow_pulses": self.flow_pulses,
            "pulses_per_litre": self.pulses_per_litre,
            "tank_level_before_ml": round(self.tank_level_before_ml, 1),
            "tank_level_after_ml": round(self.tank_level_after_ml, 1),
            "tank_delta_ml": round(self.tank_delta_ml, 1),
            "deviation_pct": round(self.deviation_pct, 3),
            "tolerance_pct": round(self.tolerance_pct, 3),
            "noise_floor_pct": round(self.noise_floor_pct, 3),
            "verdict": self.verdict.value,
            "fault_code": self.fault_code.value or None,
            "message": self.message,
            "pump_seconds": round(self.pump_seconds, 1),
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "duration_s": round(self.duration_s, 2),
        }

    def summary(self) -> str:
        return (f"water {self.purpose}: asked {self.requested_ml / 1000:.2f} L, "
                f"flow meter {self.flow_meter_ml / 1000:.2f} L, "
                f"drone tank +{self.tank_delta_ml / 1000:.2f} L, "
                f"dev {self.deviation_pct:+.2f}% -> {self.verdict.value}"
                + (f" [{self.fault_code.value}]" if self.fault_code.value else ""))


# --------------------------------------------------------------------------- #
# Recipes
# --------------------------------------------------------------------------- #
@dataclass(frozen=True)
class RecipeItem:
    """One chemical in a booking. `ml_per_acre` overrides the registry label dose."""

    name: str
    ml_per_acre: Optional[float] = None

    def dose_for(self, chem: Chemical, acres: float) -> float:
        rate = self.ml_per_acre if self.ml_per_acre is not None else chem.dose_ml_per_acre
        return float(rate) * float(acres)


@dataclass
class MixRecipe:
    """What one tank load must contain.

    total volume = area_acres * spray_rate_l_per_acre, and the chemicals are mixed
    *into* that carrier volume (they displace water), so
        water = total - sum(chemical volumes)
    which is how a real tank mix is made up: to a final volume, not water + extra.
    """

    area_acres: float
    chemicals: List[RecipeItem] = field(default_factory=list)
    spray_rate_l_per_acre: float = 10.0
    job_id: Optional[str] = None
    field_id: Optional[str] = None
    note: str = ""

    @property
    def total_volume_ml(self) -> float:
        return self.area_acres * self.spray_rate_l_per_acre * 1000.0

    def chemical_doses(self, registry: ChemicalRegistry) -> List[Tuple[RecipeItem, float]]:
        return [(item, item.dose_for(registry.get(item.name), self.area_acres))
                for item in self.chemicals]

    def chemical_volume_ml(self, registry: ChemicalRegistry) -> float:
        return sum(ml for _, ml in self.chemical_doses(registry))

    def water_volume_ml(self, registry: ChemicalRegistry) -> float:
        return max(0.0, self.total_volume_ml - self.chemical_volume_ml(registry))

    def cost_inr(self, registry: ChemicalRegistry) -> float:
        return sum(registry.get(i.name).cost_for_ml(ml)
                   for i, ml in self.chemical_doses(registry))

    def scaled_to(self, acres: float) -> "MixRecipe":
        """Same chemistry, different area -- used for the partial refill."""
        return MixRecipe(area_acres=float(acres), chemicals=list(self.chemicals),
                         spray_rate_l_per_acre=self.spray_rate_l_per_acre,
                         job_id=self.job_id, field_id=self.field_id,
                         note=f"{self.note} (scaled to {acres:.3f} ac)".strip())


def plan_loads(recipe: MixRecipe,
               tank_capacity_l: float = DRONE_TANK_CAPACITY_L,
               usable_fraction: float = 1.0) -> List[MixRecipe]:
    """Split a whole-field recipe into tank loads that fit the drone's 30 L tank.

    Returns one MixRecipe per load; the last one is the short one.
    """
    capacity_ml = tank_capacity_l * 1000.0 * usable_fraction
    if capacity_ml <= 0:
        raise ValueError("tank capacity must be > 0")
    acres_per_load = capacity_ml / (recipe.spray_rate_l_per_acre * 1000.0)
    loads: List[MixRecipe] = []
    remaining = recipe.area_acres
    while remaining > 1e-9:
        chunk = min(acres_per_load, remaining)
        loads.append(recipe.scaled_to(chunk))
        remaining -= chunk
    return loads


def remaining_area_recipe(recipe: MixRecipe, remaining_acres: float,
                          tank_capacity_l: float = DRONE_TANK_CAPACITY_L
                          ) -> MixRecipe:
    """Recipe for the next load given how much area is still unsprayed.

    Never asks for more than one tankful -- the drone comes back again if needed.
    """
    acres_per_load = (tank_capacity_l * 1000.0) / (recipe.spray_rate_l_per_acre * 1000.0)
    return recipe.scaled_to(max(0.0, min(remaining_acres, acres_per_load)))


@dataclass
class MixResult:
    """Outcome of preparing one tank load."""

    recipe: MixRecipe
    dispenses: List[DispenseResult] = field(default_factory=list)
    water_fills: List[WaterFillResult] = field(default_factory=list)
    verdict: Verdict = Verdict.SKIPPED
    fault_code: FaultCode = FaultCode.NONE
    message: str = ""
    aborted_at: Optional[str] = None           # chemical name where it stopped
    requires_operator_intervention: bool = False
    job_id: Optional[str] = None
    station_id: Optional[str] = None
    started_at: str = field(default_factory=_utc_now_iso)
    finished_at: Optional[str] = None
    duration_s: float = 0.0

    @property
    def ok(self) -> bool:
        return self.verdict.ok and self.fault_code is FaultCode.NONE

    @property
    def chemical_ml_total(self) -> float:
        return sum(d.dispensed_ml for d in self.dispenses)

    @property
    def water_ml_total(self) -> float:
        return sum(w.dispensed_ml for w in self.water_fills)

    @property
    def tank_ml_total(self) -> float:
        return self.chemical_ml_total + self.water_ml_total

    def dispensed_ml(self, chemical: str) -> float:
        key = chemical.strip().lower()
        return sum(d.dispensed_ml for d in self.dispenses
                   if d.chemical.strip().lower() == key)

    def failures(self) -> List[DispenseResult]:
        return [d for d in self.dispenses if d.verdict is Verdict.FAILED]

    def warnings(self) -> List[DispenseResult]:
        return [d for d in self.dispenses if d.verdict is Verdict.DEVIATION_WARNING]

    def log_rows(self) -> List[Dict[str, Any]]:
        return ([d.to_log_dict() for d in self.dispenses]
                + [w.to_log_dict() for w in self.water_fills])

    def to_dict(self) -> Dict[str, Any]:
        return {
            "job_id": self.job_id,
            "station_id": self.station_id,
            "area_acres": round(self.recipe.area_acres, 4),
            "spray_rate_l_per_acre": self.recipe.spray_rate_l_per_acre,
            "verdict": self.verdict.value,
            "fault_code": self.fault_code.value or None,
            "message": self.message,
            "aborted_at": self.aborted_at,
            "requires_operator_intervention": self.requires_operator_intervention,
            "chemical_ml_total": round(self.chemical_ml_total, 1),
            "water_ml_total": round(self.water_ml_total, 1),
            "tank_ml_total": round(self.tank_ml_total, 1),
            "dispenses": [d.to_log_dict() for d in self.dispenses],
            "water_fills": [w.to_log_dict() for w in self.water_fills],
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "duration_s": round(self.duration_s, 2),
        }

    def summary(self) -> str:
        lines = [f"MIX {self.verdict.value} for {self.recipe.area_acres:.2f} ac "
                 f"({self.tank_ml_total / 1000:.2f} L in tank)"]
        lines += ["  " + w.summary() for w in self.water_fills]
        lines += ["  " + d.summary() for d in self.dispenses]
        if self.message:
            lines.append("  ! " + self.message)
        return "\n".join(lines)


# --------------------------------------------------------------------------- #
# Config
# --------------------------------------------------------------------------- #
@dataclass
class DispenserConfig:
    """Tunables. In production these come from `system_settings` / `drone_rules`."""

    tolerance_pct: float = 3.0            # Verified band (customer spec)
    fail_tolerance_pct: float = 8.0       # hard limit -- job stops past this
    water_tolerance_pct: float = 5.0
    water_fail_tolerance_pct: float = 12.0

    weight_samples: int = 12              # load-cell samples per before/after read
    settle_s: float = 1.0                 # let the liquid surface settle first
    noise_sigma: float = 3.0              # k-sigma for the measurement noise floor
    noise_safety_factor: float = 2.0      # covers drift / vibration beyond pure noise

    verify_segments: int = 8              # weight checks during one dispense
    min_segment_ml: float = 20.0          # don't chop doses finer than this
    dry_ratio: float = 0.25               # segment delivering < 25% of expected = dry
    dry_segments_to_abort: int = 2        # consecutive dry segments before aborting

    stock_reserve_ml: float = 150.0       # keep this much above the suction inlet
    step_rate_hz: float = 2000.0
    # Never plan to fill the drone tank to 100.0% of nominal capacity: a flow meter
    # 1-2% out of calibration would otherwise overflow it on the last litre.
    tank_headroom_ml: float = 400.0

    pre_water_fraction: float = 0.5       # part-fill water, add chemical, top up
    flush_litres: float = 5.0
    max_fill_seconds: float = 600.0
    water_tank_min_l: float = 20.0        # refuse to pump the station tank dry

    def __post_init__(self) -> None:
        if self.fail_tolerance_pct < self.tolerance_pct:
            raise ValueError("fail tolerance must be >= warn tolerance")


# --------------------------------------------------------------------------- #
# The engine
# --------------------------------------------------------------------------- #
class Dispenser:
    """Dispenses verified doses into the drone's tank.

    Talks only to `station.hardware` interfaces, so it is identical in simulation
    and on the real station.
    """

    def __init__(
        self,
        hardware: StationHardware,
        registry: Optional[ChemicalRegistry] = None,
        config: Optional[DispenserConfig] = None,
        station_id: Optional[str] = None,
        log_sink: Optional[Any] = None,     # callable(dict) -> None, e.g. DB insert
    ) -> None:
        self.hw = hardware
        self.registry = registry or getattr(hardware, "registry", None) \
            or ChemicalRegistry.defaults()
        self.cfg = config or DispenserConfig()
        self.station_id = station_id or getattr(hardware, "station_id", "station")
        self.log_sink = log_sink
        self.clock: Clock = hardware.clock
        self.job_id: Optional[str] = None

    # -- helpers ------------------------------------------------------------ #
    def _emit(self, row: Dict[str, Any]) -> None:
        if self.log_sink is not None:
            self.log_sink(row)

    def tank_for(self, chemical: str) -> Optional[int]:
        """Which cartridge holds `chemical`, or None if it is not loaded."""
        key = chemical.strip().lower()
        for i in range(self.hw.cartridge_count):
            name = self.hw.cartridge_chemical(i)
            if name and name.strip().lower() == key:
                return i
        return None

    def loadout(self) -> Dict[str, int]:
        return {name: i for i in range(self.hw.cartridge_count)
                if (name := self.hw.cartridge_chemical(i))}

    def _read_weight(self, index: int) -> float:
        return self.hw.load_cells[index].read_average(
            samples=self.cfg.weight_samples, settle_s=self.cfg.settle_s)

    def _weight_uncertainty_g(self, index: int) -> float:
        """1-sigma of a (before - after) difference of two averaged readings."""
        noise = getattr(self.hw.load_cells[index], "nominal_noise_g", 2.0)
        n = max(1, self.cfg.weight_samples)
        return self.cfg.noise_safety_factor * noise * math.sqrt(2.0 / n)

    def _noise_floor_pct(self, index: int, expected_ml: float, density: float) -> float:
        """Smallest deviation this dose size can actually be measured to."""
        if expected_ml <= 0:
            return 0.0
        unc_ml = self._weight_uncertainty_g(index) / density
        return 100.0 * self.cfg.noise_sigma * unc_ml / expected_ml

    def min_verifiable_ml(self, index: int,
                          tolerance_pct: Optional[float] = None) -> float:
        """Smallest dose from this cartridge that the load cell can prove to
        `tolerance_pct`.

        Inverts the noise floor:  ml >= 100 * k_sigma * weight_uncertainty_g
                                        / (density * tolerance_pct)

        Below this, the weight estimate's own resolution is worse than the
        tolerance being checked against, so "verified" would be a false claim.
        Operator and farmer apps should use this to warn at booking time, and it
        is the number that justifies a bigger/finer load cell if the business
        needs to dose 20 mL accurately.
        """
        name = self.hw.cartridge_chemical(index)
        if not name or not self.registry.has(name):
            return float("inf")
        density = self.registry.get(name).density_g_per_ml
        tol = tolerance_pct if tolerance_pct is not None else self.cfg.tolerance_pct
        if tol <= 0:
            return float("inf")
        return (100.0 * self.cfg.noise_sigma * self._weight_uncertainty_g(index)
                / (density * tol))

    def cartridge_level_ml(self, index: int) -> float:
        """Level from the load cell -- the only level the station actually knows."""
        getter = getattr(self.hw, "cartridge_level_ml", None)
        if callable(getter):
            return float(getter(index))
        # Generic fallback via the interface: needs the tare weight from config.
        name = self.hw.cartridge_chemical(index)
        density = self.registry.get(name).density_g_per_ml if name else 1.0
        grams = self.hw.load_cells[index].read_average(samples=6, settle_s=0.0)
        return max(0.0, grams / density)

    # -- 1. chemical dispense ------------------------------------------------ #
    def dispense(self, tank_index: int, volume_ml: float,
                 job_id: Optional[str] = None,
                 chemical: Optional[str] = None) -> DispenseResult:
        """Dispense `volume_ml` from cartridge `tank_index` with two-factor checking.

        The pump is run in segments and the weight is read between segments, so a
        cartridge that runs dry part-way is caught *during* the dispense and the
        remaining steps are abandoned instead of pumping air.
        """
        t0 = self.clock.now()
        name = chemical or self.hw.cartridge_chemical(tank_index)
        pump: PeristalticPump = self.hw.pumps[tank_index]
        res = DispenseResult(
            tank_index=tank_index, chemical=name or "(empty)",
            requested_ml=float(volume_ml),
            pump_steps_per_ml=pump.steps_per_ml,
            job_id=job_id or self.job_id, station_id=self.station_id,
        )

        # -- preconditions
        if not name:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.NO_CHEMICAL
            res.message = f"cartridge {tank_index + 1} is empty / unassigned"
            return self._finish_dispense(res, t0)
        try:
            chem = self.registry.get(name)
        except UnknownChemical as exc:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.UNKNOWN_DENSITY
            res.message = str(exc)
            return self._finish_dispense(res, t0)

        res.density_kg_per_l = chem.density_kg_per_l
        density = chem.density_g_per_ml

        if volume_ml <= 0:
            res.verdict = Verdict.SKIPPED
            res.message = "zero dose requested"
            return self._finish_dispense(res, t0)

        # -- stock pre-check from the load cell
        level_before = self.cartridge_level_ml(tank_index)
        res.level_before_ml = level_before
        if level_before - self.cfg.stock_reserve_ml < volume_ml:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.INSUFFICIENT_STOCK
            res.message = (f"cartridge {tank_index + 1} ({name}) holds ~"
                           f"{level_before:.0f} mL, need {volume_ml:.0f} mL + "
                           f"{self.cfg.stock_reserve_ml:.0f} mL reserve -- refill it")
            res.weight_before_g = res.weight_after_g = self._read_weight(tank_index)
            return self._finish_dispense(res, t0)

        # -- plan the segmented run
        segments = max(1, min(self.cfg.verify_segments,
                              int(volume_ml // max(1e-9, self.cfg.min_segment_ml))))
        res.segments = segments
        total_steps = pump.steps_for_ml(volume_ml)
        seg_steps = [total_steps // segments] * segments
        seg_steps[-1] += total_steps - sum(seg_steps)

        unc_g = self._weight_uncertainty_g(tank_index)
        weight_before = self._read_weight(tank_index)
        res.weight_before_g = weight_before
        res.weight_trace.append((0, weight_before))

        steps_done = 0
        steps_commanded = 0
        prev_w = weight_before
        consecutive_dry = 0
        ran_dry = False

        for seg, steps in enumerate(seg_steps):
            steps_commanded += steps
            executed = pump.run_steps(steps, step_rate_hz=self.cfg.step_rate_hz)
            steps_done += executed
            if executed < steps:
                res.fault_code = FaultCode.PUMP_STALL
                res.message = (f"pump {tank_index + 1} stalled: commanded {steps} "
                               f"steps in segment {seg + 1}, executed {executed}")
                break

            # intra-dispense weight check: is liquid actually moving?
            w = self._read_weight(tank_index)
            res.weight_trace.append((steps_commanded, w))
            seg_drop_g = prev_w - w
            expected_drop_g = (steps / pump.steps_per_ml) * density
            dry_threshold_g = max(self.cfg.dry_ratio * expected_drop_g, 4.0 * unc_g)
            if seg_drop_g < dry_threshold_g:
                consecutive_dry += 1
                res.dry_segments += 1
            else:
                consecutive_dry = 0
            prev_w = w

            if consecutive_dry >= self.cfg.dry_segments_to_abort:
                ran_dry = True
                pump.stop()
                res.message = (
                    f"flow stopped after segment {seg + 1}/{segments}: last "
                    f"{consecutive_dry} segments moved < "
                    f"{self.cfg.dry_ratio * 100:.0f}% of the commanded mass "
                    f"-- cartridge {tank_index + 1} ({name}) has run dry below its "
                    f"suction inlet. Remaining "
                    f"{sum(seg_steps[seg + 1:])} steps abandoned.")
                break

        res.steps_commanded = steps_commanded
        res.steps_executed = steps_done
        res.volume_by_steps_ml = pump.ml_for_steps(steps_done)

        weight_after = self._read_weight(tank_index)
        res.weight_after_g = weight_after
        res.weight_delta_g = weight_before - weight_after
        res.volume_by_weight_ml = res.weight_delta_g / density
        res.level_after_ml = self.cartridge_level_ml(tank_index)

        # -- the comparison
        res.noise_floor_pct = self._noise_floor_pct(tank_index, volume_ml, density)
        res.tolerance_pct = max(self.cfg.tolerance_pct, res.noise_floor_pct)
        res.fail_tolerance_pct = max(self.cfg.fail_tolerance_pct,
                                     res.noise_floor_pct * 2.0)
        reference = res.volume_by_steps_ml
        if reference > 0:
            res.deviation_pct = 100.0 * (res.volume_by_weight_ml - reference) / reference
        else:
            res.deviation_pct = 0.0 if res.volume_by_weight_ml <= 0 else 100.0

        dev = abs(res.deviation_pct)
        shortfall_pct = 100.0 * res.short_ml / volume_ml

        if ran_dry or (res.dry_segments > 0
                       and shortfall_pct > res.fail_tolerance_pct):
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.CARTRIDGE_EMPTY
            res.message = (res.message or "") + (
                f" Short-dosed by {res.short_ml:.0f} mL of {volume_ml:.0f} mL "
                f"({shortfall_pct:.1f}%). Job must not continue on this dose.")
        elif res.fault_code is FaultCode.PUMP_STALL:
            res.verdict = Verdict.FAILED
        elif dev > res.fail_tolerance_pct:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.DOSE_DEVIATION
            direction = "under" if res.deviation_pct < 0 else "over"
            res.message = (
                f"DOSE NOT PROVEN: step count says {res.volume_by_steps_ml:.1f} mL "
                f"but the load cell says {res.volume_by_weight_ml:.1f} mL "
                f"({res.weight_delta_g:.1f} g at {density:.3f} g/mL) -- "
                f"{dev:.1f}% {direction}-delivery, past the "
                f"{res.fail_tolerance_pct:.1f}% hard limit. Likely a blocked or worn "
                f"peristaltic tube on pump {tank_index + 1}, a mis-calibrated "
                f"pump_steps_per_ml, or a wrong density for {name}. "
                f"Stopping the job rather than spraying an unverified dose.")
        elif dev > res.tolerance_pct:
            res.verdict = Verdict.DEVIATION_WARNING
            res.fault_code = FaultCode.DOSE_DEVIATION
            res.message = (
                f"dose within the hard limit but outside +-{res.tolerance_pct:.1f}%: "
                f"steps {res.volume_by_steps_ml:.1f} mL vs weight "
                f"{res.volume_by_weight_ml:.1f} mL ({res.deviation_pct:+.1f}%). "
                f"Check tube {tank_index + 1} at the next service.")
        elif res.noise_floor_pct > self.cfg.tolerance_pct:
            # The two estimates agree, but only because the weight estimate cannot
            # resolve this dose any better than its own noise. Saying "Verified"
            # here would be a false claim, so it is reported as unproven.
            res.verdict = Verdict.DEVIATION_WARNING
            res.fault_code = FaultCode.BELOW_VERIFICATION_LIMIT
            res.message = (
                f"dose NOT weight-verifiable to +-{self.cfg.tolerance_pct:.1f}%: "
                f"{volume_ml:.0f} mL of {name} weighs only "
                f"{volume_ml * density:.0f} g, and the load cell resolves this "
                f"difference to no better than +-{res.noise_floor_pct:.1f}%. "
                f"Steps say {res.volume_by_steps_ml:.1f} mL, weight says "
                f"{res.volume_by_weight_ml:.1f} mL ({res.deviation_pct:+.2f}%), which "
                f"is consistent but unproven. Smallest provable dose from this "
                f"cartridge is ~{self.min_verifiable_ml(tank_index):.0f} mL.")
        else:
            res.verdict = Verdict.VERIFIED
            res.fault_code = FaultCode.NONE
            res.message = (f"verified both ways: steps {res.volume_by_steps_ml:.1f} mL, "
                           f"weight {res.volume_by_weight_ml:.1f} mL, "
                           f"{res.deviation_pct:+.2f}%")

        return self._finish_dispense(res, t0)

    def _finish_dispense(self, res: DispenseResult, t0: float) -> DispenseResult:
        res.finished_at = _utc_now_iso()
        res.duration_s = self.clock.now() - t0
        self._emit(res.to_log_dict())
        return res

    def dispense_chemical(self, chemical: str, volume_ml: float,
                          job_id: Optional[str] = None) -> DispenseResult:
        """Dispense by name; resolves the cartridge from the station loadout."""
        idx = self.tank_for(chemical)
        if idx is None:
            res = DispenseResult(
                tank_index=-1, chemical=chemical, requested_ml=float(volume_ml),
                verdict=Verdict.FAILED, fault_code=FaultCode.NO_CHEMICAL,
                job_id=job_id or self.job_id, station_id=self.station_id,
                message=(f"{chemical} is not loaded in any of the "
                         f"{self.hw.cartridge_count} cartridges "
                         f"(loaded: {sorted(self.loadout())})"),
            )
            res.finished_at = _utc_now_iso()
            self._emit(res.to_log_dict())
            return res
        return self.dispense(idx, volume_ml, job_id=job_id, chemical=chemical)

    # -- 2. water ------------------------------------------------------------ #
    def fill_water(self, litres: float, purpose: str = "mix",
                   job_id: Optional[str] = None) -> WaterFillResult:
        """Fill `litres` of clean water into the drone tank, verified two ways:
        the inline flow meter and the drone's own tank-level sensor."""
        t0 = self.clock.now()
        target_ml = float(litres) * 1000.0
        res = WaterFillResult(
            requested_ml=target_ml, purpose=purpose,
            pulses_per_litre=self.hw.flow_meter.pulses_per_litre,
            job_id=job_id or self.job_id, station_id=self.station_id,
            tolerance_pct=self.cfg.water_tolerance_pct,
        )
        if target_ml <= 0:
            res.verdict = Verdict.SKIPPED
            res.message = "zero water requested"
            return self._finish_fill(res, t0)

        dock = self.hw.dock
        if not dock.drone_present:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.NO_DRONE
            res.message = "no drone detected on the landing pad"
            return self._finish_fill(res, t0)

        if self.hw.water_level_l() * 1000.0 - target_ml < self.cfg.water_tank_min_l * 1000.0:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.WATER_SOURCE_DRY
            res.message = (f"station tank has {self.hw.water_level_l():.1f} L; "
                           f"refusing to draw {litres:.1f} L and leave less than "
                           f"{self.cfg.water_tank_min_l:.0f} L reserve")
            return self._finish_fill(res, t0)

        level_before = self._read_tank_level()
        res.tank_level_before_ml = level_before
        # Overflow guard. The level we read is noisy, so allow for the sensor's
        # own uncertainty before refusing a legitimately full 30 L load.
        level_noise = getattr(dock, "level_noise_ml", 100.0)
        overflow_allowance_ml = max(0.02 * dock.tank_capacity_ml, 4.0 * level_noise)
        if level_before + target_ml > dock.tank_capacity_ml + overflow_allowance_ml:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.TANK_OVERFLOW
            res.message = (f"drone tank already holds {level_before / 1000:.1f} L; "
                           f"{litres:.1f} L more would exceed its "
                           f"{dock.tank_capacity_ml / 1000:.0f} L capacity")
            return self._finish_fill(res, t0)

        if not dock.coupler_engaged():
            dock.engage_coupler()

        # closed loop on the flow meter, exactly as the real station does it
        self.hw.flow_meter.reset()
        pump = self.hw.water_pump
        pump.start()
        pumped_s = 0.0
        stalled_checks = 0
        last_pulses = 0
        while True:
            delivered = self.hw.flow_meter.millilitres()
            remaining = target_ml - delivered
            if remaining <= 0:
                break
            if pumped_s >= self.cfg.max_fill_seconds:
                res.fault_code = FaultCode.NO_FLOW
                res.message = (f"fill timed out after {pumped_s:.0f} s with "
                               f"{delivered / 1000:.2f} L of {litres:.2f} L")
                break
            lpm = max(0.5, pump.nominal_lpm)
            # Full bursts far from target, short bursts on the final approach --
            # the same taper a real fill station uses to avoid overshoot.
            seconds_to_go = (remaining / 1000.0) / lpm * 60.0
            burst = max(0.25, min(2.0 if seconds_to_go > 4.0 else 0.5, seconds_to_go))
            pump.run_for(burst)
            pumped_s += burst
            if self.hw.flow_meter.pulses == last_pulses:
                stalled_checks += 1
                if stalled_checks >= 3:
                    res.fault_code = FaultCode.NO_FLOW
                    res.message = (f"flow meter stopped counting at "
                                   f"{delivered / 1000:.2f} L -- water source dry, "
                                   f"valve shut or meter failed")
                    break
            else:
                stalled_checks = 0
            last_pulses = self.hw.flow_meter.pulses
        pump.stop()

        res.pump_seconds = pumped_s
        res.flow_pulses = self.hw.flow_meter.pulses
        res.flow_meter_ml = self.hw.flow_meter.millilitres()
        level_after = self._read_tank_level()
        res.tank_level_after_ml = level_after
        res.tank_delta_ml = level_after - level_before

        # noise floor from the drone's level sensor (two averaged reads)
        noise = getattr(dock, "level_noise_ml", 100.0)
        unc = self.cfg.noise_safety_factor * noise * math.sqrt(2.0 / 5.0)
        res.noise_floor_pct = (100.0 * self.cfg.noise_sigma * unc / target_ml
                               if target_ml else 0.0)
        res.tolerance_pct = max(self.cfg.water_tolerance_pct, res.noise_floor_pct)
        fail_tol = max(self.cfg.water_fail_tolerance_pct, res.noise_floor_pct * 2.0)

        if res.flow_meter_ml > 0:
            res.deviation_pct = (100.0 * (res.tank_delta_ml - res.flow_meter_ml)
                                 / res.flow_meter_ml)
        dev = abs(res.deviation_pct)

        if res.fault_code in (FaultCode.NO_FLOW,):
            res.verdict = Verdict.FAILED
        elif dev > fail_tol:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.FILL_DEVIATION
            res.message = (
                f"WATER FILL NOT PROVEN: flow meter counted "
                f"{res.flow_meter_ml / 1000:.2f} L but the drone tank level rose "
                f"{res.tank_delta_ml / 1000:.2f} L ({res.deviation_pct:+.1f}%). "
                f"Suspect a leak at the coupler, a stuck float sensor or a "
                f"mis-calibrated flow meter.")
        elif dev > res.tolerance_pct:
            res.verdict = Verdict.DEVIATION_WARNING
            res.fault_code = FaultCode.FILL_DEVIATION
            res.message = (f"water fill {res.deviation_pct:+.1f}% outside "
                           f"+-{res.tolerance_pct:.1f}% -- flow meter "
                           f"{res.flow_meter_ml / 1000:.2f} L vs tank level "
                           f"{res.tank_delta_ml / 1000:.2f} L")
        else:
            res.verdict = Verdict.VERIFIED
            res.message = (f"water verified: {res.flow_meter_ml / 1000:.2f} L by meter, "
                           f"{res.tank_delta_ml / 1000:.2f} L by tank level "
                           f"({res.deviation_pct:+.1f}%)")
        return self._finish_fill(res, t0)

    def _read_tank_level(self, samples: int = 5) -> float:
        total = 0.0
        for _ in range(samples):
            total += self.hw.dock.tank_level_ml()
            self.clock.sleep(0.2)
        return total / samples

    def _finish_fill(self, res: WaterFillResult, t0: float) -> WaterFillResult:
        res.finished_at = _utc_now_iso()
        res.duration_s = self.clock.now() - t0
        self._emit(res.to_log_dict())
        return res

    # -- 3. full mix ---------------------------------------------------------- #
    def prepare_mix(self, recipe: MixRecipe,
                    job_id: Optional[str] = None) -> MixResult:
        """Prepare one tank load: part water, every chemical verified, top-up water.

        Water goes in first (half the carrier volume) so the chemicals disperse
        instead of sitting as neat product in a dry tank -- standard tank-mix
        practice -- then the balance of the water tops it up and agitates it.

        If ANY single chemical fails verification the whole mix is aborted at that
        point: no further chemical is added, no top-up water is added, and the
        result is flagged for operator intervention. An unproven dose never flies.
        """
        t0 = self.clock.now()
        jid = job_id or recipe.job_id or self.job_id
        res = MixResult(recipe=recipe, job_id=jid, station_id=self.station_id)

        total_ml = recipe.total_volume_ml
        if total_ml > self.hw.dock.tank_capacity_ml + 1e-6:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.TANK_OVERFLOW
            res.message = (
                f"recipe needs {total_ml / 1000:.1f} L but the drone tank holds "
                f"{self.hw.dock.tank_capacity_ml / 1000:.0f} L -- split the job with "
                f"plan_loads() first")
            res.finished_at = _utc_now_iso()
            return res

        try:
            doses = recipe.chemical_doses(self.registry)
        except UnknownChemical as exc:
            res.verdict = Verdict.FAILED
            res.fault_code = FaultCode.UNKNOWN_DENSITY
            res.message = str(exc)
            res.finished_at = _utc_now_iso()
            return res

        chem_ml = sum(ml for _, ml in doses)
        water_ml = max(0.0, total_ml - chem_ml)
        pre_water_ml = water_ml * self.cfg.pre_water_fraction

        # -- pre-flight: is every chemical even loaded, and is there enough?
        for item, ml in doses:
            idx = self.tank_for(item.name)
            if idx is None:
                res.verdict = Verdict.FAILED
                res.fault_code = FaultCode.NO_CHEMICAL
                res.aborted_at = item.name
                res.message = (f"{item.name} is not loaded in any cartridge "
                               f"(loaded: {sorted(self.loadout())})")
                res.finished_at = _utc_now_iso()
                res.duration_s = self.clock.now() - t0
                return res

        # -- stage 1: part water
        if pre_water_ml > 0:
            fill = self.fill_water(pre_water_ml / 1000.0, purpose="mix", job_id=jid)
            res.water_fills.append(fill)
            if not fill.ok:
                res.verdict = Verdict.FAILED
                res.fault_code = fill.fault_code
                res.aborted_at = "Water"
                res.message = f"water stage failed: {fill.message}"
                res.requires_operator_intervention = True
                res.finished_at = _utc_now_iso()
                res.duration_s = self.clock.now() - t0
                return res

        # -- stage 2: chemicals, each verified two ways
        for item, ml in doses:
            if ml <= 0:
                continue
            idx = self.tank_for(item.name)
            assert idx is not None  # checked in pre-flight
            d = self.dispense(idx, ml, job_id=jid, chemical=item.name)
            res.dispenses.append(d)
            if d.verdict is Verdict.FAILED:
                res.verdict = Verdict.FAILED
                res.fault_code = d.fault_code
                res.aborted_at = item.name
                res.requires_operator_intervention = True
                res.message = (
                    f"MIX ABORTED at {item.name} (cartridge {idx + 1}): {d.message} "
                    f"Partial mix of {res.tank_ml_total / 1000:.1f} L is in the drone "
                    f"tank and must be drained/disposed of by the operator before "
                    f"this job is retried.")
                res.finished_at = _utc_now_iso()
                res.duration_s = self.clock.now() - t0
                return res

        # -- stage 3: top up water to the final volume.
        # A real station tops up TO A LEVEL, not BY A VOLUME: small errors in the
        # earlier fill and in the chemical volumes accumulate, and a tank filled to
        # 100.0% of nominal capacity will overflow on the last litre. So clip the
        # top-up to the room the level sensor says is actually left.
        top_up_ml = water_ml - pre_water_ml
        if top_up_ml > 0:
            level_now = self._read_tank_level()
            room_ml = (self.hw.dock.tank_capacity_ml - self.cfg.tank_headroom_ml
                       - level_now)
            if room_ml < top_up_ml:
                clipped = top_up_ml - max(0.0, room_ml)
                top_up_ml = max(0.0, room_ml)
                res.message = (
                    f"top-up clipped by {clipped:.0f} mL: tank measured "
                    f"{level_now / 1000:.2f} L with "
                    f"{self.hw.dock.tank_capacity_ml / 1000:.0f} L capacity and "
                    f"{self.cfg.tank_headroom_ml:.0f} mL headroom. ")
                # a big clip means the load is materially under the plan
                if clipped > 0.05 * water_ml:
                    res.verdict = Verdict.DEVIATION_WARNING
        if top_up_ml > 0:
            fill = self.fill_water(top_up_ml / 1000.0, purpose="topup", job_id=jid)
            res.water_fills.append(fill)
            if not fill.ok:
                res.verdict = Verdict.FAILED
                res.fault_code = fill.fault_code
                res.aborted_at = "Water (top-up)"
                res.message = f"water top-up failed: {fill.message}"
                res.requires_operator_intervention = True
                res.finished_at = _utc_now_iso()
                res.duration_s = self.clock.now() - t0
                return res

        warns = res.warnings()
        clipped_note = res.message if res.verdict is Verdict.DEVIATION_WARNING else ""
        res.verdict = (Verdict.DEVIATION_WARNING
                       if (warns or clipped_note) else Verdict.VERIFIED)
        res.message = clipped_note + (
            f"mix ready: {res.chemical_ml_total:.0f} mL chemical + "
            f"{res.water_ml_total / 1000:.2f} L water = "
            f"{res.tank_ml_total / 1000:.2f} L for {recipe.area_acres:.2f} acres"
            + (f"; {len(warns)} dose(s) outside the warn band" if warns else ""))
        res.finished_at = _utc_now_iso()
        res.duration_s = self.clock.now() - t0
        return res

    # -- 4. refill for the remaining area ------------------------------------- #
    def prepare_refill(self, recipe: MixRecipe, remaining_acres: float,
                       job_id: Optional[str] = None) -> MixResult:
        """Dispense only what the still-unsprayed area needs (SPEC section 3).

        Never loads more than one tankful; if the remainder is bigger than one
        load the drone simply comes back again.
        """
        partial = remaining_area_recipe(
            recipe, remaining_acres,
            tank_capacity_l=self.hw.dock.tank_capacity_ml / 1000.0)
        return self.prepare_mix(partial, job_id=job_id)

    def refill_plan(self, recipe: MixRecipe, remaining_acres: float
                    ) -> Dict[str, Any]:
        """What a refill for `remaining_acres` would dispense -- no hardware action.
        Used by the controller/telemetry to publish the plan before acting."""
        partial = remaining_area_recipe(
            recipe, remaining_acres,
            tank_capacity_l=self.hw.dock.tank_capacity_ml / 1000.0)
        doses = partial.chemical_doses(self.registry)
        return {
            "area_acres": round(partial.area_acres, 4),
            "total_volume_l": round(partial.total_volume_ml / 1000.0, 3),
            "water_l": round(partial.water_volume_ml(self.registry) / 1000.0, 3),
            "chemicals": [{"name": i.name, "ml": round(ml, 1),
                           "tank": self.tank_for(i.name)} for i, ml in doses],
            "cost_inr": round(partial.cost_inr(self.registry), 2),
        }

    # -- 5. flush ------------------------------------------------------------- #
    def flush_cycle(self, litres: Optional[float] = None,
                    job_id: Optional[str] = None) -> WaterFillResult:
        """Load clean water for the drone's post-job tank cleaning.

        The station only loads the water and says so; the drone runs its own nozzle
        pump to push it through the boom and reports cleaning_complete.
        """
        amount = self.cfg.flush_litres if litres is None else float(litres)
        return self.fill_water(amount, purpose="flush", job_id=job_id)

    # -- 6. status ------------------------------------------------------------ #
    def cartridge_status(self) -> List[Dict[str, Any]]:
        """Per-cartridge view used by telemetry and the operator app."""
        out: List[Dict[str, Any]] = []
        for i in range(self.hw.cartridge_count):
            name = self.hw.cartridge_chemical(i)
            lc = self.hw.load_cells[i]
            grams = lc.read_average(samples=4, settle_s=0.0)
            level_ml = self.cartridge_level_ml(i)
            chem = self.registry.get(name) if name and self.registry.has(name) else None
            out.append({
                "tank_index": i,
                "tank_label": f"T{i + 1}",
                "chemical": name,
                "density_kg_per_l": chem.density_kg_per_l if chem else None,
                "density_verified": chem.density_verified if chem else None,
                "weight_g": round(grams, 1),
                "level_ml": round(level_ml, 1),
                "level_l": round(level_ml / 1000.0, 2),
                "usable_ml": round(max(0.0, level_ml - self.cfg.stock_reserve_ml), 1),
                "pump_total_steps": self.hw.pumps[i].total_steps,
                "pump_steps_per_ml": self.hw.pumps[i].steps_per_ml,
                "pump_running": self.hw.pumps[i].is_running,
                "load_cell_stable": lc.is_stable,
            })
        return out

    def can_serve(self, recipe: MixRecipe) -> Tuple[bool, List[str]]:
        """Pre-flight for the operator app: can this station fill this recipe now?"""
        problems: List[str] = []
        try:
            doses = recipe.chemical_doses(self.registry)
        except UnknownChemical as exc:
            return False, [str(exc)]
        for item, ml in doses:
            idx = self.tank_for(item.name)
            if idx is None:
                problems.append(f"{item.name}: not loaded in any cartridge")
                continue
            level = self.cartridge_level_ml(idx)
            if level - self.cfg.stock_reserve_ml < ml:
                problems.append(
                    f"{item.name}: cartridge {idx + 1} has ~{level:.0f} mL, "
                    f"needs {ml:.0f} mL")
            floor = self.min_verifiable_ml(idx)
            if 0 < ml < floor:
                problems.append(
                    f"{item.name}: {ml:.0f} mL is below the ~{floor:.0f} mL that the "
                    f"load cell can prove to +-{self.cfg.tolerance_pct:.0f}% -- the "
                    f"dose will be dispensed but flagged unverified (spray a larger "
                    f"area per load, or fit a finer load cell)")
        water_needed_l = recipe.water_volume_ml(self.registry) / 1000.0
        if self.hw.water_level_l() - water_needed_l < self.cfg.water_tank_min_l:
            problems.append(
                f"water: {self.hw.water_level_l():.0f} L available, needs "
                f"{water_needed_l:.1f} L plus {self.cfg.water_tank_min_l:.0f} L reserve")
        if recipe.total_volume_ml > self.hw.dock.tank_capacity_ml + 1e-6:
            problems.append(
                f"recipe is {recipe.total_volume_ml / 1000:.1f} L, tank is "
                f"{self.hw.dock.tank_capacity_ml / 1000:.0f} L -- split into loads")
        return (not problems), problems


if __name__ == "__main__":  # pragma: no cover - manual demo
    try:
        from .hardware import PumpFault, SimClock, build_simulated_station
    except ImportError:
        from hardware import PumpFault, SimClock, build_simulated_station  # type: ignore

    clock = SimClock()
    hw = build_simulated_station(clock=clock)
    disp = Dispenser(hw, station_id="DEMO-01")

    print("=== normal dispense, 500 mL glyphosate ===")
    print(disp.dispense(0, 500.0).summary())

    print("\n=== same pump with a 15% blocked tube ===")
    hw.pumps[0].set_fault(PumpFault.PARTIAL_BLOCKAGE, 0.15)
    bad = disp.dispense(0, 500.0)
    print(bad.summary())
    print("  ->", bad.message)
    hw.pumps[0].clear_fault()

    hw.dock.drain_tank()          # a real drone arrives with an empty tank
    print("\n=== 3-acre mix, 3 chemicals ===")
    recipe = MixRecipe(area_acres=3.0, spray_rate_l_per_acre=10.0, chemicals=[
        RecipeItem("Glyphosate 41% SL"),
        RecipeItem("Imidacloprid 17.8% SL"),
        RecipeItem("Mancozeb 75% WP"),
    ], job_id="DEMO-JOB")
    mix = disp.prepare_mix(recipe)
    print(mix.summary())
    print(f"\nvirtual clock: {clock.now() / 60:.1f} minutes of station time")
