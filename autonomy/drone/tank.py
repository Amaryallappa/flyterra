"""The drone's 30 L spray tank: volume book-keeping and level sensing.

Two independent notions of "how much is in the tank", exactly as on the real
aircraft:

* **Book-keeping volume** -- what the agent believes it has, decremented from
  the commanded dose rate and the ground distance actually flown with the
  sprayer on.  This is what the spray logic trusts, because it is monotonic and
  noise-free.
* **Sensor volume** -- what a physical level sensor reports.  Noisy, lagged and
  quantised.  Used for cross-checks and for telemetry, never for control.

:class:`TankLevelSensor` is the interface a real driver (ultrasonic ToF over
I2C, or a load cell on the tank mount) implements;
:class:`SimulatedLevelSensor` is the stand-in used here -- there is no hardware
in this environment (SPEC section 8).
"""

from __future__ import annotations

import abc
import math
import random
import threading
from dataclasses import dataclass
from typing import Callable

__all__ = [
    "M2_PER_ACRE",
    "TankLevelSensor",
    "SimulatedLevelSensor",
    "TankConfig",
    "SprayTank",
    "area_acres",
]

#: International acre, square metres.
M2_PER_ACRE = 4046.8564224


def area_acres(distance_m: float, swath_m: float) -> float:
    """Area covered by flying ``distance_m`` with a ``swath_m`` wide spray boom."""
    return (distance_m * swath_m) / M2_PER_ACRE


# --------------------------------------------------------------------------
# Level sensing
# --------------------------------------------------------------------------
class TankLevelSensor(abc.ABC):
    """Driver interface for a tank level sensor.

    A real implementation reads hardware in :meth:`read_ml`; nothing above this
    interface knows or cares which one is plugged in.
    """

    @abc.abstractmethod
    def read_ml(self) -> float:
        """Current indicated volume in millilitres."""

    @abc.abstractmethod
    def healthy(self) -> bool:
        """False when the sensor is not responding / reading out of range."""


class SimulatedLevelSensor(TankLevelSensor):
    """Noisy first-order model of an ultrasonic tank level sensor.

    Deterministic for a given ``seed``: same call sequence -> same readings.

    Error model, chosen to look like a real 30 L tank sensor on a vibrating
    airframe: gaussian noise (default sigma 150 ml ~ 0.5 % of full scale), a
    small fixed bias, a first-order lag so the reading chases sloshing liquid,
    and 50 ml quantisation from the ADC.
    """

    def __init__(
        self,
        truth_fn: Callable[[], float],
        capacity_ml: float,
        noise_ml: float = 150.0,
        bias_ml: float = -60.0,
        lag: float = 0.25,
        quantum_ml: float = 50.0,
        seed: int = 1234,
    ) -> None:
        self._truth = truth_fn
        self._capacity = float(capacity_ml)
        self._noise = float(noise_ml)
        self._bias = float(bias_ml)
        self._lag = float(lag)
        self._quantum = float(quantum_ml)
        self._rng = random.Random(seed)
        self._filtered: float | None = None
        self._healthy = True

    def read_ml(self) -> float:
        truth = float(self._truth())
        if self._filtered is None:
            self._filtered = truth
        # first-order lag towards truth
        self._filtered += (truth - self._filtered) * self._lag
        raw = self._filtered + self._bias + self._rng.gauss(0.0, self._noise)
        raw = min(max(raw, 0.0), self._capacity * 1.02)
        if self._quantum > 0:
            raw = round(raw / self._quantum) * self._quantum
        return raw

    def healthy(self) -> bool:
        return self._healthy

    def set_healthy(self, ok: bool) -> None:
        """Test hook: simulate a dead sensor."""
        self._healthy = ok


# --------------------------------------------------------------------------
# The tank
# --------------------------------------------------------------------------
@dataclass
class TankConfig:
    capacity_ml: float = 30_000.0        # 30 L (SPEC section 1)
    low_level_ml: float = 3_000.0        # warn at 10 %
    empty_ml: float = 500.0              # pump loses prime below this
    nozzle_flow_ml_per_s: float = 450.0  # boom flow with all nozzles open
    sensor_seed: int = 1234


