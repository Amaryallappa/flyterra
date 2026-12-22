"""Tests for the base-station controller (station/).

The focus is the customer's core requirement: **two-factor dose verification**.
Several of these tests deliberately break the hardware in the simulator and assert
that the verification catches it -- a check that has never been seen catching a
real fault is not a check.

Run:  python -m pytest tests/test_station.py -v
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

# make the project root importable regardless of how pytest was invoked
_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from station.chemicals import Chemical, ChemicalRegistry  # noqa: E402
from station.controller import (  # noqa: E402
    InMemoryJobBoard, StationController, StationState, recipe_from_booking,
)
from station.dispenser import (  # noqa: E402
    Dispenser, DispenserConfig, FaultCode, MixRecipe, RecipeItem, Verdict,
    plan_loads, remaining_area_recipe,
)
from station.hardware import (  # noqa: E402
    CARTRIDGE_CAPACITY_L, CARTRIDGE_COUNT, DRONE_TANK_CAPACITY_L,
    WATER_TANK_CAPACITY_L, PumpFault, SimClock, build_simulated_station,
)
from station.telemetry import StationTelemetry  # noqa: E402

DEFAULT_LOADOUT = [
    "Glyphosate 41% SL",          # T1  1.17 kg/L
    "2,4-D Amine Salt 58% SL",    # T2  1.21
    "Imidacloprid 17.8% SL",      # T3  1.07
    "Chlorpyrifos 20% EC",        # T4  1.05
    "Mancozeb 75% WP",            # T5  1.35
    "Propiconazole 25% EC",       # T6  1.04
    "Sulphur 80% WDG",            # T7  1.45  (densest)
    "NPK 19:19:19 Soluble",       # T8  1.25
]


@pytest.fixture()
def station():
    """A fresh simulated station on a virtual clock, cartridges 80% full."""
    clock = SimClock()
    return build_simulated_station(assignments=DEFAULT_LOADOUT, clock=clock, seed=7)


@pytest.fixture()
def dispenser(station):
    return Dispenser(station, station_id="TEST-STATION")


# =========================================================================== #
# 1. a normal dispense verifies both ways
# =========================================================================== #
def test_normal_dispense_is_verified_by_both_methods(dispenser, station):
    res = dispenser.dispense(0, 500.0, job_id="JOB-1")

    assert res.verdict == "Verified"
    assert res.verdict is Verdict.VERIFIED
    assert res.fault_code is FaultCode.NONE

    # estimate #1 -- the stepper flow count
    assert res.steps_commanded == pytest.approx(500.0 * station.pumps[0].steps_per_ml)
    assert res.volume_by_steps_ml == pytest.approx(500.0, rel=1e-6)

    # estimate #2 -- the load cell with the chemical's known density
    assert res.density_kg_per_l == pytest.approx(1.17)
    assert res.weight_delta_g == pytest.approx(500.0 * 1.17, rel=0.03)
    assert res.volume_by_weight_ml == pytest.approx(500.0, rel=0.03)

    # the two agree
    assert abs(res.deviation_pct) <= res.tolerance_pct
    assert res.tolerance_pct == pytest.approx(3.0)       # noise floor well under 3%
    assert res.noise_floor_pct < 3.0

    # both raw readings are on the record, not just the derived volumes
    assert res.weight_before_g > res.weight_after_g > 0
    row = res.to_log_dict()
    for key in ("steps_commanded", "weight_before_g", "weight_after_g",
                "volume_by_steps_ml", "volume_by_weight_ml", "deviation_pct",
                "verdict", "density_kg_per_l"):
        assert key in row
    assert row["verdict"] == "Verified"


# =========================================================================== #
# 2. a blocked peristaltic tube is caught by the weight check
# =========================================================================== #
def test_blocked_tube_is_caught_and_fails(dispenser, station):
    """The step count cannot see a blocked tube. The load cell can."""
    station.pumps[0].set_fault(PumpFault.PARTIAL_BLOCKAGE, 0.15)   # delivers 85%

    res = dispenser.dispense(0, 500.0, job_id="JOB-2")

    # the step count is blissfully unaware -- it reports the full commanded dose
    assert res.volume_by_steps_ml == pytest.approx(500.0, rel=1e-6)
    # the weight tells the truth
    assert res.volume_by_weight_ml == pytest.approx(425.0, rel=0.06)
    assert res.deviation_pct < -8.0
    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.DOSE_DEVIATION
    assert "blocked or worn" in res.message
    # the station reports the weight-derived volume as the truth, not the command
    assert res.dispensed_ml == pytest.approx(res.volume_by_weight_ml)
    assert res.short_ml > 50.0


def test_blocked_tube_aborts_the_whole_mix(dispenser, station):
    """A failed dose must stop the job, not be averaged away into the tank."""
    # break tank 3 (Imidacloprid) -- the SECOND chemical of three
    station.pumps[2].set_fault(PumpFault.PARTIAL_BLOCKAGE, 0.15)

    recipe = MixRecipe(area_acres=2.0, spray_rate_l_per_acre=10.0, chemicals=[
        RecipeItem("Glyphosate 41% SL"),
        RecipeItem("Imidacloprid 17.8% SL"),
        RecipeItem("Mancozeb 75% WP"),
    ], job_id="JOB-2B")

    mix = dispenser.prepare_mix(recipe)

    assert mix.verdict == "Failed"
    assert not mix.ok
    assert mix.aborted_at == "Imidacloprid 17.8% SL"
    assert mix.fault_code is FaultCode.DOSE_DEVIATION
    assert mix.requires_operator_intervention is True

    # it stopped AT the bad chemical: the third one was never dispensed
    dispensed_names = [d.chemical for d in mix.dispenses]
    assert dispensed_names == ["Glyphosate 41% SL", "Imidacloprid 17.8% SL"]
    assert mix.dispensed_ml("Mancozeb 75% WP") == 0.0
    # and the top-up water was never added either
    assert len(mix.water_fills) == 1
    assert mix.water_fills[0].purpose == "mix"
    assert len(mix.failures()) == 1


def test_worn_tube_and_air_lock_are_also_caught(dispenser, station):
    """Two other real tube failures, same detector."""
    station.pumps[1].set_fault(PumpFault.WORN_TUBE, 0.20)
    worn = dispenser.dispense(1, 600.0)
    assert worn.verdict == "Failed"
    assert worn.deviation_pct < -8.0

    station.pumps[3].set_fault(PumpFault.AIR_LOCK)
    airlock = dispenser.dispense(3, 600.0)
    assert airlock.verdict == "Failed"
    # pumping air: flow stops, so this surfaces as a dry cartridge
    assert airlock.fault_code in (FaultCode.CARTRIDGE_EMPTY, FaultCode.DOSE_DEVIATION)
    assert airlock.dispensed_ml < 100.0


def test_pump_stall_is_caught(dispenser, station):
    """A driver that never emits the pulses must not pass as a good dose."""
    station.pumps[4].set_fault(PumpFault.STALL)
    res = dispenser.dispense(4, 400.0)
    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.PUMP_STALL
    assert res.steps_executed == 0


# =========================================================================== #
# 3. load-cell noise alone must not cause false failures
# =========================================================================== #
def test_two_hundred_normal_dispenses_produce_no_false_failures(station):
    """200 healthy 100 mL doses: noise and drift must never fake a fault."""
    disp = Dispenser(station, station_id="NOISE-TEST")
    verdicts = {"Verified": 0, "Deviation_Warning": 0, "Failed": 0}
    deviations = []

    for i in range(200):
        tank = i % CARTRIDGE_COUNT
        # keep the cartridges stocked -- this test is about measurement, not stock
        station.cartridges[tank].volume_ml = CARTRIDGE_CAPACITY_L * 1000.0 * 0.6
        res = disp.dispense(tank, 100.0, job_id=f"NOISE-{i}")
        verdicts[res.verdict.value] = verdicts.get(res.verdict.value, 0) + 1
        deviations.append(res.deviation_pct)

    assert verdicts["Failed"] == 0, (
        f"false failures from noise alone: {verdicts}, "
        f"worst deviation {max(deviations, key=abs):+.2f}%")
    assert verdicts["Verified"] >= 190, verdicts
    # the comparison should be unbiased
    mean_dev = sum(deviations) / len(deviations)
    assert abs(mean_dev) < 1.0, f"biased comparison, mean deviation {mean_dev:+.3f}%"
    assert max(abs(d) for d in deviations) < 8.0


def test_pure_load_cell_noise_does_not_trip_the_check(station):
    """Isolate the load cell: a perfect pump, so every bit of deviation seen is
    measurement noise and drift. 120 doses, zero failures, zero warnings."""
    for pump in station.pumps:
        pump.delivery_error_sd = 0.0           # ideal pump
    disp = Dispenser(station, station_id="NOISE-ONLY")

    verdicts = []
    for i in range(120):
        tank = i % CARTRIDGE_COUNT
        station.cartridges[tank].volume_ml = CARTRIDGE_CAPACITY_L * 1000.0 * 0.6
        res = disp.dispense(tank, 150.0)
        verdicts.append(res.verdict.value)

    assert verdicts.count("Failed") == 0
    assert verdicts.count("Verified") == len(verdicts), (
        f"load-cell noise alone produced non-Verified results: "
        f"{set(verdicts)}")


# =========================================================================== #
# 4. density matters
# =========================================================================== #
def test_same_weight_drop_different_density_gives_different_volume():
    """The weight-based estimate is weight / density, so the density is
    load-bearing: 1000 g of Sulphur 80% WDG is far less liquid than 1000 g of
    Propiconazole 25% EC."""
    reg = ChemicalRegistry.defaults()
    light = reg.get("Propiconazole 25% EC")    # 1.04 kg/L
    heavy = reg.get("Sulphur 80% WDG")         # 1.45 kg/L

    drop_g = 1000.0
    v_light = light.ml_for_grams(drop_g)
    v_heavy = heavy.ml_for_grams(drop_g)

    assert v_light == pytest.approx(1000.0 / 1.04, rel=1e-9)   # 961.5 mL
    assert v_heavy == pytest.approx(1000.0 / 1.45, rel=1e-9)   # 689.7 mL
    assert v_light > v_heavy
    assert v_light / v_heavy == pytest.approx(1.45 / 1.04, rel=1e-9)
    # a ~39% difference -- far beyond any tolerance, so a wrong density is fatal
    assert (v_light - v_heavy) / v_heavy > 0.3


def test_density_is_applied_per_cartridge_in_a_real_dispense(dispenser, station):
    """Dispense the same volume of two very different liquids: the grams differ by
    the density ratio, yet both derive back to the right volume."""
    glypho = dispenser.dispense(0, 1000.0)     # 1.17 kg/L
    sulphur = dispenser.dispense(6, 1000.0)    # 1.45 kg/L

    assert glypho.verdict == "Verified"
    assert sulphur.verdict == "Verified"

    # raw readings are genuinely different...
    assert glypho.weight_delta_g == pytest.approx(1170.0, rel=0.03)
    assert sulphur.weight_delta_g == pytest.approx(1450.0, rel=0.03)
    assert sulphur.weight_delta_g - glypho.weight_delta_g > 200.0

    # ...but both resolve to the same volume
    assert glypho.volume_by_weight_ml == pytest.approx(1000.0, rel=0.03)
    assert sulphur.volume_by_weight_ml == pytest.approx(1000.0, rel=0.03)

    # and using the wrong density would have broken the check outright
    wrong = sulphur.weight_delta_g / 1.17      # sulphur's grams, glyphosate's density
    wrong_deviation_pct = 100.0 * (wrong - 1000.0) / 1000.0
    assert abs(wrong_deviation_pct) > sulphur.fail_tolerance_pct


def test_unknown_chemical_density_is_refused(station):
    """No density, no verification -- the dispenser must refuse, not guess 1.0."""
    reg = ChemicalRegistry.defaults()
    disp = Dispenser(station, registry=reg)
    station.cartridges[0].chemical = Chemical(
        name="Mystery Brew 50% XX", density_kg_per_l=1.1,
        dose_ml_per_acre=100.0, chem_type="Unknown")       # not in the registry
    res = disp.dispense(0, 200.0)
    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.UNKNOWN_DENSITY


# =========================================================================== #
# 5. a full 8-chemical mix
# =========================================================================== #
def test_full_eight_chemical_mix_for_five_acres(dispenser, station):
    """All 8 cartridges into one 30 L load for a 5-acre block.

    6 L/acre is a real ultra-low-volume drone rate and makes 5 acres exactly one
    30 L tankful. Per-chemical rates are given explicitly (the registry's label
    rates for all 8 products together would be 5.2 L/acre of neat product, which
    no one would tank-mix).
    """
    rates = {                      # mL of formulated product per acre
        "Glyphosate 41% SL": 200.0,
        "2,4-D Amine Salt 58% SL": 150.0,
        "Imidacloprid 17.8% SL": 60.0,
        "Chlorpyrifos 20% EC": 120.0,
        "Mancozeb 75% WP": 180.0,
        "Propiconazole 25% EC": 90.0,
        "Sulphur 80% WDG": 100.0,
        "NPK 19:19:19 Soluble": 100.0,
    }
    recipe = MixRecipe(
        area_acres=5.0, spray_rate_l_per_acre=6.0, job_id="JOB-5AC",
        chemicals=[RecipeItem(n, r) for n, r in rates.items()])

    assert recipe.total_volume_ml == pytest.approx(30_000.0)
    assert recipe.total_volume_ml <= DRONE_TANK_CAPACITY_L * 1000.0

    ok, problems = dispenser.can_serve(recipe)
    assert ok, problems

    mix = dispenser.prepare_mix(recipe)

    assert mix.verdict == "Verified", mix.summary()
    assert len(mix.dispenses) == CARTRIDGE_COUNT == 8
    assert all(d.verdict == "Verified" for d in mix.dispenses)

    # right quantity of every single chemical
    for name, rate in rates.items():
        expected = rate * 5.0
        got = mix.dispensed_ml(name)
        assert got == pytest.approx(expected, rel=0.04), (
            f"{name}: expected {expected:.0f} mL, dispensed {got:.1f} mL")

    # right water volume: chemicals are mixed INTO the 30 L, so water is the balance
    expected_chem_ml = sum(rates.values()) * 5.0            # 5 000 mL
    expected_water_ml = 30_000.0 - expected_chem_ml          # 25 000 mL
    assert mix.chemical_ml_total == pytest.approx(expected_chem_ml, rel=0.03)
    assert mix.water_ml_total == pytest.approx(expected_water_ml, rel=0.03)
    assert mix.tank_ml_total == pytest.approx(30_000.0, rel=0.03)
    assert mix.tank_ml_total <= DRONE_TANK_CAPACITY_L * 1000.0 * 1.03

    # water went in before and after the chemicals (part fill, then top up)
    assert [w.purpose for w in mix.water_fills] == ["mix", "topup"]
    assert all(w.verdict.ok for w in mix.water_fills)

    # every dose produced an auditable log row with both raw readings
    rows = mix.log_rows()
    assert len(rows) == 10          # 8 chemicals + 2 water
    chem_rows = [r for r in rows if r["chemical_name"] != "Water"]
    assert len(chem_rows) == 8
    for r in chem_rows:
        assert r["weight_before_g"] > r["weight_after_g"]
        assert r["volume_by_steps_ml"] > 0 and r["volume_by_weight_ml"] > 0
        assert r["verdict"] == "Verified"


# =========================================================================== #
# 6. partial refill for the remaining area
# =========================================================================== #
def test_partial_refill_dispenses_proportionally_less(dispenser, station):
    """After the drone sprays part of the field, the refill is scaled to what is
    actually left -- not another full load."""
    recipe = MixRecipe(area_acres=3.0, spray_rate_l_per_acre=10.0, job_id="JOB-6",
                       chemicals=[RecipeItem("Glyphosate 41% SL"),
                                  RecipeItem("Mancozeb 75% WP")])

    full = dispenser.prepare_mix(recipe)
    assert full.verdict == "Verified"
    station.dock.drain_tank()                      # drone sprayed 1.8 of 3.0 acres

    remaining_acres = 1.2
    plan = dispenser.refill_plan(recipe, remaining_acres)
    assert plan["area_acres"] == pytest.approx(1.2)
    assert plan["total_volume_l"] == pytest.approx(12.0)

    refill = dispenser.prepare_refill(recipe, remaining_acres, job_id="JOB-6")
    assert refill.verdict == "Verified", refill.summary()
    assert refill.recipe.area_acres == pytest.approx(1.2)

    ratio = remaining_acres / 3.0                  # 0.4
    for name in ("Glyphosate 41% SL", "Mancozeb 75% WP"):
        assert refill.dispensed_ml(name) == pytest.approx(
            full.dispensed_ml(name) * ratio, rel=0.05), name
        assert refill.dispensed_ml(name) < full.dispensed_ml(name)

    assert refill.tank_ml_total == pytest.approx(12_000.0, rel=0.04)
    assert refill.tank_ml_total < full.tank_ml_total

    # and a remainder bigger than one tankful is clamped to a single load
    clamped = remaining_area_recipe(MixRecipe(area_acres=20.0, chemicals=[],
                                              spray_rate_l_per_acre=10.0), 20.0)
    assert clamped.area_acres == pytest.approx(3.0)        # 30 L / 10 L per acre


def test_plan_loads_splits_a_field_into_tankfuls():
    recipe = MixRecipe(area_acres=7.5, spray_rate_l_per_acre=10.0,
                       chemicals=[RecipeItem("Glyphosate 41% SL")])
    loads = plan_loads(recipe)
    assert len(loads) == 3
    assert [round(l.area_acres, 3) for l in loads] == [3.0, 3.0, 1.5]
    assert sum(l.area_acres for l in loads) == pytest.approx(7.5)
    assert all(l.total_volume_ml <= DRONE_TANK_CAPACITY_L * 1000.0 + 1e-6
               for l in loads)


# =========================================================================== #
# 7. a cartridge that runs dry mid-dispense
# =========================================================================== #
def test_cartridge_running_empty_mid_dispense_is_detected(dispenser, station):
    """Physically real failure: the load cell reads 1.2 L left, but 1.0 L of that
    sits below the suction inlet, so the pump runs dry part-way through the dose.

    The station must notice DURING the dispense, abandon the remaining steps and
    report a short dose -- never short-dose the tank in silence.
    """
    cart = station.cartridges[3]                    # Chlorpyrifos 20% EC, 1.05 kg/L
    cart.volume_ml = 1200.0
    cart.dead_volume_ml = 1000.0                    # only 200 mL is reachable

    res = dispenser.dispense(3, 400.0, job_id="JOB-7")

    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.CARTRIDGE_EMPTY
    assert res.dry_segments >= 1

    # it really was short, and the station says so in millilitres
    assert res.dispensed_ml == pytest.approx(200.0, abs=25.0)
    assert res.short_ml == pytest.approx(200.0, abs=25.0)
    assert res.requested_ml == 400.0
    assert "run dry" in res.message
    assert "Short-dosed by" in res.message

    # the remaining steps were abandoned rather than pumped into a dry tube
    assert res.steps_executed < res.pump_steps_per_ml * 400.0
    assert res.steps_executed > 0

    # and it is on the record for the operator
    row = res.to_log_dict()
    assert row["fault_code"] == "cartridge_empty"
    assert row["dispensed_ml"] < row["requested_ml"]


def test_empty_cartridge_aborts_the_mix(dispenser, station):
    cart = station.cartridges[4]                    # Mancozeb
    cart.volume_ml = 1500.0
    cart.dead_volume_ml = 1300.0
    recipe = MixRecipe(area_acres=1.0, spray_rate_l_per_acre=10.0, job_id="JOB-7B",
                       chemicals=[RecipeItem("Glyphosate 41% SL"),
                                  RecipeItem("Mancozeb 75% WP"),
                                  RecipeItem("Propiconazole 25% EC")])
    mix = dispenser.prepare_mix(recipe)
    assert mix.verdict == "Failed"
    assert mix.aborted_at == "Mancozeb 75% WP"
    assert mix.fault_code is FaultCode.CARTRIDGE_EMPTY
    assert mix.dispensed_ml("Propiconazole 25% EC") == 0.0


def test_insufficient_stock_is_refused_before_the_pump_runs(dispenser, station):
    """When the load cell already says there is not enough, do not even start."""
    station.cartridges[5].volume_ml = 200.0
    steps_before = station.pumps[5].total_steps

    res = dispenser.dispense(5, 400.0)

    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.INSUFFICIENT_STOCK
    assert res.steps_commanded == 0
    assert station.pumps[5].total_steps == steps_before     # pump never ran
    assert "refill it" in res.message

    ok, problems = dispenser.can_serve(MixRecipe(
        area_acres=1.0, spray_rate_l_per_acre=10.0,
        chemicals=[RecipeItem("Propiconazole 25% EC", 400.0)]))
    assert not ok and any("Propiconazole" in p for p in problems)


# =========================================================================== #
# 8. the controller state machine, end to end
# =========================================================================== #
class FakeDrone:
    """The other side of the database handoff.

    Does only what the real drone agent does through the DB: waits for
    `station_ready`, flies away, sprays one tankful, comes back, reports the
    remaining area against the load sequence number it was cleared for.
    """

    def __init__(self, board: InMemoryJobBoard, station, clock: SimClock) -> None:
        self.board = board
        self.station = station
        self.clock = clock
        self.flights = 0
        self.cleanings = 0
        self.seen_ready_seq: list[int] = []

    def act(self, job_id):
        flags = self.board.read_station(job_id)
        drone = self.board.read_drone(job_id)

        if flags.get("station_ready"):
            seq = int(flags.get("load_seq", 0))
            if seq and int(drone.get("returned_seq", -1)) != seq:
                self.seen_ready_seq.append(seq)
                area = float(flags.get("load_area_acres", 0.0))
                remaining_before = float(flags.get("remaining_acres", 0.0))
                self.station.dock.set_drone_present(False)      # takes off
                self.clock.sleep(900.0)                         # transit + spray
                self.station.dock.drain_tank()                  # tank sprayed empty
                self.station.dock.set_drone_present(True)       # lands again
                self.flights += 1
                self.board.drone_publish(job_id, {
                    "drone_state": "returned",
                    "returned_seq": seq,
                    "remaining_acres": max(0.0, remaining_before - area),
                    "resume_waypoint": 14 * seq,
                })
                return

        if flags.get("cleaning_water_ready") and not drone.get("cleaning_complete"):
            self.clock.sleep(180.0)                             # nozzle flush
            self.station.dock.drain_tank()
            self.cleanings += 1
            self.board.drone_publish(job_id, {"drone_state": "idle",
                                              "cleaning_complete": True})


def test_controller_runs_a_complete_two_refill_job_in_order(station):
    """7.5 acres at 10 L/acre = 75 L = three 30/30/15 L loads, i.e. two refills."""
    clock = station.clock
    board = InMemoryJobBoard(bookings=[{
        "id": "BK-2001", "field_id": "F-42", "area_acres": 7.5,
        "spray_rate_l_per_acre": 10.0,
        "chemicals": [{"name": "Glyphosate 41% SL"},
                      {"name": "Imidacloprid 17.8% SL"},
                      {"name": "Mancozeb 75% WP"}],
    }])
    ctl = StationController(station, board=board)
    ctl.telemetry = StationTelemetry(station, controller=ctl, dispenser=ctl.dispenser)
    drone = FakeDrone(board, station, clock)

    ready_while_mixing = []

    def between(state, _i):
        job_id = ctl.job.job_id if ctl.job else None
        if state in (StationState.PREPARING_MIX, StationState.REFILLING,
                     StationState.LOADING_FLUSH_WATER):
            ready_while_mixing.append(
                board.read_station(job_id).get("station_ready", False))
        drone.act(job_id)

    ctl.run(max_ticks=80, between=between,
            stop_states=(StationState.FAULT,))

    # -- the lifecycle ran in exactly the SPEC section 3 order
    assert ctl.state_sequence() == [
        "idle",
        "claiming_job",
        "preparing_mix",
        "signalling_ready",
        "awaiting_drone_return",
        "refilling",                 # refill #1 for the remaining area
        "signalling_ready",
        "awaiting_drone_return",
        "refilling",                 # refill #2
        "signalling_ready",
        "awaiting_drone_return",
        "loading_flush_water",
        "awaiting_cleaning",
        "closing_job",
        "idle",
    ]

    # -- three loads, two refills, three flights, one clean
    assert drone.flights == 3
    assert drone.cleanings == 1
    assert drone.seen_ready_seq == [1, 2, 3]

    assert len(board.closed) == 1
    closed = board.closed[0]
    assert closed["job_id"] == "BK-2001"
    assert closed["status"] == "completed"
    summary = closed["summary"]
    assert summary["loads"] == 3
    assert summary["refills"] == 2
    assert summary["sprayed_acres"] == pytest.approx(7.5)
    assert summary["remaining_acres"] == pytest.approx(0.0)
    assert summary["fault"] is None

    # -- the right total of every chemical went out over the three loads
    totals = summary["chemical_ml"]
    assert totals["Glyphosate 41% SL"] == pytest.approx(1000.0 * 7.5, rel=0.03)
    assert totals["Imidacloprid 17.8% SL"] == pytest.approx(60.0 * 7.5, rel=0.05)
    assert totals["Mancozeb 75% WP"] == pytest.approx(600.0 * 7.5, rel=0.03)

    # -- flush water was loaded and the drone confirmed the clean
    assert summary["flush_l"] == pytest.approx(5.0, rel=0.1)
    assert board.read_drone("BK-2001")["cleaning_complete"] is True
    assert board.read_station("BK-2001")["cleaning_complete"] is True

    # -- the station never told the drone it was ready while it was still mixing
    assert not any(ready_while_mixing), (
        "station_ready was set while a mix was still in progress")
    # -- and it is not ready now that the job is closed
    assert board.read_station("BK-2001")["station_ready"] is False

    # -- every dose is on the audit trail, each with both measurements
    chem_logs = [r for r in board.dispense_logs if r["chemical_name"] != "Water"]
    assert len(chem_logs) == 9          # 3 chemicals x 3 loads
    assert all(r["verdict"] in ("Verified", "Deviation_Warning") for r in chem_logs)
    assert all(r["volume_by_steps_ml"] > 0 and r["volume_by_weight_ml"] > 0
               for r in chem_logs)
    assert board.health_logs, "no station health snapshots were written"

    # -- and it went straight back to looking for the next booking
    assert ctl.state is StationState.IDLE
    assert ctl.jobs_completed == 1
    assert ctl.jobs_failed == 0
    assert ctl.job is None


def test_controller_stops_the_job_when_a_dose_cannot_be_proven(station):
    """The customer's rule: a dose that cannot be proven must stop the job."""
    clock = station.clock
    station.pumps[0].set_fault(PumpFault.PARTIAL_BLOCKAGE, 0.20)
    board = InMemoryJobBoard(bookings=[{
        "id": "BK-2002", "field_id": "F-43", "area_acres": 2.0,
        "spray_rate_l_per_acre": 10.0,
        "chemicals": [{"name": "Glyphosate 41% SL"}],
    }])
    ctl = StationController(station, board=board)
    drone = FakeDrone(board, station, clock)

    ctl.run(max_ticks=20, between=lambda s, i: drone.act(
        ctl.job.job_id if ctl.job else None),
        stop_states=(StationState.FAULT,))

    assert ctl.state is StationState.FAULT
    assert ctl.fault_message and "dose verification failed" in ctl.fault_message
    assert drone.flights == 0, "the drone was released with an unproven dose"
    assert board.read_station("BK-2002").get("station_ready") is False
    assert board.closed and board.closed[0]["status"] == "failed"
    assert ctl.jobs_failed == 1

    # the station stays parked until an operator clears it -- it must not quietly
    # pick up the next booking with a bad mix still in the drone's tank
    board.add_booking({"id": "BK-2003", "area_acres": 1.0,
                       "chemicals": [{"name": "Mancozeb 75% WP"}]})
    ctl.run(max_ticks=5)
    assert ctl.state is StationState.FAULT
    assert len(board.claims) == 1

    station.pumps[0].clear_fault()
    assert ctl.clear_fault("operator-jadhav") is StationState.IDLE
    ctl.run(max_ticks=3)
    assert ctl.state in (StationState.CLAIMING_JOB, StationState.PREPARING_MIX,
                         StationState.SIGNALLING_READY)
    assert len(board.claims) == 2


