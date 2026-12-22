"""Hardware abstraction layer for the HecTerra base station.

Two layers live in this file:

1. **Interfaces** (`PeristalticPump`, `LoadCell`, `WaterPump`, `FlowMeter`,
   `BatteryCharger`, `RoofActuator`, `DroneDock`) -- the contract every real
   driver must implement. Nothing above this layer (dispenser, controller,
   telemetry) knows whether it is talking to silicon or to the simulator.

2. **Simulated implementations** -- physically honest models used for development
   on a machine with no GPIO. They are deliberately *not* generous: the pump can be
   told to behave like a partially blocked or worn peristaltic tube, the load cell
   has noise, bounded thermal drift and a settling time, the flow meter miscounts a
   little. The point of the simulator is to prove the two-factor dose verification
   actually catches faults, so the faults have to be real in the model.

Key honesty rule in the simulator: **a pump never reports how much it actually
moved.** Real stepper drivers only know how many step pulses they emitted. The true
volume is only observable through the load cell, exactly as on the real machine.
That is what makes the verification logic meaningful rather than circular.

Where the real drivers go: see the clearly marked section at the bottom of this
file (`Hx711LoadCell`, `GpioStepperPump`, ...). They subclass the same interfaces
and are drop-in replacements -- `build_station()` is the only place that chooses.

Units: millilitres, grams, litres, seconds, volts, amperes, degrees Celsius.
"""

from __future__ import annotations

import abc
import random
import time
from dataclasses import dataclass
from enum import Enum
from typing import Dict, List, Optional, Sequence

try:  # package import (normal) / flat import (python station/hardware.py)
    from .chemicals import Chemical, ChemicalRegistry
except ImportError:  # pragma: no cover - convenience for standalone runs
    from chemicals import Chemical, ChemicalRegistry  # type: ignore

__all__ = [
    "Clock", "RealClock", "SimClock",
    "PeristalticPump", "LoadCell", "WaterPump", "FlowMeter",
    "BatteryCharger", "RoofActuator", "DroneDock", "StationHardware",
    "PumpFault", "RoofPosition", "ChargerSlotStatus",
    "SimulatedCartridge", "SimulatedPeristalticPump", "SimulatedLoadCell",
    "SimulatedWaterTank", "SimulatedWaterPump", "SimulatedFlowMeter",
    "SimulatedBatteryCharger", "SimulatedRoofActuator", "SimulatedDroneDock",
    "SimulatedStationHardware", "build_simulated_station",
    "STATION_GEOMETRY", "CARTRIDGE_COUNT", "CARTRIDGE_CAPACITY_L",
    "WATER_TANK_CAPACITY_L", "CHARGER_SLOTS", "DRONE_TANK_CAPACITY_L",
]

# --------------------------------------------------------------------------- #
# Physical constants, measured from the customer's SolidWorks STEP model
# (SPEC.md section 2). Overall station 2100 x 2285 x 1827 mm, Y up.
# --------------------------------------------------------------------------- #
CARTRIDGE_COUNT = 8
CARTRIDGE_CAPACITY_L = 43.7          # 519 x 1028 x 321 mm each
WATER_TANK_CAPACITY_L = 1053.0       # 1375 x 610 x 1325 mm
AUX_MODULE_CAPACITY_L = 58.8         # pump manifold + cleaning water reserve
CHARGER_SLOTS = 3                    # 305 x 400 x 127 mm each
DRONE_TANK_CAPACITY_L = 30.0

#: Cartridge centre positions in millimetres in the station frame (X, Y, Z),
#: tanks 1-4 on the right at X=+533.4, tanks 5-8 mirrored at X=-533.4.
CARTRIDGE_CENTRES_MM: List[Dict[str, float]] = [
    {"x": +533.4, "y": 1335.0, "z": z} for z in (489.0, 166.0, -157.0, -480.0)
] + [
    {"x": -533.4, "y": 1335.0, "z": z} for z in (489.0, 166.0, -157.0, -480.0)
]

STATION_GEOMETRY: Dict[str, object] = {
    "overall_mm": {"x": 2100.0, "y": 2285.0, "z": 1827.0},
    "platform_mm": {"x": 1400.0, "y": 1524.0, "z": 1400.0},
    "water_tank_mm": {"x": 1375.0, "y": 610.0, "z": 1325.0},
    "water_tank_litres": WATER_TANK_CAPACITY_L,
    "cartridge_mm": {"x": 519.0, "y": 1028.0, "z": 321.0},
    "cartridge_litres": CARTRIDGE_CAPACITY_L,
    "cartridge_count": CARTRIDGE_COUNT,
    "cartridge_centres_mm": CARTRIDGE_CENTRES_MM,
    "charger_slot_mm": {"x": 305.0, "y": 400.0, "z": 127.0},
    "charger_slots": CHARGER_SLOTS,
    "roof_half_mm": {"x": 1050.0, "y": 796.0, "z": 1800.0},
    "pump_module_mm": {"x": 659.0, "y": 597.0, "z": 549.0},
    "pump_module_litres": AUX_MODULE_CAPACITY_L,
}


# =========================================================================== #
# Clock -- injected so the simulator can run thousands of dispenses instantly
# while the real station uses wall-clock time. Real drivers get RealClock.
# =========================================================================== #
class Clock(abc.ABC):
    @abc.abstractmethod
    def now(self) -> float:
        """Monotonic seconds."""

    @abc.abstractmethod
    def sleep(self, seconds: float) -> None:
        """Block (or virtually advance) for `seconds`."""


class RealClock(Clock):
    """Wall clock. Used on the real station."""

    def now(self) -> float:
        return time.monotonic()

    def sleep(self, seconds: float) -> None:
        if seconds > 0:
            time.sleep(seconds)


