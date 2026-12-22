"""ESP32-backed hardware drivers for the base station, over WiFi.

ARCHITECTURE
------------
The base station's electronics hang off an **ESP32** on the station's WiFi. The
Python controller (this process, on a small Linux box or any machine on the same
network) owns the job logic; the ESP32 owns everything with a deadline.

That split is deliberate, and the dispense path is why. Verifying a dose means
stepping a peristaltic pump while watching an HX711 load cell, and deciding
mid-dose whether liquid is actually moving. Doing that across WiFi would put
30-200 ms of jitter — and the chance of a dropout — inside a control loop that
is metering pesticide. So:

    ESP32  (hard real time)      Python (policy, no deadline)
    ---------------------        ----------------------------
    step the stepper             which chemical, how much
    read the HX711               density lookup
    segment the dose             the two-factor verdict
    abort if flow stops          audit trail, job state machine
    report steps + weights       the booking, the farmer, the money

The ESP32 runs the dose to completion (or aborts it safely) on its own. If WiFi
drops mid-dose nothing is left half-pumped: the ESP32 finishes, latches the
result, and Python collects it when the link returns.

The classes here implement exactly the same interfaces as the simulated drivers
in `hardware.py`, so `StationController` cannot tell the difference.

WIRING (ESP32-WROOM-32, see firmware/base_station_esp32/)
---------------------------------------------------------
8 x A4988/DRV8825 stepper drivers   STEP+DIR per pump, shared ENABLE
8 x HX711 amplifiers                 shared SCK, one DOUT each (100 kg cells)
1 x water pump relay                 + hall flow meter on an interrupt pin
3 x charger slots                    relay + INA219 current/voltage sense
1 x roof actuator                    2 relays (open/close) + 2 limit switches
1 x dock                             IR presence + coupler solenoid + tank float

SECURITY
--------
Anyone on the station's WiFi could otherwise command a pesticide pump, so every
request carries a shared token in `X-Station-Token`. Put the station on its own
SSID or VLAN, not the farm's guest WiFi. The token is read from the environment
(`STATION_TOKEN`), never hard-coded.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Any, Dict, List, Optional

import httpx

from .hardware import (
    BatteryCharger, ChargerSlotStatus, Clock, DroneDock, FlowMeter, LoadCell,
    PeristalticPump, RealClock, RoofActuator, RoofPosition, WaterPump,
)

log = logging.getLogger(__name__)


class Esp32Error(RuntimeError):
    """The station controller could not be reached or refused a command."""


class Esp32Link:
    """HTTP/JSON transport to the station's ESP32. Thread-safe."""

    def __init__(self, host: str | None = None, *, port: int = 80,
                 token: str | None = None, timeout: float = 10.0,
                 retries: int = 3) -> None:
        self.base = f"http://{host or os.environ.get('STATION_HOST', 'station.local')}:{port}"
        self.token = token or os.environ.get("STATION_TOKEN", "")
        if not self.token:
            log.warning("STATION_TOKEN is not set: the ESP32 will reject every command")
        self.retries = retries
        self._http = httpx.Client(timeout=timeout)
        self._lock = threading.Lock()

    def request(self, method: str, path: str, **kw) -> Dict[str, Any]:
        url = f"{self.base}{path}"
        headers = {"X-Station-Token": self.token, "Content-Type": "application/json"}
        last: Exception | None = None
        for attempt in range(self.retries):
            try:
                with self._lock:          # one in-flight command at a time
                    r = self._http.request(method, url, headers=headers, **kw)
            except httpx.HTTPError as exc:
                last = exc
                if attempt + 1 < self.retries:
                    continue
                raise Esp32Error(f"cannot reach the base station at {self.base}: {exc}") from exc
            if r.status_code == 401:
                raise Esp32Error("the ESP32 rejected the station token")
            if r.status_code >= 400:
                raise Esp32Error(f"{method} {path} failed: HTTP {r.status_code} {r.text[:200]}")
            try:
                return r.json() if r.content else {}
            except ValueError as exc:
                raise Esp32Error(f"{path} returned non-JSON: {r.text[:200]}") from exc
        raise Esp32Error(f"gave up after {self.retries} attempts: {last}")

    def get(self, path: str) -> Dict[str, Any]:
        return self.request("GET", path)

    def post(self, path: str, body: Dict[str, Any] | None = None) -> Dict[str, Any]:
        return self.request("POST", path, json=body or {})

    def status(self) -> Dict[str, Any]:
        """One round trip for the whole station — used by the telemetry loop."""
        return self.get("/status")

    def ping(self) -> bool:
        try:
            self.get("/ping")
            return True
        except Esp32Error:
            return False

    def close(self) -> None:
        self._http.close()


# --------------------------------------------------------------------------- #
# Pumps and scales
# --------------------------------------------------------------------------- #