def test_controller_waits_for_the_drone_and_does_not_command_it(station):
    """Handoff is flags only: with a silent drone the station waits forever."""
    board = InMemoryJobBoard(bookings=[{
        "id": "BK-2004", "area_acres": 1.0, "spray_rate_l_per_acre": 10.0,
        "chemicals": [{"name": "Glyphosate 41% SL"}],
    }])
    ctl = StationController(station, board=board)
    ctl.run(max_ticks=15)              # no drone acting at all

    assert ctl.state is StationState.AWAITING_DRONE_RETURN
    flags = board.read_station("BK-2004")
    assert flags["station_ready"] is True
    assert flags["load_seq"] == 1
    assert not board.closed

    # a stale "returned" from an earlier load must not satisfy this one
    board.drone_publish("BK-2004", {"returned_seq": 0, "remaining_acres": 0.0})
    ctl.run(max_ticks=3)
    assert ctl.state is StationState.AWAITING_DRONE_RETURN

    board.drone_publish("BK-2004", {"returned_seq": 1, "remaining_acres": 0.0})
    ctl.tick()
    assert ctl.state is StationState.LOADING_FLUSH_WATER


def test_booking_row_translates_to_a_recipe():
    recipe = recipe_from_booking({
        "id": 91, "field_id": 7, "area_acres": 4.0, "spray_rate_l_per_acre": 8.0,
        "chemicals": [{"name": "Glyphosate 41% SL", "ml_per_acre": 900.0},
                      "Mancozeb 75% WP"],
    })
    assert recipe.job_id == "91"
    assert recipe.field_id == "7"
    assert recipe.total_volume_ml == pytest.approx(32_000.0)
    reg = ChemicalRegistry.defaults()
    doses = dict((i.name, ml) for i, ml in recipe.chemical_doses(reg))
    assert doses["Glyphosate 41% SL"] == pytest.approx(3600.0)   # override
    assert doses["Mancozeb 75% WP"] == pytest.approx(2400.0)     # label rate 600