class SimClock(Clock):
    """Virtual clock: `sleep` advances time without waiting.

    Lets a 90-second dispense, or 200 of them, execute in microseconds while the
    physics (pump run time, load-cell settling, charge curves, drift) still sees
    the correct elapsed time.
    """

    def __init__(self, start: float = 0.0, real_time_factor: float = 0.0) -> None:
        self._t = float(start)
        self.real_time_factor = float(real_time_factor)  # >0 to also sleep a bit

    def now(self) -> float:
        return self._t

    def sleep(self, seconds: float) -> None:
        if seconds > 0:
            self._t += seconds
            if self.real_time_factor > 0:
                time.sleep(seconds * self.real_time_factor)


# =========================================================================== #
# Interfaces -- the contract for real drivers
# =========================================================================== #
class PumpFault(str, Enum):
    """Fault injection modes for the simulated peristaltic pump."""

    NONE = "none"
    PARTIAL_BLOCKAGE = "partial_blockage"   # kinked/clogged tube: moves less per step
    WORN_TUBE = "worn_tube"                 # flattened tube: slips, erratic + low
    AIR_LOCK = "air_lock"                   # primed with air: moves almost nothing
    STALL = "stall"                         # driver stalls, steps not executed


class RoofPosition(str, Enum):
    CLOSED = "closed"
    OPENING = "opening"
    OPEN = "open"
    CLOSING = "closing"
    FAULT = "fault"


class PeristalticPump(abc.ABC):
    """One chemical cartridge's dosing pump (stepper-driven peristaltic head).

    Volume estimate #1 of the two-factor check comes from here:
        volume_ml = steps_executed / steps_per_ml

    A driver MUST NOT report the real delivered volume -- it cannot know it.
    """

    index: int
    steps_per_ml: float

    @abc.abstractmethod
    def run_steps(self, steps: int, step_rate_hz: Optional[float] = None) -> int:
        """Emit `steps` step pulses. Returns the number of pulses actually emitted
        (< steps only on a driver stall / abort)."""

    @abc.abstractmethod
    def stop(self) -> None:
        """Immediately de-energise the stepper."""

    @property
    @abc.abstractmethod
    def is_running(self) -> bool:
        ...

    @property
    @abc.abstractmethod
    def total_steps(self) -> int:
        """Lifetime step counter -- used for tube-wear maintenance scheduling."""

    def steps_for_ml(self, millilitres: float) -> int:
        return int(round(millilitres * self.steps_per_ml))

    def ml_for_steps(self, steps: int) -> float:
        return steps / self.steps_per_ml


class LoadCell(abc.ABC):
    """Load cell under one cartridge (HX711 24-bit ADC on the real station).

    Volume estimate #2 of the two-factor check comes from here:
        volume_ml = (weight_before_g - weight_after_g) / density_g_per_ml

    Range note: a full 43.7 L cartridge of Sulphur 80% WDG (1.45 kg/L) weighs
    ~63 kg of product plus ~2.4 kg of cartridge, so these must be 100 kg cells,
    not the 50 kg cells usually paired with an HX711 in hobby projects.
    """

    index: int
    nominal_noise_g: float   # 1-sigma single-sample noise, for the noise floor calc

    @abc.abstractmethod
    def read_grams(self) -> float:
        """One instantaneous (noisy) reading, in grams."""

    @abc.abstractmethod
    def read_average(self, samples: int = 10,
                     settle_s: Optional[float] = None) -> float:
        """Settle, then return the mean of `samples` readings. This is what the
        dispenser uses -- averaging is what keeps load-cell noise from faking a
        dose deviation."""

    @abc.abstractmethod
    def tare(self, samples: int = 20) -> float:
        """Zero the cell against the current load. Returns the offset applied."""

    @property
    @abc.abstractmethod
    def is_stable(self) -> bool:
        """True when consecutive readings agree within the stability band."""


class WaterPump(abc.ABC):
    """Main water pump: 1053 L tank -> drone's 30 L tank, and flush water."""

    @abc.abstractmethod
    def start(self) -> None: ...

    @abc.abstractmethod
    def stop(self) -> None: ...

    @abc.abstractmethod
    def run_for(self, seconds: float) -> None:
        """Run the pump for a period (blocking on the injected clock)."""

    @property
    @abc.abstractmethod
    def is_running(self) -> bool: ...

    @property
    @abc.abstractmethod
    def nominal_lpm(self) -> float:
        """Nominal flow in litres per minute."""


class FlowMeter(abc.ABC):
    """Inline pulse flow meter on the water line (e.g. YF-S201, 450 pulses/L)."""

    pulses_per_litre: float

    @abc.abstractmethod
    def reset(self) -> None: ...

    @property
    @abc.abstractmethod
    def pulses(self) -> int: ...

    def litres(self) -> float:
        return self.pulses / self.pulses_per_litre

    def millilitres(self) -> float:
        return self.litres() * 1000.0


@dataclass
class ChargerSlotStatus:
    slot: int
    occupied: bool
    charging: bool
    voltage_v: float
    current_a: float
    percentage: float
    temperature_c: float
    battery_id: Optional[str] = None
    fault: Optional[str] = None

    def as_dict(self) -> Dict[str, object]:
        return {
            "slot": self.slot, "occupied": self.occupied, "charging": self.charging,
            "voltage_v": round(self.voltage_v, 2), "current_a": round(self.current_a, 2),
            "percentage": round(self.percentage, 1),
            "temperature_c": round(self.temperature_c, 1),
            "battery_id": self.battery_id, "fault": self.fault,
        }


class BatteryCharger(abc.ABC):
    """The 3 battery charging slots in the station."""

    slots: int

    @abc.abstractmethod
    def status(self, slot: int) -> ChargerSlotStatus: ...

    @abc.abstractmethod
    def all_status(self) -> List[ChargerSlotStatus]: ...

    @abc.abstractmethod
    def start_charge(self, slot: int) -> None: ...

    @abc.abstractmethod
    def stop_charge(self, slot: int) -> None: ...

    def ready_slots(self, min_pct: float = 95.0) -> List[int]:
        return [s.slot for s in self.all_status()
                if s.occupied and s.percentage >= min_pct]


