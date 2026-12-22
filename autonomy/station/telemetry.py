"""Station health telemetry -- the periodic snapshot written to the database.

One call, `StationTelemetry.snapshot()`, returns a plain JSON-serialisable dict
holding everything an operator, the admin app or a maintenance engineer needs:

  * clean water level (1053 L tank)
  * all 8 chemical cartridges: chemical, raw load-cell grams, derived level,
    percentage full, usable volume above the suction inlet, pump state and
    lifetime step count (tube-wear scheduling)
  * the 3 battery charging slots: volts, amps, percentage, temperature
  * roof position, dock / drone presence, coupler state
  * the current job and the station's state machine position
  * derived alerts (low water, low cartridge, unverified density, stale load cell)

The dict maps straight onto the existing `station_health_logs` table; the caller
decides how often to insert it (`ControllerConfig.health_interval_s`, default 60 s).

Reading telemetry touches real sensors, so snapshots are deliberately cheap: the
load cells are read with a small sample count and no settling delay, which is fine
for monitoring and is NOT the path used for dose verification (that one averages
many samples after a settling period -- see dispenser.Dispenser._read_weight).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

try:
    from .chemicals import ChemicalRegistry
    from .hardware import (
        CARTRIDGE_CAPACITY_L, STATION_GEOMETRY, WATER_TANK_CAPACITY_L, StationHardware,
    )
except ImportError:  # pragma: no cover - standalone run
    from chemicals import ChemicalRegistry  # type: ignore
    from hardware import (  # type: ignore
        CARTRIDGE_CAPACITY_L, STATION_GEOMETRY, WATER_TANK_CAPACITY_L, StationHardware,
    )

__all__ = ["StationTelemetry", "TelemetryThresholds"]


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


@dataclass
class TelemetryThresholds:
    """When to raise an alert. In production these come from `system_settings`."""

    water_low_l: float = 100.0
    water_critical_l: float = 30.0
    cartridge_low_pct: float = 15.0
    cartridge_critical_pct: float = 5.0
    battery_ready_pct: float = 90.0
    charger_temp_warn_c: float = 45.0
    pump_service_steps: int = 20_000_000   # peristaltic tube change interval


class StationTelemetry:
    """Builds the station's health snapshot."""

    def __init__(
        self,
        hardware: StationHardware,
        controller: Optional[Any] = None,
        dispenser: Optional[Any] = None,
        registry: Optional[ChemicalRegistry] = None,
        thresholds: Optional[TelemetryThresholds] = None,
        station_id: Optional[str] = None,
    ) -> None:
        self.hw = hardware
        self.controller = controller
        self.dispenser = dispenser
        self.registry = registry or getattr(hardware, "registry", None) \
            or ChemicalRegistry.defaults()
        self.th = thresholds or TelemetryThresholds()
        self.station_id = station_id or getattr(hardware, "station_id", "station")

    # -- sections ------------------------------------------------------------ #
    def water(self) -> Dict[str, Any]:
        litres = self.hw.water_level_l()
        return {
            "level_l": round(litres, 1),
            "capacity_l": WATER_TANK_CAPACITY_L,
            "level_pct": round(100.0 * litres / WATER_TANK_CAPACITY_L, 1),
            "pump_running": bool(self.hw.water_pump.is_running),
            "pump_nominal_lpm": self.hw.water_pump.nominal_lpm,
            "flow_meter_pulses": self.hw.flow_meter.pulses,
            "flow_meter_litres": round(self.hw.flow_meter.litres(), 3),
            "pulses_per_litre": self.hw.flow_meter.pulses_per_litre,
        }

    def cartridges(self) -> List[Dict[str, Any]]:
        rows: List[Dict[str, Any]] = []
        for i in range(self.hw.cartridge_count):
            name = self.hw.cartridge_chemical(i)
            cell = self.hw.load_cells[i]
            pump = self.hw.pumps[i]
            grams = cell.read_average(samples=4, settle_s=0.0)
            chem = self.registry.get(name) if name and self.registry.has(name) else None
            density = chem.density_g_per_ml if chem else None

            level_ml: Optional[float] = None
            getter = getattr(self.hw, "cartridge_level_ml", None)
            if callable(getter):
                level_ml = float(getter(i))
            elif density:
                level_ml = max(0.0, grams / density)

            capacity_ml = CARTRIDGE_CAPACITY_L * 1000.0
            rows.append({
                "tank_index": i,
                "tank_label": f"T{i + 1}",
                "position_mm": STATION_GEOMETRY["cartridge_centres_mm"][i]
                if i < len(STATION_GEOMETRY["cartridge_centres_mm"]) else None,
                "chemical": name,
                "chemical_type": chem.chem_type if chem else None,
                "density_kg_per_l": chem.density_kg_per_l if chem else None,
                "density_verified": chem.density_verified if chem else None,
                "weight_g": round(grams, 1),
                "level_ml": round(level_ml, 1) if level_ml is not None else None,
                "level_l": round(level_ml / 1000.0, 2) if level_ml is not None else None,
                "level_pct": round(100.0 * level_ml / capacity_ml, 1)
                if level_ml is not None else None,
                "capacity_l": CARTRIDGE_CAPACITY_L,
                "pump_running": bool(pump.is_running),
                "pump_total_steps": int(pump.total_steps),
                "pump_steps_per_ml": pump.steps_per_ml,
                "pump_ml_lifetime": round(pump.ml_for_steps(pump.total_steps), 1),
                "load_cell_stable": bool(cell.is_stable),
                "load_cell_noise_g": getattr(cell, "nominal_noise_g", None),
            })
        return rows

    def chargers(self) -> List[Dict[str, Any]]:
        return [s.as_dict() for s in self.hw.charger.all_status()]

    def dock(self) -> Dict[str, Any]:
        d = self.hw.dock
        level = d.tank_level_ml()
        return {
            "drone_present": bool(d.drone_present),
            "coupler_engaged": bool(d.coupler_engaged()),
            "drone_tank_ml": round(level, 1),
            "drone_tank_l": round(level / 1000.0, 2),
            "drone_tank_capacity_l": round(d.tank_capacity_ml / 1000.0, 1),
            "drone_tank_pct": round(100.0 * level / d.tank_capacity_ml, 1)
            if d.tank_capacity_ml else None,
        }

    def job(self) -> Dict[str, Any]:
        ctl = self.controller
        if ctl is None:
            return {"state": None, "job_id": None}
        job = getattr(ctl, "job", None)
        return {
            "state": ctl.state.value if hasattr(ctl.state, "value") else str(ctl.state),
            "job_id": job.job_id if job else None,
            "field_id": job.recipe.field_id if job else None,
            "total_acres": round(job.total_acres, 3) if job else None,
            "remaining_acres": round(job.remaining_acres, 3) if job else None,
            "sprayed_acres": round(job.sprayed_acres, 3) if job else None,
            "loads_done": job.load_count if job else 0,
            "refills_done": job.refill_count if job else 0,
            "load_seq": job.load_seq if job else 0,
            "fault": getattr(ctl, "fault_message", None),
            "jobs_completed": getattr(ctl, "jobs_completed", 0),
            "jobs_failed": getattr(ctl, "jobs_failed", 0),
        }

    # -- alerts --------------------------------------------------------------- #
    def alerts(self, water: Dict[str, Any], cartridges: List[Dict[str, Any]],
               chargers: List[Dict[str, Any]]) -> List[Dict[str, str]]:
        out: List[Dict[str, str]] = []

        def add(level: str, code: str, msg: str) -> None:
            out.append({"level": level, "code": code, "message": msg})

        if water["level_l"] <= self.th.water_critical_l:
            add("critical", "water_critical",
                f"clean water down to {water['level_l']:.0f} L -- refill the station tank")
        elif water["level_l"] <= self.th.water_low_l:
            add("warning", "water_low",
                f"clean water at {water['level_l']:.0f} L of {WATER_TANK_CAPACITY_L:.0f} L")

        for c in cartridges:
            if c["chemical"] is None:
                continue
            pct = c["level_pct"]
            if pct is None:
                add("warning", "level_unknown",
                    f"{c['tank_label']} ({c['chemical']}): no density, level unknown")
            elif pct <= self.th.cartridge_critical_pct:
                add("critical", "cartridge_critical",
                    f"{c['tank_label']} {c['chemical']} at {pct:.0f}% "
                    f"({c['level_l']:.1f} L) -- will not complete another job")
            elif pct <= self.th.cartridge_low_pct:
                add("warning", "cartridge_low",
                    f"{c['tank_label']} {c['chemical']} at {pct:.0f}% ({c['level_l']:.1f} L)")
            if c["density_verified"] is False:
                add("info", "density_unverified",
                    f"{c['tank_label']} {c['chemical']}: density "
                    f"{c['density_kg_per_l']} kg/L not yet confirmed against the "
                    f"supplier technical data sheet -- dose verification is only as "
                    f"good as this number")
            if c["pump_total_steps"] >= self.th.pump_service_steps:
                add("warning", "tube_service_due",
                    f"{c['tank_label']} pump has run {c['pump_total_steps']:,} steps "
                    f"({c['pump_ml_lifetime'] / 1000:.0f} L) -- replace the "
                    f"peristaltic tube and re-calibrate pump_steps_per_ml")

        ready = sum(1 for s in chargers
                    if s["occupied"] and s["percentage"] >= self.th.battery_ready_pct)
        if ready == 0:
            add("warning", "no_charged_battery",
                "no battery at flight charge in any of the 3 slots")
        for s in chargers:
            if s["occupied"] and s["temperature_c"] >= self.th.charger_temp_warn_c:
                add("warning", "charger_hot",
                    f"slot {s['slot']} at {s['temperature_c']:.0f} C")
            if s["fault"]:
                add("critical", "charger_fault", f"slot {s['slot']}: {s['fault']}")

        if self.hw.roof.position.value == "fault":
            add("critical", "roof_fault", "roof actuator fault -- drone cannot launch")
        return out

    # -- the snapshot ---------------------------------------------------------- #
    def snapshot(self) -> Dict[str, Any]:
        """One JSON-ready health record for `station_health_logs`."""
        water = self.water()
        cartridges = self.cartridges()
        chargers = self.chargers()
        alerts = self.alerts(water, cartridges, chargers)
        worst = ("critical" if any(a["level"] == "critical" for a in alerts)
                 else "warning" if any(a["level"] == "warning" for a in alerts)
                 else "ok")
        return {
            "station_id": self.station_id,
            "recorded_at": _utc_now_iso(),
            "uptime_s": round(self.hw.clock.now(), 1),
            "simulated": bool(getattr(self.hw, "simulated", False)),
            "health": worst,
            "water": water,
            "cartridges": cartridges,
            "chargers": chargers,
            "roof": {
                "position": self.hw.roof.position.value,
                "travel": round(self.hw.roof.travel, 3),
            },
            "dock": self.dock(),
            "job": self.job(),
            "alerts": alerts,
            "ready_for_job": self.ready_for_job(water, cartridges),
        }

    def ready_for_job(self, water: Optional[Dict[str, Any]] = None,
                      cartridges: Optional[List[Dict[str, Any]]] = None) -> bool:
        """Can the station accept a booking right now?"""
        water = water or self.water()
        cartridges = cartridges if cartridges is not None else self.cartridges()
        if water["level_l"] <= self.th.water_critical_l:
            return False
        if self.hw.roof.position.value == "fault":
            return False
        loaded = [c for c in cartridges if c["chemical"]]
        return bool(loaded) and all(
            (c["level_pct"] or 0.0) > self.th.cartridge_critical_pct for c in loaded)

    def to_json(self, indent: Optional[int] = None) -> str:
        return json.dumps(self.snapshot(), indent=indent, default=str)

    def compact(self) -> Dict[str, Any]:
        """Small record for a high-frequency heartbeat (1 Hz) -- the full snapshot
        is too heavy to insert every second."""
        snap_water = self.hw.water_level_l()
        return {
            "station_id": self.station_id,
            "recorded_at": _utc_now_iso(),
            "state": (self.controller.state.value if self.controller else None),
            "water_l": round(snap_water, 1),
            "roof": self.hw.roof.position.value,
            "drone_present": bool(self.hw.dock.drone_present),
            "drone_tank_l": round(self.hw.dock.tank_level_ml() / 1000.0, 2),
            "pumps_running": [i for i in range(self.hw.cartridge_count)
                              if self.hw.pumps[i].is_running],
        }


if __name__ == "__main__":  # pragma: no cover - manual inspection
    try:
        from .hardware import SimClock, build_simulated_station
    except ImportError:
        from hardware import SimClock, build_simulated_station  # type: ignore

    hw = build_simulated_station(clock=SimClock())
    # drain one cartridge to show the alerting
    hw.cartridges[3].volume_ml = 1500.0
    tm = StationTelemetry(hw)
    snap = tm.snapshot()
    print(json.dumps({k: v for k, v in snap.items()
                      if k not in ("cartridges", "chargers")}, indent=2))
    print("\ncartridges:")
    for c in snap["cartridges"]:
        print(f"  {c['tank_label']} {str(c['chemical']):<26} "
              f"{c['weight_g'] / 1000:6.2f} kg  {c['level_l']:6.2f} L  "
              f"{c['level_pct']:5.1f}%")
    print("\nalerts:")
    for a in snap["alerts"]:
        print(f"  [{a['level']:<8}] {a['code']}: {a['message']}")