# =========================================================================== #
# water, flush and telemetry
# =========================================================================== #
def test_water_fill_is_verified_against_the_drone_tank_level(dispenser, station):
    res = dispenser.fill_water(12.0, purpose="mix")
    assert res.verdict.ok
    assert res.flow_meter_ml == pytest.approx(12_000.0, rel=0.03)
    assert res.tank_delta_ml == pytest.approx(12_000.0, rel=0.05)
    assert abs(res.deviation_pct) <= max(res.tolerance_pct, 5.0)
    assert res.flow_pulses > 0
    assert station.water_tank.volume_ml < WATER_TANK_CAPACITY_L * 1000.0


def test_water_fill_refuses_when_no_drone_is_on_the_pad(dispenser, station):
    station.dock.set_drone_present(False)
    res = dispenser.fill_water(5.0)
    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.NO_DRONE


def test_water_fill_refuses_to_drain_the_station_tank(dispenser, station):
    station.water_tank.volume_ml = 15_000.0
    res = dispenser.fill_water(10.0)
    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.WATER_SOURCE_DRY


def test_flush_cycle_loads_clean_water_only(dispenser, station):
    res = dispenser.flush_cycle(5.0, job_id="JOB-F")
    assert res.verdict.ok
    assert res.purpose == "flush"
    assert res.flow_meter_ml == pytest.approx(5000.0, rel=0.05)
    # the station only loads the water; the drone does the flushing
    assert all(p.total_steps == 0 for p in station.pumps)