class RoofActuator(abc.ABC):
    """The two roof halves over the landing pad (linear actuators)."""

    @abc.abstractmethod
    def open(self, block: bool = True) -> RoofPosition: ...

    @abc.abstractmethod
    def close(self, block: bool = True) -> RoofPosition: ...

    @property
    @abc.abstractmethod
    def position(self) -> RoofPosition: ...

    @property
    @abc.abstractmethod
    def travel(self) -> float:
        """0.0 fully closed .. 1.0 fully open."""


class DroneDock(abc.ABC):
    """The landing platform: drone presence, tank-level telemetry, fill coupler."""

    tank_capacity_ml: float
    level_noise_ml: float    # 1-sigma of the drone tank-level sensor, for the
                             # water-fill noise floor. Measure it on the real FC.

    @property
    @abc.abstractmethod
    def drone_present(self) -> bool: ...

    @abc.abstractmethod
    def tank_level_ml(self) -> float:
        """Drone's spray-tank level as the station observes it (own sensor noise).
        Cross-checks the water fill independently of the flow meter."""

    @abc.abstractmethod
    def coupler_engaged(self) -> bool: ...

    @abc.abstractmethod
    def engage_coupler(self) -> bool: ...

    @abc.abstractmethod
    def release_coupler(self) -> None: ...

    @abc.abstractmethod
    def accept_ml(self, millilitres: float) -> float:
        """Push liquid into the drone tank. Returns what actually fitted."""


class StationHardware(abc.ABC):
    """Everything the dispenser/controller/telemetry need, in one place.

    `build_station()` picks the simulated or the real set; no other module cares.
    """

    pumps: Sequence[PeristalticPump]
    load_cells: Sequence[LoadCell]
    water_pump: WaterPump
    flow_meter: FlowMeter
    charger: BatteryCharger
    roof: RoofActuator
    dock: DroneDock
    clock: Clock

    @abc.abstractmethod
    def cartridge_chemical(self, index: int) -> Optional[str]:
        """Name of the chemical loaded in cartridge `index` (0-based), or None."""

    @abc.abstractmethod
    def water_level_l(self) -> float: ...

    @property
    def cartridge_count(self) -> int:
        return len(self.pumps)

    def validate(self) -> None:
        if len(self.pumps) != len(self.load_cells):
            raise ValueError("every cartridge needs a pump AND a load cell")


# =========================================================================== #
# Simulated implementations
# =========================================================================== #
@dataclass
class SimulatedCartridge:
    """Physical state of one 43.7 L chemical cartridge.

    `dead_volume_ml` is liquid below the suction inlet that the peristaltic pump
    physically cannot reach. The station cannot measure it -- the load cell sees
    total mass -- which is exactly how a cartridge can read "enough left" and still
    run dry mid-dispense. That failure mode is real and is test case 7.
    """

    index: int
    chemical: Optional[Chemical] = None
    volume_ml: float = 0.0
    capacity_ml: float = CARTRIDGE_CAPACITY_L * 1000.0
    empty_weight_g: float = 2400.0      # dry cartridge + fittings on the load cell
    dead_volume_ml: float = 120.0       # unreachable below the suction inlet

    @property
    def density_g_per_ml(self) -> float:
        return self.chemical.density_g_per_ml if self.chemical else 1.0

    @property
    def usable_ml(self) -> float:
        return max(0.0, self.volume_ml - self.dead_volume_ml)

    @property
    def true_weight_g(self) -> float:
        """Noise-free mass on the load cell -- the simulator's ground truth."""
        return self.empty_weight_g + self.volume_ml * self.density_g_per_ml

    @property
    def level_pct(self) -> float:
        return 100.0 * self.volume_ml / self.capacity_ml if self.capacity_ml else 0.0

    def withdraw(self, millilitres: float) -> float:
        """Remove liquid. Returns what was actually available (runs dry honestly)."""
        taken = max(0.0, min(millilitres, self.usable_ml))
        self.volume_ml -= taken
        return taken

    def refill(self, millilitres: float) -> float:
        added = max(0.0, min(millilitres, self.capacity_ml - self.volume_ml))
        self.volume_ml += added
        return added

    def fill_with(self, chemical: Chemical, millilitres: float) -> None:
        self.chemical = chemical
        self.volume_ml = min(millilitres, self.capacity_ml)


