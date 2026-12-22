"""``SimBackend`` -- a kinematic flight model for the HecTerra spray drone.

SPEC section 6: the ArduPilot SITL binary cannot be executed in this build
environment, so the flight layer is exercised against this model instead.  It is
a real simulation, not a stub:

* position is integrated from velocity on a WGS84-scaled local tangent plane
  (east/north/up metres about the home point);
* horizontal velocity is slewed towards the commanded leg direction under an
  acceleration limit, so corners are flown as arcs the way a real multicopter
  flies them, and the cornering speed is capped from the turn angle and the
  acceptance radius the way ArduPilot's WPNAV does it;
* climb/descent rates, yaw slew rate and cruise speed are all configurable and
  separately limited;
* missions are flown item by item, honouring NAV_TAKEOFF, NAV_WAYPOINT,
  NAV_LAND, RETURN_TO_LAUNCH, DO_CHANGE_SPEED, DO_SET_SERVO and DO_SPRAYER;
* the battery drains from a current model that depends on climb rate, forward
  speed and the spray pump, and the pack voltage sags under load;
* GNSS is reported with a fix type, satellite count, HDOP and metre-level
  position noise.

The model runs on its own thread with a **fixed integration step** and a
configurable ``time_multiplier``, so a twenty-minute flight finishes in a few
seconds of wall clock and the physics is bit-for-bit reproducible for a given
seed regardless of how loaded the host is.

All timeouts on the :class:`~drone.backend.FlightBackend` API are *vehicle*
seconds; :attr:`SimBackend.time_scale` converts them to wall clock.
"""

from __future__ import annotations

import math
import random
import threading
import time
from dataclasses import dataclass
from typing import Sequence

from drone.backend import (
    FRAME_GLOBAL,
    MAV_CMD_DO_CHANGE_SPEED,
    MAV_CMD_DO_SET_SERVO,
    MAV_CMD_DO_SPRAYER,
    MAV_CMD_NAV_LAND,
    MAV_CMD_NAV_LOITER_UNLIM,
    MAV_CMD_NAV_RETURN_TO_LAUNCH,
    MAV_CMD_NAV_TAKEOFF,
    MAV_CMD_NAV_WAYPOINT,
    CommandRejected,
    DroneState,
    FlightBackend,
    MissionItem,
    StateObserver,
    StatusText,
    meters_per_degree,
)

__all__ = ["SimConfig", "SimBackend", "TrackSample", "WaypointEvent"]

GRAVITY = 9.80665

#: Flight modes the model implements, by ArduCopter name.
MODES = ("STABILIZE", "ALT_HOLD", "LOITER", "GUIDED", "AUTO", "RTL", "LAND", "BRAKE")


@dataclass(frozen=True, slots=True)
class TrackSample:
    """One logged point of the flown ground track (recorded on the sim thread)."""

    t: float
    lat: float
    lon: float
    alt_agl_m: float
    groundspeed_mps: float
    heading_deg: float
    mode: str
    mission_seq: int
    sprayer_on: bool
    battery_pct: float


@dataclass(frozen=True, slots=True)
class WaypointEvent:
    """Recorded the instant a mission item is completed."""

    seq: int
    command: int
    t: float
    lat: float
    lon: float
    alt_agl_m: float


@dataclass
class SimConfig:
    """Vehicle and simulator parameters.

    Defaults are sized for the customer's aircraft: ~2 m rotor diameter
    quadcopter, 30 L tank, 12S pack (SPEC sections 1-2).
    """

    # home / origin
    home_lat: float = 18.5204
    home_lon: float = 73.8567
    home_alt_msl_m: float = 560.0

    # performance envelope
    cruise_speed_mps: float = 8.0
    max_speed_mps: float = 15.0
    climb_rate_mps: float = 2.5
    descent_rate_mps: float = 1.5
    accel_mps2: float = 3.0            # horizontal acceleration limit
    vert_accel_mps2: float = 2.0
    yaw_rate_dps: float = 60.0

    # guidance
    capture_radius_m: float = 3.0      # WPNAV_RADIUS
    alt_tolerance_m: float = 0.6
    rtl_alt_m: float = 30.0
    takeoff_alt_m: float = 10.0
    land_disarm_delay_s: float = 1.5

    # integration
    dt_s: float = 0.05                 # fixed step
    time_multiplier: float = 1.0       # >1 faster than real time, 0 = flat out
    #: When False, ``connect()`` does not start the clock: call
    #: :meth:`SimBackend.start_clock` after setting the vehicle up.  Commands
    #: issued before the clock starts all land at t=0, which makes a run
    #: bit-for-bit reproducible instead of merely physically reproducible.
    autostart_clock: bool = True
    seed: int = 20251222
    track_log_interval_s: float = 0.5
    max_track_samples: int = 200_000

    # battery (12S 30 Ah)
    battery_cells: int = 12
    battery_capacity_ah: float = 30.0
    hover_current_a: float = 95.0
    climb_current_gain: float = 0.45   # extra current per (m/s climb / climb_rate)
    speed_current_gain: float = 0.18   # extra current at max speed
    pump_current_a: float = 8.0
    cell_internal_ohm: float = 0.0025
    battery_start_pct: float = 100.0

    # GNSS
    gps_fix_type: int = 3
    gps_sats: int = 16
    gps_hdop: float = 0.8
    gps_noise_m: float = 0.15

    # pre-arm
    require_gps_for_arm: bool = True