def test_telemetry_snapshot_has_everything_the_database_needs(station):
    tm = StationTelemetry(station, station_id="TEL-01")
    snap = tm.snapshot()

    assert snap["station_id"] == "TEL-01"
    assert snap["water"]["capacity_l"] == WATER_TANK_CAPACITY_L
    assert snap["water"]["level_l"] == pytest.approx(1053.0, rel=0.01)
    assert len(snap["cartridges"]) == 8
    for i, c in enumerate(snap["cartridges"]):
        assert c["tank_label"] == f"T{i + 1}"
        assert c["chemical"] == DEFAULT_LOADOUT[i]
        assert c["capacity_l"] == CARTRIDGE_CAPACITY_L
        assert c["weight_g"] > 0
        assert c["level_l"] == pytest.approx(CARTRIDGE_CAPACITY_L * 0.8, rel=0.02)
        assert c["position_mm"] is not None
        assert c["density_kg_per_l"] is not None
    assert len(snap["chargers"]) == 3
    assert snap["roof"]["position"] in ("open", "closed", "opening", "closing")
    assert snap["dock"]["drone_present"] is True
    assert "alerts" in snap and isinstance(snap["alerts"], list)

    import json
    json.loads(tm.to_json())          # must be JSON-serialisable for the DB

    # alerts react to the real state of the machine
    station.cartridges[2].volume_ml = 500.0
    station.water_tank.volume_ml = 20_000.0
    snap2 = tm.snapshot()
    codes = {a["code"] for a in snap2["alerts"]}
    assert "cartridge_critical" in codes
    assert "water_critical" in codes
    assert snap2["health"] == "critical"
    assert snap2["ready_for_job"] is False