class SimulatedPeristalticPump(PeristalticPump):
    """Stepper-driven peristaltic pump with realistic per-step delivery error.

    Delivery model per call:
        ideal_ml  = steps / steps_per_ml
        actual_ml = ideal_ml * fault_factor * (1 + N(0, delivery_error_sd))
    then clipped by what the cartridge can actually supply.

    Fault factors:
        PARTIAL_BLOCKAGE -> (1 - severity), tight variance (steady under-delivery)
        WORN_TUBE        -> (1 - severity) with 3x the variance (slipping rollers)
        AIR_LOCK         -> ~0.03 (pumping air)
        STALL            -> steps are not emitted at all
    """

    def __init__(
        self,
        index: int,
        cartridge: SimulatedCartridge,
        sink: Optional["SimulatedDroneDock"] = None,
        steps_per_ml: float = 200.0,     # SPEC nominal calibration
        max_step_rate_hz: float = 2400.0,
        delivery_error_sd: float = 0.008,  # 0.8% 1-sigma head-to-head repeatability
        rng: Optional[random.Random] = None,
        clock: Optional[Clock] = None,
    ) -> None:
        self.index = index
        self.cartridge = cartridge
        self.sink = sink
        self.steps_per_ml = float(steps_per_ml)
        self.max_step_rate_hz = float(max_step_rate_hz)
        self.delivery_error_sd = float(delivery_error_sd)
        self._rng = rng or random.Random(1000 + index)
        self._clock = clock or SimClock()
        self._running = False
        self._total_steps = 0
        self.fault = PumpFault.NONE
        self.fault_severity = 0.0
        #: True delivered volume since the last reset. SIMULATOR BOOKKEEPING ONLY --
        #: nothing above the HAL may read this; the real pump has no such number.
        self._truth_delivered_ml = 0.0

    # -- fault injection (simulator-only API) ------------------------------- #
    def set_fault(self, fault: PumpFault, severity: float = 0.15) -> None:
        """e.g. set_fault(PumpFault.PARTIAL_BLOCKAGE, 0.15) -> delivers 85%."""
        self.fault = PumpFault(fault)
        self.fault_severity = max(0.0, min(1.0, float(severity)))

    def clear_fault(self) -> None:
        self.fault = PumpFault.NONE
        self.fault_severity = 0.0

    def _fault_factor(self) -> tuple[float, float]:
        """Returns (mean delivery factor, variance multiplier)."""
        if self.fault is PumpFault.PARTIAL_BLOCKAGE:
            return 1.0 - self.fault_severity, 1.2
        if self.fault is PumpFault.WORN_TUBE:
            return 1.0 - self.fault_severity, 3.0
        if self.fault is PumpFault.AIR_LOCK:
            return 0.03, 2.0
        return 1.0, 1.0

    # -- PeristalticPump ---------------------------------------------------- #
    def run_steps(self, steps: int, step_rate_hz: Optional[float] = None) -> int:
        steps = int(max(0, steps))
        if steps == 0:
            return 0
        if self.fault is PumpFault.STALL:
            self._running = False
            return 0

        rate = min(float(step_rate_hz or self.max_step_rate_hz), self.max_step_rate_hz)
        self._running = True

        factor, var_mult = self._fault_factor()
        ideal_ml = steps / self.steps_per_ml
        err = self._rng.gauss(0.0, self.delivery_error_sd * var_mult)
        wanted_ml = max(0.0, ideal_ml * factor * (1.0 + err))

        # Physical transfer, chunked so an observer reading weight mid-run sees it
        # fall progressively rather than in one jump.
        chunks = 4
        moved = 0.0
        for _ in range(chunks):
            got = self.cartridge.withdraw(wanted_ml / chunks)
            if self.sink is not None:
                got = self.sink.accept_ml(got)
            moved += got
            self._clock.sleep((steps / chunks) / rate)

        self._truth_delivered_ml += moved
        self._total_steps += steps
        self._running = False
        return steps

    def stop(self) -> None:
        self._running = False

    @property
    def is_running(self) -> bool:
        return self._running

    @property
    def total_steps(self) -> int:
        return self._total_steps

    def reset_truth(self) -> None:
        self._truth_delivered_ml = 0.0


class SimulatedLoadCell(LoadCell):
    """HX711 + 50 kg bar cell under a cartridge.

    Models: gaussian sample noise (default 1.0 g 1-sigma, i.e. roughly the +-2 g
    band quoted for an HX711 at 10 SPS with a 50 kg cell), a bounded thermal drift
    random walk, a settling time after the liquid surface moves, and a stability
    band like a real scale's "stable" annunciator.
    """

    def __init__(
        self,
        index: int,
        cartridge: SimulatedCartridge,
        noise_sd_g: float = 1.0,
        drift_step_g: float = 0.02,
        max_drift_g: float = 5.0,
        settle_s: float = 0.8,
        sample_interval_s: float = 0.1,    # HX711 at 10 SPS
        stability_band_g: float = 1.5,
        rng: Optional[random.Random] = None,
        clock: Optional[Clock] = None,
    ) -> None:
        self.index = index
        self.cartridge = cartridge
        self.nominal_noise_g = float(noise_sd_g)
        self.drift_step_g = float(drift_step_g)
        self.max_drift_g = float(max_drift_g)
        self.settle_s = float(settle_s)
        self.sample_interval_s = float(sample_interval_s)
        self.stability_band_g = float(stability_band_g)
        self._rng = rng or random.Random(2000 + index)
        self._clock = clock or SimClock()
        self._offset_g = 0.0
        self._drift_g = 0.0
        self._last_readings: List[float] = []

    def _raw(self) -> float:
        # bounded thermal-drift random walk
        self._drift_g += self._rng.gauss(0.0, self.drift_step_g)
        self._drift_g = max(-self.max_drift_g, min(self.max_drift_g, self._drift_g))
        value = (self.cartridge.true_weight_g
                 + self._drift_g
                 + self._rng.gauss(0.0, self.nominal_noise_g)
                 - self._offset_g)
        self._last_readings.append(value)
        if len(self._last_readings) > 8:
            self._last_readings.pop(0)
        return value

    def read_grams(self) -> float:
        self._clock.sleep(self.sample_interval_s)
        return self._raw()

    def read_average(self, samples: int = 10,
                     settle_s: Optional[float] = None) -> float:
        wait = self.settle_s if settle_s is None else float(settle_s)
        if wait > 0:
            self._clock.sleep(wait)
        samples = max(1, int(samples))
        total = 0.0
        for _ in range(samples):
            self._clock.sleep(self.sample_interval_s)
            total += self._raw()
        return total / samples

    def tare(self, samples: int = 20) -> float:
        self._offset_g = 0.0
        self._offset_g = self.read_average(samples, settle_s=self.settle_s)
        return self._offset_g

    @property
    def is_stable(self) -> bool:
        if len(self._last_readings) < 3:
            return False
        window = self._last_readings[-3:]
        return (max(window) - min(window)) <= self.stability_band_g