class SprayTank:
    """Thread-safe volume model for the 30 L spray tank.

    Drained from the flight backend's state-observer thread and read from the
    agent/telemetry thread, hence the lock.
    """

    def __init__(self, config: TankConfig | None = None, start_ml: float = 0.0,
                 sensor: TankLevelSensor | None = None) -> None:
        self.config = config or TankConfig()
        self._lock = threading.RLock()
        self._volume_ml = float(min(max(start_ml, 0.0), self.config.capacity_ml))
        self._dispensed_ml = 0.0          # lifetime sprayed
        self._filled_ml = float(self._volume_ml)
        self._low_fired = False
        self._empty_fired = False
        self.on_low: Callable[[float], None] | None = None
        self.on_empty: Callable[[float], None] | None = None
        self.sensor: TankLevelSensor = sensor or SimulatedLevelSensor(
            truth_fn=self.volume_ml_unsafe,
            capacity_ml=self.config.capacity_ml,
            seed=self.config.sensor_seed,
        )

    # -- read ------------------------------------------------------------
    def volume_ml_unsafe(self) -> float:
        """Current volume without taking the lock (for the sensor's truth_fn)."""
        return self._volume_ml

    @property
    def volume_ml(self) -> float:
        with self._lock:
            return self._volume_ml

    @property
    def capacity_ml(self) -> float:
        return self.config.capacity_ml

    @property
    def remaining_pct(self) -> float:
        with self._lock:
            return 100.0 * self._volume_ml / self.config.capacity_ml

    @property
    def dispensed_ml(self) -> float:
        with self._lock:
            return self._dispensed_ml

    def is_empty(self) -> bool:
        """True when the pump can no longer deliver a reliable dose."""
        with self._lock:
            return self._volume_ml <= self.config.empty_ml

    def is_low(self) -> bool:
        with self._lock:
            return self._volume_ml <= self.config.low_level_ml

    def usable_ml(self) -> float:
        """Volume that can actually be sprayed before the pump loses prime."""
        with self._lock:
            return max(0.0, self._volume_ml - self.config.empty_ml)

    def sprayable_acres(self, ml_per_acre: float) -> float:
        if ml_per_acre <= 0:
            return math.inf
        return self.usable_ml() / ml_per_acre

    def sprayable_distance_m(self, ml_per_acre: float, swath_m: float) -> float:
        """How far the drone can still fly spraying at this rate and swath."""
        if ml_per_acre <= 0 or swath_m <= 0:
            return math.inf
        return self.sprayable_acres(ml_per_acre) * M2_PER_ACRE / swath_m

    def read_sensor_ml(self) -> float:
        return self.sensor.read_ml()

    def status(self, ml_per_acre: float = 0.0) -> dict:
        with self._lock:
            vol = self._volume_ml
            disp = self._dispensed_ml
        return {
            "volume_ml": round(vol, 1),
            "capacity_ml": self.config.capacity_ml,
            "remaining_pct": round(100.0 * vol / self.config.capacity_ml, 1),
            "sensor_ml": round(self.read_sensor_ml(), 1),
            "sensor_healthy": self.sensor.healthy(),
            "dispensed_ml": round(disp, 1),
            "is_low": vol <= self.config.low_level_ml,
            "is_empty": vol <= self.config.empty_ml,
            "sprayable_acres": round(self.sprayable_acres(ml_per_acre), 4) if ml_per_acre else None,
        }

    # -- write -----------------------------------------------------------
    def fill_to(self, volume_ml: float) -> float:
        """Set the absolute volume (what the base station reports after a fill).

        Returns the volume added.  Re-arms the low/empty warnings.
        """
        with self._lock:
            target = min(max(float(volume_ml), 0.0), self.config.capacity_ml)
            added = max(0.0, target - self._volume_ml)
            self._volume_ml = target
            self._filled_ml += added
            if self._volume_ml > self.config.low_level_ml:
                self._low_fired = False
            if self._volume_ml > self.config.empty_ml:
                self._empty_fired = False
            return added

    def add_ml(self, ml: float) -> float:
        """Add liquid; returns the amount accepted (clipped at capacity)."""
        with self._lock:
            accepted = min(float(ml), self.config.capacity_ml - self._volume_ml)
            accepted = max(0.0, accepted)
            self._volume_ml += accepted
            self._filled_ml += accepted
            if self._volume_ml > self.config.low_level_ml:
                self._low_fired = False
            if self._volume_ml > self.config.empty_ml:
                self._empty_fired = False
            return accepted

    def drain_ml(self, ml: float) -> float:
        """Remove liquid; returns the amount actually removed."""
        if ml <= 0:
            return 0.0
        fire_low = fire_empty = False
        with self._lock:
            removed = min(float(ml), self._volume_ml)
            self._volume_ml -= removed
            self._dispensed_ml += removed
            if not self._low_fired and self._volume_ml <= self.config.low_level_ml:
                self._low_fired = True
                fire_low = True
            if not self._empty_fired and self._volume_ml <= self.config.empty_ml:
                self._empty_fired = True
                fire_empty = True
            vol = self._volume_ml
        # callbacks outside the lock
        if fire_low and self.on_low:
            self.on_low(vol)
        if fire_empty and self.on_empty:
            self.on_empty(vol)
        return removed

    def spray_distance(self, distance_m: float, swath_m: float, ml_per_acre: float) -> float:
        """Drain for ``distance_m`` of ground track sprayed.  Returns ml used."""
        if distance_m <= 0 or swath_m <= 0 or ml_per_acre <= 0:
            return 0.0
        return self.drain_ml(area_acres(distance_m, swath_m) * ml_per_acre)

    def flush(self, seconds: float, flow_ml_per_s: float | None = None) -> float:
        """Run the nozzle pump for the tank-cleaning cycle.  Returns ml pushed out."""
        flow = self.config.nozzle_flow_ml_per_s if flow_ml_per_s is None else flow_ml_per_s
        return self.drain_ml(max(0.0, seconds) * flow)

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return (
            f"<SprayTank {self.volume_ml:.0f}/{self.config.capacity_ml:.0f} ml"
            f" ({self.remaining_pct:.0f}%)>"
        )


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    t = SprayTank(start_ml=30_000.0)
    print(t, "sprayable acres @10 L/ac:", round(t.sprayable_acres(10_000), 2))
    flown = 0.0
    while not t.is_empty():
        t.spray_distance(50.0, 4.0, 10_000.0)
        flown += 50.0
    print(f"empty after {flown:.0f} m of 4 m swath = {area_acres(flown, 4.0):.2f} acres")
    print("sensor says", round(t.read_sensor_ml()), "ml")