def test_telemetry_flags_unverified_densities(station):
    """The densities shipped in the default table are indicative, and the station
    says so until an admin confirms each one against the supplier's data sheet."""
    tm = StationTelemetry(station)
    codes = [a["code"] for a in tm.snapshot()["alerts"]]
    assert codes.count("density_unverified") == 8

    reg = station.registry
    for name in DEFAULT_LOADOUT:
        reg.update_density(name, reg.get(name).density_kg_per_l, verified=True)
    assert "density_unverified" not in [a["code"] for a in tm.snapshot()["alerts"]]


def test_chemical_registry_round_trips_through_rows():
    reg = ChemicalRegistry.defaults()
    assert len(reg) >= 12
    rebuilt = ChemicalRegistry.from_rows(reg.to_rows())
    assert len(rebuilt) == len(reg)
    assert rebuilt.get("Glyphosate 41% SL").density_kg_per_l == pytest.approx(1.17)
    # admin edits an density from the web app
    rebuilt.update_density("Glyphosate 41% SL", 1.19)
    assert rebuilt.get("Glyphosate 41% SL").density_kg_per_l == pytest.approx(1.19)
    assert rebuilt.get("Glyphosate 41% SL").density_verified is True
    assert "Glyphosate 41% SL" in rebuilt
    assert reg.get("glyphosate 41% sl").name == "Glyphosate 41% SL"   # case-insensitive