@dataclass
class SimulatedWaterTank:
    """The 1053 L clean-water tank."""

    volume_ml: float = WATER_TANK_CAPACITY_L * 1000.0
    capacity_ml: float = WATER_TANK_CAPACITY_L * 1000.0

    @property
    def level_pct(self) -> float:
        return 100.0 * self.volume_ml / self.capacity_ml if self.capacity_ml else 0.0

    def withdraw(self, millilitres: float) -> float:
        taken = max(0.0, min(millilitres, self.volume_ml))
        self.volume_ml -= taken
        return taken

    def refill(self, millilitres: float) -> float:
        added = max(0.0, min(millilitres, self.capacity_ml - self.volume_ml))
        self.volume_ml += added
        return added


class SimulatedWaterPump(WaterPump):
    """Main water pump. Flow varies a little with head and voltage."""

    def __init__(
        self,
        tank: SimulatedWaterTank,
        sink: Optional["SimulatedDroneDock"] = None,
        flow_lpm: float = 12.0,
        flow_error_sd: float = 0.02,
        flow_meter: Optional["SimulatedFlowMeter"] = None,
        rng: Optional[random.Random] = None,
        clock: Optional[Clock] = None,
        prime_s: float = 1.2,
    ) -> None:
        self.tank = tank
        self.sink = sink
        self._flow_lpm = float(flow_lpm)
        self.flow_error_sd = float(flow_error_sd)
        self.flow_meter = flow_meter
        self._rng = rng or random.Random(3001)
        self._clock = clock or SimClock()
        self.prime_s = float(prime_s)
        self._running = False
        self._dry = False

    def start(self) -> None:
        self._running = True
        self._clock.sleep(self.prime_s)

    def stop(self) -> None:
        self._running = False

    def run_for(self, seconds: float) -> None:
        """Move water for `seconds`, updating tank, sink and flow meter."""
        if seconds <= 0:
            return
        if not self._running:
            self.start()
        effective_lpm = self._flow_lpm * (1.0 + self._rng.gauss(0.0, self.flow_error_sd))
        effective_lpm = max(0.0, effective_lpm)
        wanted_ml = effective_lpm * 1000.0 * (seconds / 60.0)

        chunks = 5
        for _ in range(chunks):
            got = self.tank.withdraw(wanted_ml / chunks)
            if got < (wanted_ml / chunks) - 1e-9:
                self._dry = True
            # The flow meter sits in the line BETWEEN the station tank and the
            # drone, so it counts everything that leaves the tank -- including
            # anything that then overflows the drone tank. Modelling it this way
            # matters: an overflow shows up as "meter counted more than the tank
            # level rose", which is exactly the cross-check doing its job.
            if self.flow_meter is not None:
                self.flow_meter._register_ml(got)
            if self.sink is not None:
                self.sink.accept_ml(got)
            self._clock.sleep(seconds / chunks)

    @property
    def is_running(self) -> bool:
        return self._running

    @property
    def nominal_lpm(self) -> float:
        return self._flow_lpm

    @property
    def ran_dry(self) -> bool:
        return self._dry


class SimulatedFlowMeter(FlowMeter):
    """Hall-effect pulse meter. Counts whole pulses with a small scale error --
    independent of the pump's own flow error, so the two water estimates
    (flow meter vs. drone tank level) genuinely disagree a little."""

    def __init__(
        self,
        pulses_per_litre: float = 450.0,   # YF-S201 nominal
        scale_error: float = 0.01,         # +-1% calibration error, fixed per unit
        rng: Optional[random.Random] = None,
    ) -> None:
        self.pulses_per_litre = float(pulses_per_litre)
        self._rng = rng or random.Random(3002)
        self._scale = 1.0 + self._rng.gauss(0.0, scale_error)
        self._pulses = 0
        self._fraction = 0.0

    def _register_ml(self, millilitres: float) -> None:
        exact = (millilitres / 1000.0) * self.pulses_per_litre * self._scale
        self._fraction += exact
        whole = int(self._fraction)
        self._pulses += whole
        self._fraction -= whole

    def reset(self) -> None:
        self._pulses = 0
        self._fraction = 0.0

    @property
    def pulses(self) -> int:
        return self._pulses


class SimulatedBatteryCharger(BatteryCharger):
    """3 slots of 6S LiPo charging. Voltage/current/percentage evolve with time
    on a CC-CV curve; temperature rises while charging."""

    def __init__(
        self,
        slots: int = CHARGER_SLOTS,
        cells: int = 6,
        capacity_ah: float = 16.0,
        charge_current_a: float = 10.0,
        clock: Optional[Clock] = None,
        rng: Optional[random.Random] = None,
    ) -> None:
        self.slots = int(slots)
        self.cells = int(cells)
        self.capacity_ah = float(capacity_ah)
        self.charge_current_a = float(charge_current_a)
        self._clock = clock or SimClock()
        self._rng = rng or random.Random(4000)
        self._state = [
            {"occupied": False, "charging": False, "pct": 0.0,
             "t0": self._clock.now(), "battery_id": None, "temp": 28.0,
             "fault": None}
            for _ in range(self.slots)
        ]

    # -- simulator-only API -------------------------------------------------- #
    def insert_battery(self, slot: int, battery_id: str, percentage: float = 20.0) -> None:
        st = self._state[slot]
        st.update(occupied=True, charging=False, pct=float(percentage),
                  battery_id=battery_id, t0=self._clock.now(), temp=30.0, fault=None)

    def remove_battery(self, slot: int) -> Optional[str]:
        st = self._state[slot]
        bid = st["battery_id"]
        st.update(occupied=False, charging=False, pct=0.0, battery_id=None, fault=None)
        return bid

    # -- BatteryCharger ------------------------------------------------------ #
    def _advance(self, slot: int) -> None:
        st = self._state[slot]
        now = self._clock.now()
        dt = now - st["t0"]
        st["t0"] = now
        if st["charging"] and st["occupied"] and dt > 0:
            # CC phase to 80%, then tapering CV phase
            pct = st["pct"]
            rate_pct_per_s = 100.0 * (self.charge_current_a / self.capacity_ah) / 3600.0
            taper = 1.0 if pct < 80.0 else max(0.08, (100.0 - pct) / 20.0)
            st["pct"] = min(100.0, pct + rate_pct_per_s * taper * dt)
            st["temp"] = min(45.0, st["temp"] + 0.0025 * dt)
            if st["pct"] >= 100.0:
                st["charging"] = False
        elif st["occupied"] and dt > 0:
            st["temp"] = max(26.0, st["temp"] - 0.0015 * dt)

    def status(self, slot: int) -> ChargerSlotStatus:
        self._advance(slot)
        st = self._state[slot]
        pct = st["pct"]
        # 6S LiPo: 3.5 V/cell empty .. 4.2 V/cell full, sagging under charge current
        v_per_cell = 3.50 + 0.70 * (pct / 100.0)
        voltage = v_per_cell * self.cells
        if st["charging"]:
            taper = 1.0 if pct < 80.0 else max(0.05, (100.0 - pct) / 20.0)
            current = self.charge_current_a * taper
            voltage += 0.15
        else:
            current = 0.0
        return ChargerSlotStatus(
            slot=slot, occupied=st["occupied"], charging=st["charging"],
            voltage_v=voltage if st["occupied"] else 0.0,
            current_a=current, percentage=pct,
            temperature_c=st["temp"], battery_id=st["battery_id"], fault=st["fault"],
        )

    def all_status(self) -> List[ChargerSlotStatus]:
        return [self.status(i) for i in range(self.slots)]

    def start_charge(self, slot: int) -> None:
        st = self._state[slot]
        if not st["occupied"]:
            raise RuntimeError(f"charger slot {slot} is empty")
        self._advance(slot)
        st["charging"] = True

    def stop_charge(self, slot: int) -> None:
        self._advance(slot)
        self._state[slot]["charging"] = False