class SimBackend(FlightBackend):
    """Pure-python flight model behind the :class:`FlightBackend` interface."""

    def __init__(self, config: SimConfig | None = None, **overrides) -> None:
        cfg = config or SimConfig()
        for k, v in overrides.items():
            if not hasattr(cfg, k):
                raise TypeError(f"unknown SimConfig field {k!r}")
            setattr(cfg, k, v)
        self.cfg = cfg

        self._lock = threading.RLock()
        self._rng = random.Random(cfg.seed)
        self._thread: threading.Thread | None = None
        self._running = threading.Event()
        self._connected = False

        # local tangent plane scaling about home
        self._m_lat, self._m_lon = meters_per_degree(cfg.home_lat)

        # kinematic state (ENU metres about home, z = AGL)
        self._x = 0.0
        self._y = 0.0
        self._z = 0.0
        self._vx = 0.0
        self._vy = 0.0
        self._vz = 0.0
        self._yaw = 0.0
        self._roll = 0.0
        self._pitch = 0.0

        # reported (noisy) position
        self._lat_rep = cfg.home_lat
        self._lon_rep = cfg.home_lon

        # vehicle state
        self._t = 0.0
        self._armed = False
        self._mode = "STABILIZE"
        self._sprayer = False
        self._servos: dict[int, int] = {}
        self._params: dict[str, float] = {
            "SPRAY_ENABLE": 1.0,
            "SERVO9_FUNCTION": 22.0,
            "WPNAV_SPEED": cfg.cruise_speed_mps * 100.0,
            "WPNAV_RADIUS": cfg.capture_radius_m * 100.0,
            "RTL_ALT": cfg.rtl_alt_m * 100.0,
            "BATT_CAPACITY": cfg.battery_capacity_ah * 1000.0,
            "FRAME_CLASS": 1.0,
            "SPRAY_PUMP_RATE": 10.0,
        }

        # battery
        self._consumed_mah = cfg.battery_capacity_ah * 1000.0 * (1.0 - cfg.battery_start_pct / 100.0)
        self._current_a = 0.0

        # mission
        self._mission: list[MissionItem] = []
        self._seq_index: dict[int, int] = {}
        self._mi = 0                      # index into self._mission
        self._mission_finished = False
        self._cmd_speed = cfg.cruise_speed_mps

        # guidance targets
        self._target: tuple[float, float, float] | None = None   # x, y, z
        self._stop_at_target = True
        self._next_target: tuple[float, float] | None = None
        self._land_requested_at: float | None = None
        self._rtl_phase = 0
        self._accept_radius = cfg.capture_radius_m

        # logs
        self._status: list[StatusText] = []
        self.track: list[TrackSample] = []
        self.waypoint_events: list[WaypointEvent] = []
        self._last_track_t = -1e9
        self._observers: list[StateObserver] = []
        self._observer_tuple: tuple[StateObserver, ...] = ()

        # cached snapshot so get_state() never blocks the sim thread for long
        self._snapshot = self._build_state()

    # ------------------------------------------------------------------
    # coordinate helpers
    # ------------------------------------------------------------------
    @property
    def time_scale(self) -> float:
        """Vehicle seconds per wall second (``time_multiplier``; 1000 if flat out)."""
        m = self.cfg.time_multiplier
        return 1000.0 if m <= 0 else float(m)

    def latlon_to_xy(self, lat: float, lon: float) -> tuple[float, float]:
        """Lat/lon -> local east/north metres about home."""
        return (lon - self.cfg.home_lon) * self._m_lon, (lat - self.cfg.home_lat) * self._m_lat

    def xy_to_latlon(self, x: float, y: float) -> tuple[float, float]:
        return self.cfg.home_lat + y / self._m_lat, self.cfg.home_lon + x / self._m_lon

    # ------------------------------------------------------------------
    # lifecycle
    # ------------------------------------------------------------------
    def connect(self, timeout: float = 30.0) -> bool:
        with self._lock:
            if self._connected:
                return True
            self._connected = True
            self._running.set()
            self._log(6, "SimBackend: kinematic flight model online")
            self._log(6, f"home {self.cfg.home_lat:.7f},{self.cfg.home_lon:.7f} "
                         f"alt {self.cfg.home_alt_msl_m:.0f} m MSL")
        if self.cfg.autostart_clock:
            self.start_clock(timeout=timeout)
        return True

    def start_clock(self, timeout: float = 30.0) -> bool:
        """Start the integration thread (see ``SimConfig.autostart_clock``)."""
        if self._thread is not None and self._thread.is_alive():
            return True
        self._running.set()
        self._thread = threading.Thread(target=self._run, name="sim-flight", daemon=True)
        self._thread.start()
        # wait for the first integration step so get_state() is meaningful
        deadline = time.monotonic() + max(1.0, timeout / self.time_scale)
        while self.get_state().time_s <= 0.0 and time.monotonic() < deadline:
            time.sleep(0.001)
        return True

    def close(self) -> None:
        self._running.clear()
        th = self._thread
        if th is not None and th.is_alive():
            th.join(timeout=5.0)
        self._thread = None
        with self._lock:
            self._connected = False
            self._log(6, "SimBackend: closed")

    @property
    def connected(self) -> bool:
        with self._lock:
            return self._connected

    # ------------------------------------------------------------------
    # telemetry
    # ------------------------------------------------------------------
    def get_state(self) -> DroneState:
        with self._lock:
            return self._snapshot

    def add_state_observer(self, callback: StateObserver) -> None:
        with self._lock:
            if callback not in self._observers:
                self._observers.append(callback)
                self._observer_tuple = tuple(self._observers)

    def remove_state_observer(self, callback: StateObserver) -> None:
        with self._lock:
            if callback in self._observers:
                self._observers.remove(callback)
                self._observer_tuple = tuple(self._observers)

    def status_log(self, since: float = 0.0) -> list[StatusText]:
        with self._lock:
            return [s for s in self._status if s.time_s >= since]

    def _touch(self) -> None:
        """Refresh the cached snapshot after a command, so get_state() is current.

        Without this the snapshot would only update on the next integration
        step, which at a high time multiplier is a few milliseconds of wall
        clock later -- long enough for a caller to read a stale ``armed`` or
        ``mode`` straight after commanding it.  Must be called holding the lock.
        """
        self._snapshot = self._build_state()

    def _log(self, severity: int, text: str) -> None:
        self._status.append(StatusText(time_s=self._t, severity=severity, text=text))
        if len(self._status) > 5000:
            del self._status[:1000]

    # ------------------------------------------------------------------
    # commands
    # ------------------------------------------------------------------
    def set_mode(self, mode: str) -> bool:
        mode = mode.upper()
        if mode not in MODES:
            raise CommandRejected(f"unknown mode {mode!r}")
        with self._lock:
            if mode == self._mode:
                return True
            self._mode = mode
            self._log(6, f"mode -> {mode}")
            if mode == "RTL":
                self._rtl_phase = 0
                self._target = None
            if mode == "LAND":
                self._land_requested_at = None
            if mode in ("LOITER", "BRAKE", "ALT_HOLD", "STABILIZE"):
                self._target = None
            if mode == "GUIDED":
                # entering GUIDED in flight holds position until a target arrives
                self._target = (self._x, self._y, self._z)
                self._stop_at_target = True
                self._next_target = None
            if mode == "AUTO":
                self._mission_finished = False
            self._touch()
        return True

    def arm(self, force: bool = False, timeout: float = 15.0) -> bool:
        with self._lock:
            if self._armed:
                return True
            if not self._connected:
                raise CommandRejected("not connected")
            if not force and self.cfg.require_gps_for_arm and self.cfg.gps_fix_type < 3:
                self._log(3, "PreArm: need 3D fix")
                return False
            if not force and self._z > 0.5:
                self._log(3, "PreArm: vehicle not on the ground")
                return False
            self._armed = True
            self._log(6, "Armed")
            self._touch()
            return True

    def disarm(self, force: bool = False, timeout: float = 15.0) -> bool:
        with self._lock:
            if not self._armed:
                return True
            if not force and self._z > 0.5:
                self._log(3, "Disarm rejected: still airborne")
                return False
            self._armed = False
            self._vx = self._vy = self._vz = 0.0
            self._sprayer = False
            self._log(6, "Disarmed")
            self._touch()
            return True

    def takeoff(self, alt_m: float, timeout: float = 120.0) -> bool:
        with self._lock:
            if not self._armed:
                raise CommandRejected("takeoff before arm")
            if self._mode not in ("GUIDED", "AUTO"):
                self._mode = "GUIDED"
                self._log(6, "mode -> GUIDED")
            self._target = (self._x, self._y, float(alt_m))
            self._stop_at_target = True
            self._next_target = None
            self._log(6, f"Takeoff to {alt_m:.1f} m")
            self._touch()
        return self.wait_for_altitude(alt_m, tolerance_m=self.cfg.alt_tolerance_m, timeout=timeout)

    def goto(self, lat: float, lon: float, alt_m: float, groundspeed: float | None = None) -> bool:
        with self._lock:
            if not self._armed:
                raise CommandRejected("goto before arm")
            if self._mode != "GUIDED":
                self._mode = "GUIDED"
                self._log(6, "mode -> GUIDED")
            x, y = self.latlon_to_xy(lat, lon)
            self._target = (x, y, float(alt_m))
            self._stop_at_target = True
            self._next_target = None
            if groundspeed is not None:
                self._cmd_speed = min(max(float(groundspeed), 0.5), self.cfg.max_speed_mps)
            self._touch()
        return True

    def land(self, timeout: float = 180.0) -> bool:
        self.set_mode("LAND")
        ok = self.wait_until(lambda s: not s.armed and s.alt_agl_m < 0.5, timeout=timeout)
        return ok

    def rtl(self) -> bool:
        return self.set_mode("RTL")

    # -- missions ------------------------------------------------------
    def upload_mission(self, items: Sequence[MissionItem], timeout: float = 60.0) -> bool:
        items = list(items)
        with self._lock:
            if self._mode == "AUTO":
                # Never let a fresh mission start running between the upload and
                # the set_current_waypoint that follows it: hold here instead.
                self._mode = "GUIDED"
                self._target = (self._x, self._y, self._z)
                self._stop_at_target = True
                self._next_target = None
                self._log(5, "mission upload in AUTO: holding in GUIDED")
            self._mission = items
            self._seq_index = {it.seq: i for i, it in enumerate(items)}
            self._mi = 0
            self._mission_finished = False
            self._log(6, f"Mission uploaded: {len(items)} items")
            self._touch()
        return True

    def download_mission(self, timeout: float = 60.0) -> list[MissionItem]:
        with self._lock:
            return list(self._mission)

    def clear_mission(self, timeout: float = 15.0) -> bool:
        with self._lock:
            self._mission = []
            self._seq_index = {}
            self._mi = 0
            self._mission_finished = False
            self._log(6, "Mission cleared")
            self._touch()
        return True

    def set_current_waypoint(self, seq: int) -> bool:
        with self._lock:
            if seq in self._seq_index:
                self._mi = self._seq_index[seq]
            elif 0 <= seq < len(self._mission):
                self._mi = seq
            else:
                raise CommandRejected(f"no mission item with seq {seq}")
            self._mission_finished = False
            self._target = None
            self._log(6, f"Current waypoint -> {seq}")
            self._touch()
        return True

    def start_mission(self) -> bool:
        with self._lock:
            if not self._mission:
                raise CommandRejected("no mission loaded")
            if not self._armed:
                raise CommandRejected("start_mission before arm")
            self._mission_finished = False
            self._target = None
            self._mode = "AUTO"
            self._log(6, f"Mission start at item {self._mission[self._mi].seq}")
            self._touch()
        return True

    # -- payload -------------------------------------------------------
    def set_sprayer(self, on: bool) -> bool:
        with self._lock:
            if self._sprayer != bool(on):
                self._sprayer = bool(on)
                self._log(6, f"Sprayer {'ON' if on else 'OFF'}")
                self._touch()
        return True

    def set_servo(self, channel: int, pwm: int) -> bool:
        with self._lock:
            self._servos[int(channel)] = int(pwm)
            self._log(6, f"SERVO{channel} -> {pwm}")
            self._touch()
        return True

    def get_servo(self, channel: int) -> int | None:
        with self._lock:
            return self._servos.get(int(channel))

    # -- params --------------------------------------------------------
    def get_param(self, name: str, timeout: float = 5.0) -> float | None:
        with self._lock:
            return self._params.get(name.upper())

    def set_param(self, name: str, value: float, timeout: float = 5.0) -> bool:
        name = name.upper()
        with self._lock:
            self._params[name] = float(value)
            if name == "WPNAV_SPEED":
                self.cfg.cruise_speed_mps = float(value) / 100.0
                self._cmd_speed = self.cfg.cruise_speed_mps
            elif name == "WPNAV_RADIUS":
                self.cfg.capture_radius_m = float(value) / 100.0
            elif name == "RTL_ALT":
                self.cfg.rtl_alt_m = float(value) / 100.0
            self._log(6, f"param {name} = {value}")
        return True

    # ------------------------------------------------------------------
    # timeouts are vehicle seconds -> wall seconds (see FlightBackend.wait_until)
    # ------------------------------------------------------------------
    poll_interval = 0.004
    min_wait_wall_s = 20.0

    def sleep_sim(self, seconds: float) -> None:
        """Block for ``seconds`` of *vehicle* time."""
        t0 = self.get_state().time_s
        self.wait_until(lambda s: s.time_s - t0 >= seconds, timeout=seconds * 2 + 5.0)

    # ------------------------------------------------------------------
    # integration loop
    # ------------------------------------------------------------------
    def _run(self) -> None:
        cfg = self.cfg
        dt = cfg.dt_s
        flat_out = cfg.time_multiplier <= 0
        if flat_out:
            batch_sim = 1.0
        else:
            # at least ~2 ms of wall clock per batch, so sleep granularity does
            # not dominate at high multipliers
            batch_sim = max(dt, 0.002 * cfg.time_multiplier)
        steps = max(1, int(round(batch_sim / dt)))
        next_wall = time.monotonic()
        while self._running.is_set():
            for _ in range(steps):
                self._notify(self._step(dt))
            if flat_out:
                time.sleep(0.0002)       # yield the GIL
            else:
                next_wall += steps * dt / cfg.time_multiplier
                delay = next_wall - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                else:
                    next_wall = time.monotonic()

    # -- one integration step -------------------------------------------
    def _step(self, dt: float) -> DroneState:
        """Advance the model by exactly ``dt`` and return the new snapshot."""
        with self._lock:
            self._t += dt
            if not self._armed:
                self._vx = self._vy = self._vz = 0.0
                self._current_a = 0.5
            else:
                mode = self._mode
                if mode == "AUTO":
                    self._auto_guidance()
                elif mode == "RTL":
                    self._rtl_guidance()
                elif mode == "LAND":
                    self._land_guidance()
                elif mode == "GUIDED":
                    pass                  # target already set by goto/takeoff
                else:                     # LOITER / ALT_HOLD / STABILIZE / BRAKE
                    self._target = (self._x, self._y, self._z)
                    self._stop_at_target = True
                    self._next_target = None
                self._integrate(dt)
                self._battery(dt)
            self._update_reported_position()
            self._maybe_log_track()
            state = self._build_state()
            self._snapshot = state
            return state

    def _notify(self, state: DroneState) -> None:
        """Fan the new snapshot out to observers, outside the model lock."""
        for cb in self._observer_tuple:
            try:
                cb(state)
            except Exception as exc:                       # pragma: no cover
                with self._lock:
                    self._log(3, f"observer error: {exc!r}")

    # -- guidance --------------------------------------------------------
    def _auto_guidance(self) -> None:
        """Advance through the mission, setting the active target."""
        cfg = self.cfg
        guard = 0
        while True:
            guard += 1
            if guard > 64:               # pathological mission, stop chewing
                break
            if self._mi >= len(self._mission):
                if not self._mission_finished:
                    self._mission_finished = True
                    self._log(6, "Mission finished")
                self._target = (self._x, self._y, self._z)
                self._stop_at_target = True
                self._next_target = None
                return
            item = self._mission[self._mi]
            cmd = item.command

            # ArduPilot reserves mission index 0 for HOME and never flies it.
            # Mission Planner (and common/waypoints.py) always emit that line:
            # a NAV_WAYPOINT with current=1 and/or an absolute frame.  Skip it,
            # or the vehicle would try to descend to home altitude first.
            if (
                self._mi == 0
                and len(self._mission) > 1
                and cmd == MAV_CMD_NAV_WAYPOINT
                and (item.current == 1 or item.frame == FRAME_GLOBAL)
            ):
                self._log(6, "Mission item 0 is the home slot, skipping")
                self._mi += 1
                continue

            # --- non-navigation items execute immediately ---------------
            if cmd == MAV_CMD_DO_SPRAYER:
                self._sprayer = item.p1 >= 0.5
                self._log(6, f"Mission item {item.seq}: sprayer {'ON' if self._sprayer else 'OFF'}")
                self._complete_item(item)
                continue
            if cmd == MAV_CMD_DO_CHANGE_SPEED:
                if item.p2 > 0:
                    self._cmd_speed = min(float(item.p2), cfg.max_speed_mps)
                    self._log(6, f"Mission item {item.seq}: speed {self._cmd_speed:.1f} m/s")
                self._complete_item(item)
                continue
            if cmd == MAV_CMD_DO_SET_SERVO:
                self._servos[int(item.p1)] = int(item.p2)
                self._complete_item(item)
                continue
            if cmd == MAV_CMD_NAV_RETURN_TO_LAUNCH:
                self._complete_item(item)
                self._mode = "RTL"
                self._rtl_phase = 0
                self._target = None
                return
            if cmd == MAV_CMD_NAV_LAND:
                self._complete_item(item)
                self._mode = "LAND"
                self._land_requested_at = None
                return

            # --- navigation items --------------------------------------
            if cmd == MAV_CMD_NAV_TAKEOFF:
                self._target = (self._x, self._y, float(item.alt))
                self._stop_at_target = True
                self._next_target = None
                if abs(self._z - item.alt) <= cfg.alt_tolerance_m:
                    self._complete_item(item)
                    continue
                return

            if cmd in (MAV_CMD_NAV_WAYPOINT, MAV_CMD_NAV_LOITER_UNLIM):
                tx, ty = self.latlon_to_xy(item.lat, item.lon)
                tz = self._alt_for(item)
                self._target = (tx, ty, tz)
                nxt = self._next_nav_position(self._mi)
                self._next_target = nxt
                self._stop_at_target = nxt is None or cmd == MAV_CMD_NAV_LOITER_UNLIM
                # param2 of a NAV_WAYPOINT is its acceptance radius; spray paths
                # set it tight (1 m) so the boom switches close to the row end.
                self._accept_radius = (
                    float(item.p2) if item.p2 > 0 else cfg.capture_radius_m
                )
                dist = math.hypot(tx - self._x, ty - self._y)
                # AC_WPNav captures on the 3D distance to the destination, so a
                # pure climb leg (same lat/lon, higher alt) is actually flown.
                reached = math.hypot(dist, self._z - tz) <= self._accept_radius
                if reached and self._stop_at_target:
                    reached = math.hypot(self._vx, self._vy) < 0.6
                if reached:
                    if cmd == MAV_CMD_NAV_LOITER_UNLIM:
                        return            # park here forever
                    self._complete_item(item)
                    continue
                return

            # unknown command: skip it
            self._log(4, f"Mission item {item.seq}: unsupported command {cmd}, skipped")
            self._complete_item(item)

    def _alt_for(self, item: MissionItem) -> float:
        """Target AGL altitude for a mission item, honouring its frame."""
        if item.frame == FRAME_GLOBAL:
            return float(item.alt) - self.cfg.home_alt_msl_m
        return float(item.alt)

    def _next_nav_position(self, idx: int) -> tuple[float, float] | None:
        """East/north of the next positional nav item after ``idx``, if any."""
        for it in self._mission[idx + 1:]:
            if it.command in (MAV_CMD_NAV_WAYPOINT, MAV_CMD_NAV_LOITER_UNLIM):
                return self.latlon_to_xy(it.lat, it.lon)
            if it.command in (MAV_CMD_NAV_LAND, MAV_CMD_NAV_RETURN_TO_LAUNCH, MAV_CMD_NAV_TAKEOFF):
                return None
        return None

    def _complete_item(self, item: MissionItem) -> None:
        self.waypoint_events.append(
            WaypointEvent(
                seq=item.seq,
                command=item.command,
                t=self._t,
                lat=self._lat_rep,
                lon=self._lon_rep,
                alt_agl_m=self._z,
            )
        )
        self._mi += 1

    def _rtl_guidance(self) -> None:
        cfg = self.cfg
        if self._rtl_phase == 0:
            target_alt = max(self._z, cfg.rtl_alt_m)
            self._target = (self._x, self._y, target_alt)
            self._stop_at_target = True
            self._next_target = None
            if self._z >= min(target_alt, cfg.rtl_alt_m) - cfg.alt_tolerance_m:
                self._rtl_phase = 1
                self._log(6, "RTL: cruising home")
        if self._rtl_phase == 1:
            self._target = (0.0, 0.0, max(self._z, cfg.rtl_alt_m))
            self._stop_at_target = True
            self._next_target = None
            if math.hypot(self._x, self._y) <= cfg.capture_radius_m:
                self._rtl_phase = 2
                self._mode = "LAND"
                self._land_requested_at = None
                self._log(6, "RTL: landing")

    def _land_guidance(self) -> None:
        self._target = (self._x, self._y, 0.0)
        self._stop_at_target = True
        self._next_target = None
        if self._z <= 0.05 and abs(self._vz) < 0.2:
            if self._land_requested_at is None:
                self._land_requested_at = self._t
            elif self._t - self._land_requested_at >= self.cfg.land_disarm_delay_s:
                self._armed = False
                self._sprayer = False
                self._vx = self._vy = self._vz = 0.0
                self._log(6, "Landed, disarmed")

    # -- physics ----------------------------------------------------------
    def _corner_speed(self, tx: float, ty: float, nx: float, ny: float) -> float:
        """Speed that can be carried through a corner of radius ``capture_radius``.

        Same idea as ArduPilot's WPNAV corner limiting: the tighter the turn,
        the slower you must arrive to stay inside the acceptance radius with the
        available lateral acceleration.
        """
        inx, iny = tx - self._x, ty - self._y
        outx, outy = nx - tx, ny - ty
        in_len = math.hypot(inx, iny)
        out_len = math.hypot(outx, outy)
        if in_len < 1e-6 or out_len < 1e-6:
            return self._cmd_speed
        cos_turn = max(-1.0, min(1.0, (inx * outx + iny * outy) / (in_len * out_len)))
        turn = math.acos(cos_turn)                       # 0 = straight on
        half = turn / 2.0
        tan_half = math.tan(min(half, math.radians(85.0)))
        radius = max(self._accept_radius, 2.0)
        v = math.sqrt(self.cfg.accel_mps2 * radius / max(tan_half, 0.05))
        return min(self._cmd_speed, max(1.0, v))

    def _integrate(self, dt: float) -> None:
        cfg = self.cfg
        tx, ty, tz = self._target if self._target else (self._x, self._y, self._z)
        tz = max(0.0, tz)       # an AGL target below ground can never be reached

        # ---- horizontal ------------------------------------------------
        dx, dy = tx - self._x, ty - self._y
        dist = math.hypot(dx, dy)
        v_allow = self._cmd_speed
        if dist > 1e-6:
            if self._stop_at_target:
                v_allow = min(v_allow, math.sqrt(2.0 * cfg.accel_mps2 * max(dist - 0.05, 0.0)))
            elif self._next_target is not None:
                v_corner = self._corner_speed(tx, ty, *self._next_target)
                extra = max(0.0, dist - self._accept_radius)
                v_allow = min(v_allow, math.sqrt(v_corner * v_corner + 2.0 * cfg.accel_mps2 * extra))
            dvx = dx / dist * v_allow - self._vx
            dvy = dy / dist * v_allow - self._vy
        else:
            dvx, dvy = -self._vx, -self._vy
        dv = math.hypot(dvx, dvy)
        amax = cfg.accel_mps2 * dt
        if dv > amax and dv > 0:
            dvx *= amax / dv
            dvy *= amax / dv
        ax, ay = dvx / dt, dvy / dt
        self._vx += dvx
        self._vy += dvy

        # ---- vertical ----------------------------------------------------
        dz = tz - self._z
        if dz >= 0:
            vz_want = min(cfg.climb_rate_mps, dz / 0.8)
        else:
            vz_want = max(-cfg.descent_rate_mps, dz / 0.8)
        dvz = vz_want - self._vz
        vamax = cfg.vert_accel_mps2 * dt
        dvz = max(-vamax, min(vamax, dvz))
        self._vz += dvz

        # ---- position ------------------------------------------------------
        self._x += self._vx * dt
        self._y += self._vy * dt
        self._z = max(0.0, self._z + self._vz * dt)
        if self._z <= 0.0 and self._vz < 0:
            self._vz = 0.0

        # ---- attitude ---------------------------------------------------
        speed = math.hypot(self._vx, self._vy)
        course = math.degrees(math.atan2(self._vx, self._vy)) % 360.0 if speed > 0.3 else None
        aim = course
        if aim is None and dist > cfg.capture_radius_m:
            aim = math.degrees(math.atan2(dx, dy)) % 360.0
        if aim is not None:
            err = ((aim - self._yaw + 180.0) % 360.0) - 180.0
            step = max(-cfg.yaw_rate_dps * dt, min(cfg.yaw_rate_dps * dt, err))
            self._yaw = (self._yaw + step) % 360.0
        # body-frame tilt from the commanded horizontal acceleration
        yaw_r = math.radians(self._yaw)
        a_fwd = ax * math.sin(yaw_r) + ay * math.cos(yaw_r)
        a_rgt = ax * math.cos(yaw_r) - ay * math.sin(yaw_r)
        self._pitch = -math.degrees(math.atan2(a_fwd, GRAVITY))
        self._roll = math.degrees(math.atan2(a_rgt, GRAVITY))

    def _battery(self, dt: float) -> None:
        cfg = self.cfg
        speed = math.hypot(self._vx, self._vy)
        i = cfg.hover_current_a
        if self._z > 0.2 or self._vz > 0.1:
            i *= 1.0 + cfg.climb_current_gain * max(0.0, self._vz) / max(cfg.climb_rate_mps, 0.1)
            i *= 1.0 + cfg.speed_current_gain * (speed / max(cfg.max_speed_mps, 0.1)) ** 2
        else:
            i = 2.0
        if self._sprayer:
            i += cfg.pump_current_a
        self._current_a = i
        self._consumed_mah += i * 1000.0 * dt / 3600.0

    def _battery_pct(self) -> float:
        cap_mah = self.cfg.battery_capacity_ah * 1000.0
        return max(0.0, min(100.0, 100.0 * (1.0 - self._consumed_mah / cap_mah)))

    def _battery_voltage(self) -> float:
        soc = self._battery_pct() / 100.0
        v_cell = 3.40 + 0.80 * (soc ** 0.75)
        v_cell -= self._current_a * self.cfg.cell_internal_ohm
        return max(0.0, v_cell * self.cfg.battery_cells)

    def _update_reported_position(self) -> None:
        n = self.cfg.gps_noise_m
        ex = self._rng.gauss(0.0, n) if n > 0 else 0.0
        ey = self._rng.gauss(0.0, n) if n > 0 else 0.0
        self._lat_rep, self._lon_rep = self.xy_to_latlon(self._x + ex, self._y + ey)

    def _maybe_log_track(self) -> None:
        if self._t - self._last_track_t < self.cfg.track_log_interval_s:
            return
        self._last_track_t = self._t
        if len(self.track) >= self.cfg.max_track_samples:
            return
        self.track.append(
            TrackSample(
                t=self._t,
                lat=self._lat_rep,
                lon=self._lon_rep,
                alt_agl_m=self._z,
                groundspeed_mps=math.hypot(self._vx, self._vy),
                heading_deg=self._yaw,
                mode=self._mode,
                mission_seq=self._current_seq(),
                sprayer_on=self._sprayer,
                battery_pct=self._battery_pct(),
            )
        )

    def _current_seq(self) -> int:
        if 0 <= self._mi < len(self._mission):
            return self._mission[self._mi].seq
        return self._mission[-1].seq if self._mission else 0

    # -- snapshot / observers --------------------------------------------
    def _build_state(self) -> DroneState:
        tx, ty, _ = self._target if self._target else (self._x, self._y, self._z)
        return DroneState(
            time_s=self._t,
            wall_time_s=time.time(),
            lat=self._lat_rep,
            lon=self._lon_rep,
            alt_agl_m=self._z,
            alt_msl_m=self._z + self.cfg.home_alt_msl_m,
            groundspeed_mps=math.hypot(self._vx, self._vy),
            climb_mps=self._vz,
            heading_deg=self._yaw,
            roll_deg=self._roll,
            pitch_deg=self._pitch,
            yaw_deg=self._yaw,
            battery_voltage_v=self._battery_voltage(),
            battery_current_a=self._current_a,
            battery_remaining_pct=self._battery_pct(),
            battery_consumed_mah=self._consumed_mah,
            gps_fix_type=self.cfg.gps_fix_type,
            satellites_visible=self.cfg.gps_sats,
            hdop=self.cfg.gps_hdop,
            armed=self._armed,
            mode=self._mode,
            system_status="ACTIVE" if self._armed else "STANDBY",
            sprayer_on=self._sprayer,
            mission_seq=self._current_seq(),
            mission_count=len(self._mission),
            dist_to_wp_m=math.hypot(tx - self._x, ty - self._y),
            mission_finished=self._mission_finished,
            connected=self._connected,
            link_quality_pct=100.0,
        )

    # ------------------------------------------------------------------
    # test / demo helpers
    # ------------------------------------------------------------------
    def teleport(self, lat: float, lon: float, alt_agl_m: float = 0.0) -> None:
        """Place the vehicle somewhere instantly (demo/setup only)."""
        with self._lock:
            self._x, self._y = self.latlon_to_xy(lat, lon)
            self._z = float(alt_agl_m)
            self._vx = self._vy = self._vz = 0.0
            self._update_reported_position()
            self._touch()

    def simulate_battery_swap(self, pct: float = 100.0) -> None:
        """Model the base station swapping in a charged pack (SPEC section 2)."""
        with self._lock:
            cap_mah = self.cfg.battery_capacity_ah * 1000.0
            self._consumed_mah = cap_mah * (1.0 - max(0.0, min(100.0, pct)) / 100.0)
            self._log(6, f"Battery swapped, pack at {pct:.0f}%")
            self._touch()

    def reset_track(self) -> None:
        with self._lock:
            self.track.clear()
            self.waypoint_events.clear()
            self._last_track_t = -1e9

    def visited_sequence(self) -> list[int]:
        """Mission item seq numbers in completion order."""
        with self._lock:
            return [e.seq for e in self.waypoint_events]


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    from drone.backend import offset_m

    sim = SimBackend(time_multiplier=200.0)
    sim.connect()
    sim.set_mode("GUIDED")
    sim.arm()
    sim.takeoff(15.0)
    s = sim.get_state()
    print(f"airborne at {s.alt_agl_m:.2f} m after {s.time_s:.1f} s, batt {s.battery_remaining_pct:.1f}%")
    lat, lon = offset_m(sim.cfg.home_lat, sim.cfg.home_lon, 200.0, 150.0)
    sim.goto(lat, lon, 15.0)
    sim.wait_until_reached(lat, lon, radius_m=3.0, timeout=300)
    s = sim.get_state()
    print(f"at target after {s.time_s:.1f} s, gs {s.groundspeed_mps:.1f} m/s")
    sim.rtl()
    sim.wait_until(lambda st: not st.armed, timeout=600)
    s = sim.get_state()
    print(f"home and disarmed at t={s.time_s:.1f} s, battery {s.battery_remaining_pct:.1f}%, "
          f"{s.battery_voltage_v:.1f} V")
    sim.close()