# =========================================================================== #
# where the detector actually trips, and where it cannot
# =========================================================================== #
@pytest.mark.parametrize("severity_pct,expected", [
    (2.0, {"Verified"}),
    (5.0, {"Deviation_Warning"}),
    (12.0, {"Failed"}),
    (25.0, {"Failed"}),
    (50.0, {"Failed", "Deviation_Warning"}),   # 50% loss also reads as run-dry
])
def test_under_delivery_detection_boundary(severity_pct, expected):
    """Characterises the detector on a 500 mL dose: <3% passes, 3-8% warns,
    >8% fails. Measured over 10 seeds so this is behaviour, not luck."""
    seen = set()
    for seed in range(1, 11):
        hw = build_simulated_station(assignments=DEFAULT_LOADOUT,
                                     clock=SimClock(), seed=seed)
        disp = Dispenser(hw)
        hw.pumps[0].set_fault(PumpFault.PARTIAL_BLOCKAGE, severity_pct / 100.0)
        seen.add(disp.dispense(0, 500.0).verdict.value)
    assert seen <= expected, f"{severity_pct}% under-delivery gave {seen}"
    if severity_pct >= 12.0:
        assert seen == {"Failed"}


def test_dose_too_small_to_weigh_is_not_claimed_verified(dispenser, station):
    """Honesty check. A 20 mL dose of a 1.07 kg/L liquid is a 21 g change under a
    ~40 kg cartridge -- a +-2 g load cell cannot prove that to 3%. The station must
    say so instead of reporting Verified."""
    floor = dispenser.min_verifiable_ml(2)          # Imidacloprid 17.8% SL
    assert 50.0 < floor < 120.0, floor              # ~76 mL with these parameters

    small = dispenser.dispense(2, 20.0)
    assert small.verdict == "Deviation_Warning"
    assert small.fault_code is FaultCode.BELOW_VERIFICATION_LIMIT
    assert small.noise_floor_pct > 3.0
    assert "NOT weight-verifiable" in small.message
    assert f"{floor:.0f} mL" in small.message

    # a dose comfortably above the floor is properly verified
    big = dispenser.dispense(2, 300.0)
    assert big.verdict == "Verified"
    assert big.noise_floor_pct < 3.0

    # the booking-time pre-flight warns about it too
    ok, problems = dispenser.can_serve(MixRecipe(
        area_acres=0.4, spray_rate_l_per_acre=10.0,
        chemicals=[RecipeItem("Imidacloprid 17.8% SL", 60.0)]))   # 24 mL
    assert not ok
    assert any("below the" in p and "load cell can prove" in p for p in problems)