class SimulatedRoofActuator(RoofActuator):
    """Two linear-actuator roof halves, 12 s full travel."""

    def __init__(self, travel_time_s: float = 12.0, clock: Optional[Clock] = None,
                 start_open: bool = False) -> None:
        self.travel_time_s = float(travel_time_s)
        self._clock = clock or SimClock()
        self._travel = 1.0 if start_open else 0.0
        self._position = RoofPosition.OPEN if start_open else RoofPosition.CLOSED
        self.jammed = False

    def open(self, block: bool = True) -> RoofPosition:
        if self.jammed:
            self._position = RoofPosition.FAULT
            return self._position
        if self._position is RoofPosition.OPEN:
            return self._position
        self._position = RoofPosition.OPENING
        if block:
            self._clock.sleep(self.travel_time_s * (1.0 - self._travel))
            self._travel = 1.0
            self._position = RoofPosition.OPEN
        return self._position

    def close(self, block: bool = True) -> RoofPosition:
        if self.jammed:
            self._position = RoofPosition.FAULT
            return self._position
        if self._position is RoofPosition.CLOSED:
            return self._position
        self._position = RoofPosition.CLOSING
        if block:
            self._clock.sleep(self.travel_time_s * self._travel)
            self._travel = 0.0
            self._position = RoofPosition.CLOSED
        return self._position

    @property
    def position(self) -> RoofPosition:
        return self._position

    @property
    def travel(self) -> float:
        return self._travel


class SimulatedDroneDock(DroneDock):
    """Landing platform + fill coupler + the drone's 30 L tank as the station sees it.

    The station reads the drone's tank level over telemetry; that sensor has its own
    noise (default 80 mL 1-sigma on a float/pressure sensor), so it is a genuinely
    independent second opinion on the water fill.
    """

    def __init__(
        self,
        tank_capacity_ml: float = DRONE_TANK_CAPACITY_L * 1000.0,
        level_sensor_noise_ml: float = 80.0,
        rng: Optional[random.Random] = None,
        clock: Optional[Clock] = None,
        drone_present: bool = True,
    ) -> None:
        self.tank_capacity_ml = float(tank_capacity_ml)
        self.level_noise_ml = float(level_sensor_noise_ml)
        self._rng = rng or random.Random(5000)
        self._clock = clock or SimClock()
        self._present = bool(drone_present)
        self._coupler = False
        self._true_tank_ml = 0.0
        self.overflow_ml = 0.0

    # -- simulator-only API -------------------------------------------------- #
    def set_drone_present(self, present: bool) -> None:
        self._present = bool(present)
        if not present:
            self._coupler = False

    def drain_tank(self, millilitres: Optional[float] = None) -> float:
        """Drone sprayed / emptied its tank."""
        amount = self._true_tank_ml if millilitres is None else min(
            millilitres, self._true_tank_ml)
        self._true_tank_ml -= amount
        return amount

    @property
    def true_tank_ml(self) -> float:
        """Simulator ground truth. Not visible to station code."""
        return self._true_tank_ml

    # -- DroneDock ----------------------------------------------------------- #
    @property
    def drone_present(self) -> bool:
        return self._present

    def tank_level_ml(self) -> float:
        if not self._present:
            return 0.0
        noisy = self._true_tank_ml + self._rng.gauss(0.0, self.level_noise_ml)
        return max(0.0, noisy)

    def coupler_engaged(self) -> bool:
        return self._coupler

    def engage_coupler(self) -> bool:
        if not self._present:
            return False
        self._clock.sleep(2.0)
        self._coupler = True
        return True

    def release_coupler(self) -> None:
        self._clock.sleep(1.0)
        self._coupler = False

    def accept_ml(self, millilitres: float) -> float:
        if millilitres <= 0:
            return 0.0
        room = self.tank_capacity_ml - self._true_tank_ml
        taken = min(millilitres, max(0.0, room))
        self._true_tank_ml += taken
        if taken < millilitres:
            self.overflow_ml += millilitres - taken
        return taken


