"""The drone companion's link to the cloud: telemetry up, commands down.

Runs on the Raspberry Pi bolted to the aircraft, alongside the flight-controller
link. Two jobs:

1. Push state to Supabase so the operator's and the farmer's screens are live.
2. Pull operator commands out of `drone_commands` and hand them to the flight
   backend, writing the outcome back.

It is also the drone's half of the handshake with the base station. Neither
commands the other: both write flags on the `operations` row and wait. The
station stamps each load with `load_seq`; the drone echoes it in `returned_seq`
when it lands, so a stale flag from the previous load cannot be mistaken for the
drone being home this time.

Designed for a bad link. Every network call can fail without stopping the
flight: telemetry is best-effort, and a command that cannot be acknowledged is
simply not executed. The aircraft's safety never depends on this module.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from .client import SupabaseClient, SupabaseError

log = logging.getLogger(__name__)

# Commands the operator may send. Anything else is rejected rather than guessed.
KNOWN_COMMANDS = {
    "arm", "disarm", "takeoff", "land", "rtl", "set_mode", "goto",
    "upload_mission", "download_mission", "set_current_wp", "start_mission",
    "pause", "resume", "sprayer_on", "sprayer_off", "set_param", "set_servo",
    "emergency_stop",
}


class DroneLink:
    """Cloud side of the drone agent. Thread-safe; start()/stop() own a thread."""

    def __init__(self, client: SupabaseClient, drone_id: int,
                 *, telemetry_hz: float = 0.5, command_poll_s: float = 2.0) -> None:
        self.db = client
        self.drone_id = int(drone_id)
        self.telemetry_period = 1.0 / max(telemetry_hz, 0.05)
        self.command_poll_s = command_poll_s

        self.operation_id: Optional[int] = None
        self.booking_id: Optional[int] = None

        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._state_fn: Optional[Callable[[], Dict[str, Any]]] = None
        self._command_fn: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None
        self._last_flight_log = 0.0
        self._consecutive_failures = 0

    # ------------------------------------------------------------ wiring ---

    def bind(self, state_fn: Callable[[], Dict[str, Any]],
             command_fn: Callable[[str, Dict[str, Any]], Dict[str, Any]]) -> None:
        """Attach the flight backend.

        `state_fn()` returns the current telemetry dict.
        `command_fn(name, params)` executes one operator command and returns a
        result dict; raising is treated as a failed command, not a crash.
        """
        self._state_fn = state_fn
        self._command_fn = command_fn

    def set_job(self, operation_id: Optional[int], booking_id: Optional[int]) -> None:
        self.operation_id = operation_id
        self.booking_id = booking_id

    # ------------------------------------------------------- telemetry ------

    def push_state(self, state: Dict[str, Any]) -> bool:
        """Upsert `drone_state`. Best-effort: returns False instead of raising."""
        row = {
            "drone_id": self.drone_id,
            "operation_id": self.operation_id,
            "booking_id": self.booking_id,
            "online": True,
            "armed": bool(state.get("armed", False)),
            "flight_mode": state.get("flight_mode") or state.get("mode"),
            "phase": state.get("phase"),
            "gps_lat": state.get("lat"),
            "gps_lng": state.get("lon"),
            "altitude_m": state.get("alt_agl", state.get("altitude_m")),
            "heading_deg": state.get("heading"),
            "groundspeed_mps": state.get("groundspeed"),
            "battery_pct": _int_or_none(state.get("battery_pct")),
            "battery_v": state.get("battery_v"),
            "gps_sats": _int_or_none(state.get("gps_sats")),
            "gps_fix_type": _int_or_none(state.get("gps_fix_type")),
            "tank_level_l": state.get("tank_l"),
            "spraying": bool(state.get("spraying", False)),
            "wp_seq": _int_or_none(state.get("wp_seq")),
            "wp_total": _int_or_none(state.get("wp_total")),
            "last_heartbeat": "now()",
        }
        try:
            self.db.upsert("drone_state", {k: v for k, v in row.items() if v is not None},
                           on_conflict="drone_id")
            self._consecutive_failures = 0
            return True
        except SupabaseError as exc:
            self._consecutive_failures += 1
            # Log the first failure and then every tenth, so a long outage does
            # not fill the Pi's disk with identical lines.
            if self._consecutive_failures == 1 or self._consecutive_failures % 10 == 0:
                log.warning("telemetry push failed (%d in a row): %s",
                            self._consecutive_failures, exc)
            return False

    def log_flight_point(self, state: Dict[str, Any]) -> None:
        """Append to `drone_flight_logs` — the black box, written at 1 Hz."""
        row = {
            "drone_id": self.drone_id,
            "booking_id": self.booking_id,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "telemetry_source": "companion",
            "gps_lat": state.get("lat"), "gps_lng": state.get("lon"),
            "altitude_meters": state.get("alt_agl"), "alt_msl": state.get("alt_msl"),
            "speed_mps": state.get("groundspeed"), "heading_deg": state.get("heading"),
            "roll_deg": state.get("roll"), "pitch_deg": state.get("pitch"),
            "yaw_deg": state.get("yaw"),
            "voltage_total": state.get("battery_v"),
            "current_amps": state.get("battery_a"),
            "remaining_percentage": _int_or_none(state.get("battery_pct")),
            "gps_sats": _int_or_none(state.get("gps_sats")),
            "gps_fix_type": _int_or_none(state.get("gps_fix_type")),
            "armed": bool(state.get("armed", False)),
            "flight_mode": state.get("flight_mode"),
            "wp_seq": _int_or_none(state.get("wp_seq")),
            "wp_dist_m": state.get("wp_dist_m"),
        }
        try:
            self.db.insert("drone_flight_logs",
                           {k: v for k, v in row.items() if v is not None},
                           returning=False)
        except SupabaseError as exc:
            log.debug("flight log point dropped: %s", exc)

    # -------------------------------------------------------- handshake ----

    def publish(self, fields: Dict[str, Any]) -> bool:
        """Write the drone's flags on the operation row."""
        if self.operation_id is None:
            return False
        allowed = {
            "returned_seq", "remaining_acres", "sprayed_acres",
            "resume_waypoint_index", "total_waypoints", "cleaning_complete",
            "drone_fault", "drone_requests_refill", "drone_docked",
            "sorties_flown", "tank_level_l", "current_phase",
            "spray_progress_percent", "refill_cycle", "status",
        }
        patch = {k: v for k, v in fields.items() if k in allowed}
        if not patch:
            return False
        try:
            self.db.update("operations", {"operation_id": f"eq.{self.operation_id}"}, patch)
            return True
        except SupabaseError as exc:
            log.warning("could not publish drone flags: %s", exc)
            return False

    def read_station(self) -> Dict[str, Any]:
        """Read the station's flags: is the mix ready, which load is it."""
        if self.operation_id is None:
            return {}
        try:
            rows = self.db.select(
                "operations", {"operation_id": f"eq.{self.operation_id}"},
                select="station_ready,load_seq,load_area_acres,cleaning_water_ready,"
                       "station_phase,station_fault,refill_cycle,drone_docked")
        except SupabaseError as exc:
            log.debug("station flags unavailable: %s", exc)
            return {}
        if not rows:
            return {}
        row = rows[0]
        if row.get("load_area_acres") is not None:
            row["load_area_acres"] = float(row["load_area_acres"])
        return row

    def wait_for_station(self, predicate: Callable[[Dict[str, Any]], bool],
                         timeout_s: float = 1800.0, poll_s: float = 3.0) -> Dict[str, Any]:
        """Block until the station's flags satisfy `predicate`, or time out.

        Raises TimeoutError. The caller decides what that means — on a real
        aircraft, sitting on the pad waiting for a mix is safe; being airborne
        and waiting is not, and the sortie logic must not call this in flight.
        """
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            flags = self.read_station()
            if flags and predicate(flags):
                return flags
            if self._stop.wait(poll_s):
                raise TimeoutError("link stopped while waiting for the base station")
        raise TimeoutError(f"base station did not respond within {timeout_s:.0f}s")

    # --------------------------------------------------------- commands ----

    def poll_commands(self) -> int:
        """Execute any pending operator commands. Returns how many were run."""
        if self._command_fn is None:
            return 0
        try:
            rows = self.db.select(
                "drone_commands",
                {"drone_id": f"eq.{self.drone_id}", "state": "eq.Pending"},
                order="issued_at.asc", limit=10)
        except SupabaseError as exc:
            log.debug("command poll failed: %s", exc)
            return 0

        done = 0
        for cmd in rows:
            cid = cmd["command_id"]
            name = str(cmd.get("command") or "")
            params = cmd.get("params") or {}

            # Expired commands are never executed: an operator who pressed
            # "takeoff" three minutes ago and lost the link does not want it
            # acted on now.
            expires = cmd.get("expires_at")
            if expires and _is_past(expires):
                self._finish(cid, "Expired", error="command expired before the drone saw it")
                continue

            if name not in KNOWN_COMMANDS:
                self._finish(cid, "Rejected", error=f"unknown command {name!r}")
                continue

            try:
                self.db.update("drone_commands", {"command_id": f"eq.{cid}"},
                               {"state": "Sent", "sent_at": "now()"})
            except SupabaseError:
                continue            # someone else took it, or the link blipped

            log.info("executing operator command %s %s", name, params)
            try:
                result = self._command_fn(name, params) or {}
                self._finish(cid, "Acked", result=result)
                done += 1
            except Exception as exc:                      # noqa: BLE001
                log.error("command %s failed: %s", name, exc)
                self._finish(cid, "Failed", error=str(exc)[:500])
        return done

    def _finish(self, command_id: int, state: str, *,
                result: Dict[str, Any] | None = None, error: str | None = None) -> None:
        patch: Dict[str, Any] = {"state": state, "completed_at": "now()"}
        if result is not None:
            patch["result"] = result
        if error:
            patch["error_text"] = error
        try:
            self.db.update("drone_commands", {"command_id": f"eq.{command_id}"}, patch)
        except SupabaseError as exc:
            log.warning("could not record outcome of command %s: %s", command_id, exc)

    # ------------------------------------------------------------- loop ----

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="drone-cloud-link", daemon=True)
        self._thread.start()
        log.info("cloud link started for drone %s", self.drone_id)

    def stop(self, mark_offline: bool = True) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5)
        if mark_offline:
            try:
                self.db.upsert("drone_state",
                               {"drone_id": self.drone_id, "online": False},
                               on_conflict="drone_id")
            except SupabaseError:
                pass
        log.info("cloud link stopped")

    def _run(self) -> None:
        next_telemetry = 0.0
        next_commands = 0.0
        while not self._stop.is_set():
            now = time.time()
            if self._state_fn and now >= next_telemetry:
                next_telemetry = now + self.telemetry_period
                try:
                    state = self._state_fn()
                except Exception as exc:                  # noqa: BLE001
                    log.warning("could not read flight state: %s", exc)
                    state = {}
                if state:
                    self.push_state(state)
                    if now - self._last_flight_log >= 1.0:
                        self._last_flight_log = now
                        self.log_flight_point(state)
            if now >= next_commands:
                next_commands = now + self.command_poll_s
                self.poll_commands()
            self._stop.wait(0.2)


# --------------------------------------------------------------- helpers ---

def _int_or_none(v: Any) -> Optional[int]:
    try:
        return int(round(float(v)))
    except (TypeError, ValueError):
        return None


def _is_past(iso: str) -> bool:
    """True if an ISO timestamp from PostgREST is in the past."""
    from datetime import datetime, timezone
    try:
        t = iso.replace("Z", "+00:00")
        dt = datetime.fromisoformat(t)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt < datetime.now(timezone.utc)
    except ValueError:
        return False