def test_a_small_dose_still_catches_a_gross_fault(dispenser, station):
    """Widening the tolerance for small doses must not blind the check entirely:
    a 15% blockage on a 40 mL dose is still caught."""
    station.pumps[2].set_fault(PumpFault.PARTIAL_BLOCKAGE, 0.15)
    res = dispenser.dispense(2, 40.0)
    assert res.verdict == "Failed"
    assert res.fault_code is FaultCode.DOSE_DEVIATION


def test_controller_works_with_plain_callables_instead_of_a_job_board(station):
    """The DB seam is just functions: no database, no JobBoard subclass needed."""
    from station.controller import CallbackJobBoard

    flags: dict = {}
    drone_flags: dict = {"returned_seq": 0}
    logs: list = []
    closed: list = []
    queue = [{"id": "CB-1", "area_acres": 1.0, "spray_rate_l_per_acre": 10.0,
              "chemicals": [{"name": "Glyphosate 41% SL"}]}]

    board = CallbackJobBoard(
        claim=lambda station_id: queue.pop(0) if queue else None,
        publish=lambda job_id, fields: flags.update(fields),
        read_drone=lambda job_id: drone_flags,
        log_dispense=logs.append,
        close_job=lambda job_id, status, summary: closed.append((job_id, status)),
    )
    ctl = StationController(station, board=board)

    ctl.run(max_ticks=6)
    assert ctl.state is StationState.AWAITING_DRONE_RETURN
    assert flags["station_ready"] is True

    drone_flags.update({"returned_seq": flags["load_seq"], "remaining_acres": 0.0})
    ctl.run(max_ticks=3)
    assert ctl.state is StationState.AWAITING_CLEANING

    drone_flags["cleaning_complete"] = True
    ctl.run(max_ticks=3)
    assert closed == [("CB-1", "completed")]
    # every dose reached the log callback with both of its measurements
    chem_rows = [r for r in logs if r["chemical_name"] != "Water"]
    water_rows = [r for r in logs if r["chemical_name"] == "Water"]
    assert chem_rows and all(
        r["volume_by_steps_ml"] > 0 and r["volume_by_weight_ml"] > 0
        for r in chem_rows)
    assert water_rows and all(
        "flow_meter_ml" in r and "tank_delta_ml" in r for r in water_rows)