class Esp32PeristalticPump(PeristalticPump):
    """One of the 8 peristaltic pumps, driven by a stepper on the ESP32."""

    def __init__(self, link: Esp32Link, index: int, steps_per_ml: float = 200.0,
                 max_ml_per_min: float = 1500.0) -> None:
        self.link = link
        self.index = int(index)
        self._steps_per_ml = float(steps_per_ml)
        self.max_ml_per_min = float(max_ml_per_min)
        self._total = 0

    def run_steps(self, steps: int, step_rate_hz: Optional[float] = None) -> int:
        body: Dict[str, Any] = {"steps": int(steps)}
        if step_rate_hz:
            body["rate_hz"] = float(step_rate_hz)
        res = self.link.post(f"/pump/{self.index}/run", body)
        actual = int(res.get("steps_actual", 0))
        self._total = int(res.get("total_steps", self._total + actual))
        return actual

    def stop(self) -> None:
        self.link.post(f"/pump/{self.index}/stop")

    def is_running(self) -> bool:
        return bool(self.link.get(f"/pump/{self.index}").get("running", False))

    def total_steps(self) -> int:
        try:
            self._total = int(self.link.get(f"/pump/{self.index}").get("total_steps", self._total))
        except Esp32Error:
            pass                                   # keep the last known count
        return self._total

    def steps_for_ml(self, millilitres: float) -> int:
        return int(round(float(millilitres) * self._steps_per_ml))

    def ml_for_steps(self, steps: int) -> float:
        return float(steps) / self._steps_per_ml

    @property
    def steps_per_ml(self) -> float:
        return self._steps_per_ml

    @steps_per_ml.setter
    def steps_per_ml(self, v: float) -> None:
        self._steps_per_ml = float(v)


class Esp32LoadCell(LoadCell):
    """One HX711 under a cartridge. Grams are converted on the ESP32."""

    def __init__(self, link: Esp32Link, index: int, nominal_noise_g: float = 2.0) -> None:
        self.link = link
        self.index = int(index)
        self._noise = float(nominal_noise_g)

    def read_grams(self) -> float:
        return float(self.link.get(f"/scale/{self.index}").get("grams", 0.0))

    def read_average(self, samples: int = 10, settle_s: float = 0.0) -> float:
        res = self.link.post(f"/scale/{self.index}/read",
                             {"samples": int(samples), "settle_ms": int(settle_s * 1000)})
        return float(res.get("grams", 0.0))

    def tare(self, samples: int = 20) -> float:
        return float(self.link.post(f"/scale/{self.index}/tare",
                                    {"samples": int(samples)}).get("tare_g", 0.0))

    def is_stable(self) -> bool:
        return bool(self.link.get(f"/scale/{self.index}").get("stable", False))

    @property
    def nominal_noise_g(self) -> float:
        """Measured on the bench from 100 static readings, not guessed."""
        return self._noise

    @nominal_noise_g.setter
    def nominal_noise_g(self, v: float) -> None:
        self._noise = float(v)


def esp32_dispense(link: Esp32Link, index: int, steps: int, *,
                   rate_hz: float = 800.0, segments: int = 8,
                   min_delta_g: float = 3.0) -> Dict[str, Any]:
    """Run one segmented dose entirely on the ESP32 and collect the evidence.

    The ESP32 splits `steps` into `segments` chunks and weighs between each. If a
    chunk moves less than `min_delta_g`, liquid has stopped flowing — a blocked
    tube or an empty cartridge — and it abandons the remaining steps instead of
    grinding away at a dry tube. That decision has to be local: it cannot wait
    for a WiFi round trip.

    Returns the raw evidence only. The verdict is Python's job, because only
    Python knows the chemical's density.
    """
    return link.post(f"/dispense/{index}", {
        "steps": int(steps), "rate_hz": float(rate_hz),
        "segments": int(segments), "min_delta_g": float(min_delta_g),
    })


# --------------------------------------------------------------------------- #
# Water
# --------------------------------------------------------------------------- #

class Esp32WaterPump(WaterPump):
    def __init__(self, link: Esp32Link, nominal_lpm: float = 20.0,
                 clock: Optional[Clock] = None) -> None:
        self.link = link
        self._lpm = float(nominal_lpm)
        self.clock = clock or RealClock()

    def start(self) -> None:
        self.link.post("/water/start")

    def stop(self) -> None:
        self.link.post("/water/stop")

    def run_for(self, seconds: float) -> None:
        # Timed on the ESP32, so the pump still stops if the link drops.
        self.link.post("/water/run", {"seconds": float(seconds)})

    def is_running(self) -> bool:
        return bool(self.link.get("/water").get("running", False))

    @property
    def nominal_lpm(self) -> float:
        return self._lpm