class SimulatedStationHardware(StationHardware):
    """The whole simulated base station: 8 cartridges (pump + load cell each),
    1053 L water tank + pump + flow meter, 3 charger slots, roof, dock."""

    def __init__(
        self,
        cartridges: Sequence[SimulatedCartridge],
        pumps: Sequence[SimulatedPeristalticPump],
        load_cells: Sequence[SimulatedLoadCell],
        water_tank: SimulatedWaterTank,
        water_pump: SimulatedWaterPump,
        flow_meter: SimulatedFlowMeter,
        charger: SimulatedBatteryCharger,
        roof: SimulatedRoofActuator,
        dock: SimulatedDroneDock,
        clock: Clock,
        registry: Optional[ChemicalRegistry] = None,
        station_id: str = "SIM-STATION-01",
    ) -> None:
        self.cartridges = list(cartridges)
        self.pumps = list(pumps)
        self.load_cells = list(load_cells)
        self.water_tank = water_tank
        self.water_pump = water_pump
        self.flow_meter = flow_meter
        self.charger = charger
        self.roof = roof
        self.dock = dock
        self.clock = clock
        self.registry = registry or ChemicalRegistry.defaults()
        self.station_id = station_id
        self.simulated = True
        self.validate()

    def cartridge_chemical(self, index: int) -> Optional[str]:
        chem = self.cartridges[index].chemical
        return chem.name if chem else None

    def cartridge_level_ml(self, index: int) -> float:
        """Level inferred from the load cell -- what the station actually knows."""
        cart = self.cartridges[index]
        grams = self.load_cells[index].read_average(samples=6, settle_s=0.0)
        return max(0.0, (grams - cart.empty_weight_g) / cart.density_g_per_ml)

    def water_level_l(self) -> float:
        return self.water_tank.volume_ml / 1000.0

    def pump(self, index: int) -> SimulatedPeristalticPump:
        return self.pumps[index]

    def load_cell(self, index: int) -> SimulatedLoadCell:
        return self.load_cells[index]


def build_simulated_station(
    assignments: Optional[Sequence[Optional[str]]] = None,
    registry: Optional[ChemicalRegistry] = None,
    fill_fraction: float = 0.8,
    seed: int = 20251222,
    clock: Optional[Clock] = None,
    steps_per_ml: float = 200.0,
    water_fill_fraction: float = 1.0,
    drone_present: bool = True,
) -> SimulatedStationHardware:
    """Assemble a complete simulated station.

    assignments: 8 chemical names (or None for an empty cartridge). Defaults to a
    sensible 8-product loadout from the registry.
    """
    registry = registry or ChemicalRegistry.defaults()
    clock = clock or SimClock()
    rng = random.Random(seed)

    if assignments is None:
        assignments = [
            "Glyphosate 41% SL",
            "2,4-D Amine Salt 58% SL",
            "Imidacloprid 17.8% SL",
            "Chlorpyrifos 20% EC",
            "Mancozeb 75% WP",
            "Propiconazole 25% EC",
            "Sulphur 80% WDG",
            "NPK 19:19:19 Soluble",
        ]
    if len(assignments) != CARTRIDGE_COUNT:
        raise ValueError(f"need exactly {CARTRIDGE_COUNT} cartridge assignments")

    capacity_ml = CARTRIDGE_CAPACITY_L * 1000.0
    cartridges: List[SimulatedCartridge] = []
    for i, name in enumerate(assignments):
        chem = registry.get(name) if name else None
        cart = SimulatedCartridge(index=i, chemical=chem, capacity_ml=capacity_ml)
        if chem:
            cart.volume_ml = capacity_ml * fill_fraction
        cartridges.append(cart)

    water_tank = SimulatedWaterTank(
        volume_ml=WATER_TANK_CAPACITY_L * 1000.0 * water_fill_fraction,
        capacity_ml=WATER_TANK_CAPACITY_L * 1000.0,
    )
    dock = SimulatedDroneDock(rng=random.Random(rng.randrange(1 << 30)), clock=clock,
                              drone_present=drone_present)
    flow_meter = SimulatedFlowMeter(rng=random.Random(rng.randrange(1 << 30)))
    water_pump = SimulatedWaterPump(
        tank=water_tank, sink=dock, flow_meter=flow_meter,
        rng=random.Random(rng.randrange(1 << 30)), clock=clock,
    )

    pumps = [
        SimulatedPeristalticPump(
            index=i, cartridge=cartridges[i], sink=dock, steps_per_ml=steps_per_ml,
            rng=random.Random(rng.randrange(1 << 30)), clock=clock,
        )
        for i in range(CARTRIDGE_COUNT)
    ]
    load_cells = [
        SimulatedLoadCell(
            index=i, cartridge=cartridges[i],
            rng=random.Random(rng.randrange(1 << 30)), clock=clock,
        )
        for i in range(CARTRIDGE_COUNT)
    ]
    charger = SimulatedBatteryCharger(clock=clock,
                                      rng=random.Random(rng.randrange(1 << 30)))
    for slot in range(CHARGER_SLOTS):
        charger.insert_battery(slot, f"BAT-{slot + 1:02d}", percentage=40.0 + 20.0 * slot)
        charger.start_charge(slot)

    roof = SimulatedRoofActuator(clock=clock)

    return SimulatedStationHardware(
        cartridges=cartridges, pumps=pumps, load_cells=load_cells,
        water_tank=water_tank, water_pump=water_pump, flow_meter=flow_meter,
        charger=charger, roof=roof, dock=dock, clock=clock, registry=registry,
    )


def build_station(simulated: bool = True, **kwargs) -> StationHardware:
    """The ONE place that chooses simulated vs. real drivers.

    On the real station this returns a hardware set built from the GPIO drivers
    below; everything above the HAL is unchanged.
    """
    if simulated:
        return build_simulated_station(**kwargs)
    raise NotImplementedError(
        "real drivers are not wired up on this machine (no GPIO). "
        "See the REAL DRIVERS section at the bottom of station/hardware.py."
    )


