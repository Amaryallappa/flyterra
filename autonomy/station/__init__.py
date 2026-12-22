"""HecTerra base-station controller.

Runs on the industrial PC / Raspberry Pi inside the ground station that refills
and services the 30 L spray drone. See SPEC.md sections 2 and 3.

Modules
-------
hardware   hardware abstraction layer + physically honest simulated drivers
chemicals  chemical registry (name, density, dose, price) -- DB-backed, admin-editable
dispenser  dispense engine with two-factor dose verification (steps AND weight)
controller station state machine: claim booking -> mix -> refill -> flush -> close
telemetry  periodic health snapshot as a JSON dict for `station_health_logs`
"""

from .chemicals import Chemical, ChemicalRegistry, DEFAULT_CHEMICALS, UnknownChemical
from .hardware import (
    CARTRIDGE_CAPACITY_L, CARTRIDGE_COUNT, CHARGER_SLOTS, DRONE_TANK_CAPACITY_L,
    STATION_GEOMETRY, WATER_TANK_CAPACITY_L, Clock, PumpFault, RealClock,
    RoofPosition, SimClock, StationHardware, build_simulated_station, build_station,
)
from .dispenser import (
    Dispenser, DispenserConfig, DispenseResult, FaultCode, MixRecipe, MixResult,
    RecipeItem, Verdict, WaterFillResult, plan_loads, remaining_area_recipe,
)

__all__ = [
    "Chemical", "ChemicalRegistry", "DEFAULT_CHEMICALS", "UnknownChemical",
    "Clock", "RealClock", "SimClock", "PumpFault", "RoofPosition",
    "StationHardware", "build_station", "build_simulated_station",
    "STATION_GEOMETRY", "CARTRIDGE_COUNT", "CARTRIDGE_CAPACITY_L",
    "WATER_TANK_CAPACITY_L", "CHARGER_SLOTS", "DRONE_TANK_CAPACITY_L",
    "Dispenser", "DispenserConfig", "DispenseResult", "WaterFillResult",
    "MixResult", "MixRecipe", "RecipeItem", "Verdict", "FaultCode",
    "plan_loads", "remaining_area_recipe",
]