class Esp32FlowMeter(FlowMeter):
    def __init__(self, link: Esp32Link, pulses_per_litre: float = 450.0) -> None:
        self.link = link
        self.pulses_per_litre = float(pulses_per_litre)

    def reset(self) -> None:
        self.link.post("/flow/reset")

    def pulses(self) -> int:
        return int(self.link.get("/flow").get("pulses", 0))

    def litres(self) -> float:
        return self.pulses() / self.pulses_per_litre

    def millilitres(self) -> float:
        return self.litres() * 1000.0


# --------------------------------------------------------------------------- #
# Charger, roof, dock
# --------------------------------------------------------------------------- #

class Esp32BatteryCharger(BatteryCharger):
    def __init__(self, link: Esp32Link, slots: int = 3) -> None:
        self.link = link
        self.slots = int(slots)

    def status(self, slot: int) -> ChargerSlotStatus:
        return self._to_status(self.link.get(f"/charger/{int(slot)}"))

    def all_status(self) -> List[ChargerSlotStatus]:
        rows = self.link.get("/charger").get("slots", [])
        return [self._to_status(r) for r in rows]

    def start_charge(self, slot: int) -> None:
        self.link.post(f"/charger/{int(slot)}/start")

    def stop_charge(self, slot: int) -> None:
        self.link.post(f"/charger/{int(slot)}/stop")

    @staticmethod
    def _to_status(r: Dict[str, Any]) -> ChargerSlotStatus:
        return ChargerSlotStatus(
            slot=int(r.get("slot", 0)),
            battery_id=r.get("battery_id"),
            present=bool(r.get("present", False)),
            charging=bool(r.get("charging", False)),
            voltage=float(r.get("voltage", 0.0)),
            current_a=float(r.get("current_a", 0.0)),
            percentage=float(r.get("percentage", 0.0)),
            temperature_c=float(r.get("temperature_c", 25.0)),
        )


class Esp32RoofActuator(RoofActuator):
    def __init__(self, link: Esp32Link, clock: Optional[Clock] = None) -> None:
        self.link = link
        self.clock = clock or RealClock()

    def open(self, block: bool = True) -> RoofPosition:
        return self._pos(self.link.post("/roof/open", {"block": bool(block)}))

    def close(self, block: bool = True) -> RoofPosition:
        return self._pos(self.link.post("/roof/close", {"block": bool(block)}))

    def position(self) -> RoofPosition:
        return self._pos(self.link.get("/roof"))

    @property
    def travel(self) -> float:
        return float(self.link.get("/roof").get("travel", 0.0))

    @staticmethod
    def _pos(r: Dict[str, Any]) -> RoofPosition:
        raw = str(r.get("position", "closed")).lower()
        for p in RoofPosition:
            if p.value.lower() == raw:
                return p
        return RoofPosition.CLOSED


class Esp32DroneDock(DroneDock):
    """Pad sensors: is the drone there, is the filler coupled, how full is it."""

    def __init__(self, link: Esp32Link) -> None:
        self.link = link

    def drone_present(self) -> bool:
        return bool(self.link.get("/dock").get("drone_present", False))

    def tank_level_ml(self) -> float:
        return float(self.link.get("/dock").get("tank_level_ml", 0.0))

    def coupler_engaged(self) -> bool:
        return bool(self.link.get("/dock").get("coupler_engaged", False))

    def engage_coupler(self) -> bool:
        return bool(self.link.post("/dock/couple").get("coupler_engaged", False))

    def release_coupler(self) -> None:
        self.link.post("/dock/release")

    def accept_ml(self, millilitres: float) -> float:
        res = self.link.post("/dock/fill", {"millilitres": float(millilitres)})
        return float(res.get("accepted_ml", 0.0))


# --------------------------------------------------------------------------- #

def build_esp32_station(host: str | None = None, *, token: str | None = None,
                        cartridges: int = 8, charger_slots: int = 3,
                        steps_per_ml: float = 200.0):
    """Build the real hardware set behind one ESP32.

    Mirrors `hardware.build_station(simulated=True)`, so swapping between the
    simulator and the real station is a single call site.
    """
    link = Esp32Link(host, token=token)
    if not link.ping():
        raise Esp32Error(
            f"no answer from the base station at {link.base}. Check the ESP32 is "
            "powered, joined to the station WiFi, and that STATION_HOST is right.")
    return {
        "link": link,
        "pumps": [Esp32PeristalticPump(link, i, steps_per_ml) for i in range(1, cartridges + 1)],
        "scales": [Esp32LoadCell(link, i) for i in range(1, cartridges + 1)],
        "water_pump": Esp32WaterPump(link),
        "flow_meter": Esp32FlowMeter(link),
        "charger": Esp32BatteryCharger(link, charger_slots),
        "roof": Esp32RoofActuator(link),
        "dock": Esp32DroneDock(link),
    }