# =========================================================================== #
#                      REAL DRIVERS -- implement on the Pi
# =========================================================================== #
# The classes below are the drop-in replacements for the simulated ones. They
# subclass the SAME interfaces, so `build_station(simulated=False)` is the only
# change needed. They raise NotImplementedError here because this build machine
# has no GPIO; the wiring and the exact calls are documented inline.
# =========================================================================== #

class Hx711LoadCell(LoadCell):
    """Real load cell: 100 kg bar cell -> HX711 24-bit ADC -> Raspberry Pi GPIO.

    Wiring per cartridge: HX711 DT -> a GPIO in, SCK -> a GPIO out, VCC 5 V,
    GND common with the Pi. 8 cartridges = 8 DT pins, SCK may be shared.

    Implementation notes for whoever fits this:
      * `pip install hx711` (or bit-bang: pulse SCK 24x, read DT, 25th pulse
        selects channel A gain 128).
      * `scale` and `offset` come from a two-point calibration: tare empty, then
        place a known mass. Store them per cartridge in `station_tanks`.
      * grams = (raw - offset) / scale
      * Keep `read_average()` semantics identical: settle first, then average.
        The dispenser's whole noise budget assumes averaged readings.
      * `nominal_noise_g` must be set from the measured 1-sigma of 100 static
        readings -- the dispenser derives its noise floor from it.
    """

    def __init__(self, index: int, dout_pin: int, sck_pin: int,
                 scale: float, offset: float, nominal_noise_g: float = 2.0) -> None:
        self.index = index
        self.dout_pin = dout_pin
        self.sck_pin = sck_pin
        self.scale = scale
        self.offset = offset
        self.nominal_noise_g = nominal_noise_g
        raise NotImplementedError("HX711 driver: install RPi.GPIO + hx711 on the Pi")

    def read_grams(self) -> float:  # pragma: no cover - hardware
        raise NotImplementedError

    def read_average(self, samples: int = 10,
                     settle_s: Optional[float] = None) -> float:  # pragma: no cover
        raise NotImplementedError

    def tare(self, samples: int = 20) -> float:  # pragma: no cover - hardware
        raise NotImplementedError

    @property
    def is_stable(self) -> bool:  # pragma: no cover - hardware
        raise NotImplementedError


class GpioStepperPump(PeristalticPump):
    """Real peristaltic pump: NEMA-17 + A4988/DRV8825 -> Raspberry Pi GPIO.

    Wiring per cartridge: STEP -> GPIO out, DIR -> GPIO out, EN -> GPIO out
    (active low), microstep pins strapped. A pigpio hardware waveform or the
    kernel PWM is strongly preferred over a Python busy-loop: software stepping
    jitters under load and jitter becomes dose error.

    Implementation notes:
      * `run_steps()` emits exactly `steps` pulses at `step_rate_hz` and returns
        the count actually emitted. Return a short count ONLY on a genuine abort
        (stall detect / e-stop) -- never estimate volume here.
      * `steps_per_ml` comes from calibration: command 20000 steps into a measuring
        cylinder, steps_per_ml = 20000 / measured_ml. Re-calibrate after every
        tube change; a worn tube shifts it and that is precisely the drift the
        load-cell cross-check exists to catch.
      * Honour `stop()` from any thread -- it is the e-stop path.
    """

    def __init__(self, index: int, step_pin: int, dir_pin: int, enable_pin: int,
                 steps_per_ml: float = 200.0) -> None:
        self.index = index
        self.step_pin = step_pin
        self.dir_pin = dir_pin
        self.enable_pin = enable_pin
        self.steps_per_ml = steps_per_ml
        raise NotImplementedError("stepper driver: install RPi.GPIO/pigpio on the Pi")

    def run_steps(self, steps: int,
                  step_rate_hz: Optional[float] = None) -> int:  # pragma: no cover
        raise NotImplementedError

    def stop(self) -> None:  # pragma: no cover - hardware
        raise NotImplementedError

    @property
    def is_running(self) -> bool:  # pragma: no cover - hardware
        raise NotImplementedError

    @property
    def total_steps(self) -> int:  # pragma: no cover - hardware
        raise NotImplementedError


# Remaining real drivers follow the same pattern and are intentionally left as
# interface-conforming stubs until the hardware is on the bench:
#   * RelayWaterPump(WaterPump)      -- GPIO relay / MOSFET on the 12 V pump
#   * PulseFlowMeter(FlowMeter)      -- YF-S201 hall sensor on a GPIO edge interrupt
#                                       (pigpio callback, 450 pulses/L nominal)
#   * ModbusBatteryCharger(BatteryCharger) -- CAN/Modbus to the 3 charge boards
#   * LinearRoofActuator(RoofActuator)     -- 2x H-bridge + open/closed limit switches
#   * HallDroneDock(DroneDock)       -- landing microswitches + coupler solenoid +
#                                       drone tank level over MAVLink from the FC


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    clock = SimClock()
    hw = build_simulated_station(clock=clock)
    print(f"station {hw.station_id}: {hw.cartridge_count} cartridges, "
          f"water {hw.water_level_l():.1f} L / {WATER_TANK_CAPACITY_L} L")
    for i, cart in enumerate(hw.cartridges):
        lc = hw.load_cells[i].read_average(samples=8, settle_s=0.0)
        print(f"  tank {i + 1}: {hw.cartridge_chemical(i):<28} "
              f"true {cart.volume_ml / 1000:6.2f} L  weighs {lc / 1000:6.3f} kg  "
              f"({cart.level_pct:5.1f}%)")
    print("\nroof:", hw.roof.open().value, "-> travel", hw.roof.travel)
    for st in hw.charger.all_status():
        print(f"  slot {st.slot}: {st.percentage:5.1f}%  {st.voltage_v:5.2f} V  "
              f"{st.current_a:5.2f} A  {st.temperature_c:4.1f} C")
    print(f"\nvirtual clock is at t = {clock.now():.1f} s")
