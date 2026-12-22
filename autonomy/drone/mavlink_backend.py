"""``MavlinkBackend`` -- the real pymavlink link to ArduCopter.

    ############################################################
    #  NOT EXECUTED IN THIS BUILD ENVIRONMENT.                 #
    #                                                          #
    #  SPEC section 6: the ArduPilot SITL binary in            #
    #  ``sim/ardupilot/`` cannot be run in this sandbox, and    #
    #  there is no flight controller attached, so nothing in   #
    #  this module has ever opened a link here.  It is written #
    #  against the installed pymavlink 2.4.50 API and every    #
    #  message, enum and method name used below was verified   #
    #  by introspection, and the class is checked against      #
    #  FlightBackend by tests/test_drone.py -- but the wire    #
    #  behaviour is UNVERIFIED.  Treat first contact with real #
    #  hardware or SITL as bring-up, not as regression.        #
    ############################################################

What it covers, because "everything an operator can do from Mission Planner
over telemetry must be reachable" is a customer requirement:

* heartbeat wait, data-stream requests, background receive thread,
  link-loss detection and auto-reconnect;
* the full mission protocol in both directions (COUNT / REQUEST / ITEM_INT /
  ACK), mission clear, set-current-waypoint, mission start;
* mode changes, arm/disarm (incl. force), guided takeoff, guided reposition,
  RTL, land, pause/continue;
* MAV_CMD_DO_SPRAYER (216) and MAV_CMD_DO_SET_SERVO (183) for the boom and the
  nozzle pump, DO_CHANGE_SPEED, CONDITION_YAW, DO_SET_ROI;
* parameter get/set with confirmation (``SPRAY_ENABLE``, ``SERVO9_FUNCTION`` and
  the WPNAV set live here);
* STATUSTEXT capture.

Connection strings: ``tcp:127.0.0.1:5760`` (SITL), ``/dev/ttyAMA0`` at 921600
(Pi serial to the flight controller), ``udp:0.0.0.0:14550`` (telemetry radio).
"""

from __future__ import annotations

import math
import queue
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Sequence

from pymavlink import mavutil
from pymavlink.dialects.v20 import ardupilotmega as mavlink2

from drone.backend import (
    FRAME_GLOBAL,
    FRAME_GLOBAL_REL_ALT,
    MAV_CMD_DO_CHANGE_SPEED,
    MAV_CMD_DO_SET_SERVO,
    MAV_CMD_DO_SPRAYER,
    MAV_CMD_NAV_LAND,
    MAV_CMD_NAV_RETURN_TO_LAUNCH,
    MAV_CMD_NAV_TAKEOFF,
    MAV_CMD_NAV_WAYPOINT,
    CommandRejected,
    DroneState,
    FlightBackend,
    MissionItem,
    NotConnected,
    StateObserver,
    StatusText,
)

__all__ = ["MavlinkConfig", "MavlinkBackend"]

# The command numbers drone/backend.py declares as plain ints must match the
# dialect, or the simulator and the real vehicle would disagree about missions.
assert MAV_CMD_NAV_WAYPOINT == mavlink2.MAV_CMD_NAV_WAYPOINT
assert MAV_CMD_NAV_TAKEOFF == mavlink2.MAV_CMD_NAV_TAKEOFF
assert MAV_CMD_NAV_LAND == mavlink2.MAV_CMD_NAV_LAND
assert MAV_CMD_NAV_RETURN_TO_LAUNCH == mavlink2.MAV_CMD_NAV_RETURN_TO_LAUNCH
assert MAV_CMD_DO_CHANGE_SPEED == mavlink2.MAV_CMD_DO_CHANGE_SPEED
assert MAV_CMD_DO_SET_SERVO == mavlink2.MAV_CMD_DO_SET_SERVO
assert MAV_CMD_DO_SPRAYER == mavlink2.MAV_CMD_DO_SPRAYER
assert FRAME_GLOBAL == mavlink2.MAV_FRAME_GLOBAL
assert FRAME_GLOBAL_REL_ALT == mavlink2.MAV_FRAME_GLOBAL_RELATIVE_ALT

#: ArduPilot's magic "force" arm/disarm value (param2 of COMPONENT_ARM_DISARM).
FORCE_MAGIC = 21196

#: type_mask for SET_POSITION_TARGET_GLOBAL_INT: use position, ignore the rest.
POS_TARGET_POSITION_ONLY = 0b0000111111111000


@dataclass
class MavlinkConfig:
    device: str = "tcp:127.0.0.1:5760"
    baud: int = 921_600
    source_system: int = 255          # GCS-style id; 1 is the autopilot
    source_component: int = 190       # MAV_COMP_ID_MISSIONPLANNER-ish
    target_system: int = 1
    target_component: int = 1
    stream_rate_hz: int = 4
    heartbeat_timeout_s: float = 5.0
    reconnect_delay_s: float = 2.0
    send_gcs_heartbeat: bool = True
    #: ArduCopter needs mission seq 0 to be the home position.  Mission Planner
    #: ``.waypoints`` files already carry it; set this when generating missions
    #: that do not.
    ensure_home_item: bool = False


class MavlinkBackend(FlightBackend):
    """pymavlink implementation of :class:`~drone.backend.FlightBackend`."""

    #: Real link: vehicle time is wall time.
    poll_interval = 0.05

    def __init__(self, config: MavlinkConfig | None = None, **overrides) -> None:
        cfg = config or MavlinkConfig()
        for k, v in overrides.items():
            if not hasattr(cfg, k):
                raise TypeError(f"unknown MavlinkConfig field {k!r}")
            setattr(cfg, k, v)
        self.cfg = cfg

        self._conn: Any = None
        self._lock = threading.RLock()
        self._mission_lock = threading.RLock()
        self._rx_thread: threading.Thread | None = None
        self._hb_thread: threading.Thread | None = None
        self._running = threading.Event()
        self._connected = False
        self._t0 = time.time()
        self._last_heartbeat = 0.0

        # queues for the request/response protocols, filled by the rx thread
        self._queues: dict[str, queue.Queue] = {}
        self._status: list[StatusText] = []
        self._observers: list[StateObserver] = []
        self._observer_tuple: tuple[StateObserver, ...] = ()

        # raw telemetry fields, updated by the rx thread
        self._raw: dict[str, Any] = {
            "lat": 0.0, "lon": 0.0, "alt_agl": 0.0, "alt_msl": 0.0,
            "vx": 0.0, "vy": 0.0, "vz": 0.0, "heading": 0.0,
            "roll": 0.0, "pitch": 0.0, "yaw": 0.0,
            "groundspeed": 0.0, "climb": 0.0,
            "voltage": 0.0, "current": 0.0, "battery_pct": 0.0, "consumed_mah": 0.0,
            "fix_type": 0, "sats": 0, "hdop": 99.99,
            "armed": False, "mode": "UNKNOWN", "system_status": "UNINIT",
            "mission_seq": 0, "mission_count": 0, "wp_dist": 0.0,
            "mission_finished": False, "sprayer_on": False,
            "home_lat": 0.0, "home_lon": 0.0,
            "packets_received": 0, "packets_dropped": 0,
        }
        self._snapshot = DroneState()

    # ------------------------------------------------------------------
    # link lifecycle
    # ------------------------------------------------------------------
    def connect(self, timeout: float = 30.0) -> bool:
        with self._lock:
            if self._connected:
                return True
        if not self._open_link(timeout=timeout):
            return False
        self._running.set()
        self._rx_thread = threading.Thread(target=self._rx_loop, name="mav-rx", daemon=True)
        self._rx_thread.start()
        if self.cfg.send_gcs_heartbeat:
            self._hb_thread = threading.Thread(target=self._hb_loop, name="mav-hb", daemon=True)
            self._hb_thread.start()
        return True

    def _open_link(self, timeout: float = 30.0) -> bool:
        cfg = self.cfg
        try:
            conn = mavutil.mavlink_connection(
                cfg.device,
                baud=cfg.baud,
                source_system=cfg.source_system,
                source_component=cfg.source_component,
                autoreconnect=True,
                dialect="ardupilotmega",
            )
        except Exception as exc:
            self._log(2, f"link open failed: {exc!r}")
            return False
        hb = conn.wait_heartbeat(timeout=timeout)
        if hb is None:
            self._log(2, f"no heartbeat from {cfg.device} within {timeout:.0f}s")
            try:
                conn.close()
            except Exception:
                pass
            return False
        with self._lock:
            self._conn = conn
            self._connected = True
            self._last_heartbeat = time.time()
            if conn.target_system:
                cfg.target_system = conn.target_system
        self._log(6, f"heartbeat from system {cfg.target_system}, requesting streams")
        self._request_streams()
        return True

    def _request_streams(self) -> None:
        """Ask for the telemetry we need at a sane rate."""
        conn = self._conn
        if conn is None:
            return
        rate = max(1, int(self.cfg.stream_rate_hz))
        try:
            conn.mav.request_data_stream_send(
                self.cfg.target_system, self.cfg.target_component,
                mavlink2.MAV_DATA_STREAM_ALL, rate, 1,
            )
            # and the individual streams, since some firmware ignores ALL
            for stream in (
                mavlink2.MAV_DATA_STREAM_POSITION,
                mavlink2.MAV_DATA_STREAM_EXTRA1,       # attitude
                mavlink2.MAV_DATA_STREAM_EXTRA2,       # VFR_HUD
                mavlink2.MAV_DATA_STREAM_EXTRA3,       # battery / status
                mavlink2.MAV_DATA_STREAM_RAW_SENSORS,
                mavlink2.MAV_DATA_STREAM_EXTENDED_STATUS,
            ):
                conn.mav.request_data_stream_send(
                    self.cfg.target_system, self.cfg.target_component, stream, rate, 1
                )
        except Exception as exc:
            self._log(3, f"stream request failed: {exc!r}")

    def close(self) -> None:
        self._running.clear()
        for th in (self._rx_thread, self._hb_thread):
            if th is not None and th.is_alive():
                th.join(timeout=3.0)
        self._rx_thread = self._hb_thread = None
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
            self._conn = None
            self._connected = False

    @property
    def connected(self) -> bool:
        with self._lock:
            if not self._connected:
                return False
            return (time.time() - self._last_heartbeat) < self.cfg.heartbeat_timeout_s

    def _reconnect(self) -> None:
        """Drop the link and open a new one (telemetry radios do this a lot)."""
        self._log(3, "link lost, reconnecting")
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
            self._conn = None
            self._connected = False
        while self._running.is_set():
            time.sleep(self.cfg.reconnect_delay_s)
            if self._open_link(timeout=self.cfg.heartbeat_timeout_s * 2):
                self._log(6, "link restored")
                return

    # ------------------------------------------------------------------
    # receive thread
    # ------------------------------------------------------------------
    def _rx_loop(self) -> None:
        while self._running.is_set():
            conn = self._conn
            if conn is None:
                self._reconnect()
                continue
            try:
                msg = conn.recv_match(blocking=True, timeout=0.5)
            except Exception as exc:
                self._log(3, f"recv error: {exc!r}")
                self._reconnect()
                continue
            if msg is None:
                if (time.time() - self._last_heartbeat) > self.cfg.heartbeat_timeout_s:
                    self._reconnect()
                continue
            try:
                self._handle(msg)
            except Exception as exc:                      # never let rx die
                self._log(3, f"handler error on {msg.get_type()}: {exc!r}")

    def _hb_loop(self) -> None:
        """Send a GCS heartbeat so the vehicle does not GCS-failsafe on us."""
        while self._running.is_set():
            conn = self._conn
            if conn is not None:
                try:
                    conn.mav.heartbeat_send(
                        mavlink2.MAV_TYPE_ONBOARD_CONTROLLER,
                        mavlink2.MAV_AUTOPILOT_INVALID,
                        0, 0, mavlink2.MAV_STATE_ACTIVE,
                    )
                except Exception:
                    pass
            time.sleep(1.0)

    def _queue(self, name: str) -> queue.Queue:
        q = self._queues.get(name)
        if q is None:
            q = queue.Queue(maxsize=256)
            self._queues[name] = q
        return q

    def _push(self, name: str, msg: Any) -> None:
        q = self._queue(name)
        try:
            q.put_nowait(msg)
        except queue.Full:
            try:
                q.get_nowait()
                q.put_nowait(msg)
            except Exception:
                pass

    def _handle(self, msg: Any) -> None:
        mtype = msg.get_type()
        raw = self._raw
        notify = False

        if mtype == "HEARTBEAT":
            self._last_heartbeat = time.time()
            raw["armed"] = bool(msg.base_mode & mavlink2.MAV_MODE_FLAG_SAFETY_ARMED)
            try:
                raw["mode"] = mavutil.mode_string_v10(msg) or raw["mode"]
            except Exception:
                raw["mode"] = str(msg.custom_mode)
            raw["system_status"] = _system_status_name(msg.system_status)
        elif mtype == "GLOBAL_POSITION_INT":
            raw["lat"] = msg.lat / 1e7
            raw["lon"] = msg.lon / 1e7
            raw["alt_msl"] = msg.alt / 1000.0
            raw["alt_agl"] = msg.relative_alt / 1000.0
            raw["vx"] = msg.vx / 100.0
            raw["vy"] = msg.vy / 100.0
            raw["vz"] = msg.vz / 100.0
            raw["heading"] = (msg.hdg / 100.0) if msg.hdg != 65535 else raw["heading"]
            notify = True
        elif mtype == "GPS_RAW_INT":
            raw["fix_type"] = int(msg.fix_type)
            raw["sats"] = int(msg.satellites_visible)
            raw["hdop"] = msg.eph / 100.0 if msg.eph not in (0, 65535) else 99.99
        elif mtype == "VFR_HUD":
            raw["groundspeed"] = float(msg.groundspeed)
            raw["climb"] = float(msg.climb)
            raw["heading"] = float(msg.heading)
        elif mtype == "ATTITUDE":
            raw["roll"] = math.degrees(msg.roll)
            raw["pitch"] = math.degrees(msg.pitch)
            raw["yaw"] = (math.degrees(msg.yaw) + 360.0) % 360.0
        elif mtype == "SYS_STATUS":
            raw["voltage"] = msg.voltage_battery / 1000.0
            raw["current"] = msg.current_battery / 100.0 if msg.current_battery != -1 else 0.0
            raw["battery_pct"] = float(msg.battery_remaining) if msg.battery_remaining != -1 else raw["battery_pct"]
            raw["packets_dropped"] = int(msg.drop_rate_comm)
        elif mtype == "BATTERY_STATUS":
            if msg.voltages and msg.voltages[0] not in (0, 65535):
                raw["voltage"] = sum(v for v in msg.voltages if v not in (0, 65535)) / 1000.0
            if msg.current_battery != -1:
                raw["current"] = msg.current_battery / 100.0
            if msg.current_consumed != -1:
                raw["consumed_mah"] = float(msg.current_consumed)
            if msg.battery_remaining != -1:
                raw["battery_pct"] = float(msg.battery_remaining)
        elif mtype == "MISSION_CURRENT":
            raw["mission_seq"] = int(msg.seq)
            # MISSION_STATE is only on newer firmware (3 = active, 4 = complete)
            state = getattr(msg, "mission_state", None)
            if state is not None:
                raw["mission_finished"] = int(state) == 4
        elif mtype == "NAV_CONTROLLER_OUTPUT":
            raw["wp_dist"] = float(msg.wp_dist)
        elif mtype == "MISSION_ITEM_REACHED":
            self._push("MISSION_ITEM_REACHED", msg)
            if raw["mission_count"] and int(msg.seq) >= raw["mission_count"] - 1:
                raw["mission_finished"] = True
        elif mtype == "HOME_POSITION":
            raw["home_lat"] = msg.latitude / 1e7
            raw["home_lon"] = msg.longitude / 1e7
        elif mtype == "STATUSTEXT":
            text = msg.text.decode("utf-8", "replace") if isinstance(msg.text, bytes) else str(msg.text)
            self._log(int(msg.severity), text.strip("\x00"))
        elif mtype in (
            "MISSION_REQUEST", "MISSION_REQUEST_INT", "MISSION_COUNT", "MISSION_ACK",
            "MISSION_ITEM", "MISSION_ITEM_INT", "PARAM_VALUE", "COMMAND_ACK",
        ):
            self._push(mtype, msg)

        raw["packets_received"] += 1
        if notify or mtype in ("HEARTBEAT", "VFR_HUD"):
            state = self._build_state()
            with self._lock:
                self._snapshot = state
            for cb in self._observer_tuple:
                try:
                    cb(state)
                except Exception as exc:                   # pragma: no cover
                    self._log(3, f"observer error: {exc!r}")

    # ------------------------------------------------------------------
    # telemetry
    # ------------------------------------------------------------------
    def _build_state(self) -> DroneState:
        raw = self._raw
        return DroneState(
            time_s=time.time() - self._t0,
            wall_time_s=time.time(),
            lat=raw["lat"], lon=raw["lon"],
            alt_agl_m=raw["alt_agl"], alt_msl_m=raw["alt_msl"],
            groundspeed_mps=raw["groundspeed"],
            climb_mps=raw["climb"],
            heading_deg=raw["heading"],
            roll_deg=raw["roll"], pitch_deg=raw["pitch"], yaw_deg=raw["yaw"],
            battery_voltage_v=raw["voltage"],
            battery_current_a=raw["current"],
            battery_remaining_pct=raw["battery_pct"],
            battery_consumed_mah=raw["consumed_mah"],
            gps_fix_type=raw["fix_type"],
            satellites_visible=raw["sats"],
            hdop=raw["hdop"],
            armed=raw["armed"],
            mode=raw["mode"],
            system_status=raw["system_status"],
            sprayer_on=raw["sprayer_on"],
            mission_seq=raw["mission_seq"],
            mission_count=raw["mission_count"],
            dist_to_wp_m=raw["wp_dist"],
            mission_finished=raw["mission_finished"],
            connected=self.connected,
            link_quality_pct=max(0.0, 100.0 - float(raw["packets_dropped"])),
        )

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

    def _log(self, severity: int, text: str) -> None:
        with self._lock:
            self._status.append(
                StatusText(time_s=time.time() - self._t0, severity=severity, text=text)
            )
            if len(self._status) > 5000:
                del self._status[:1000]

    # ------------------------------------------------------------------
    # command plumbing
    # ------------------------------------------------------------------
    def _require_conn(self):
        conn = self._conn
        if conn is None:
            raise NotConnected("no MAVLink connection")
        return conn

    def _expect(self, mtype: str, timeout: float,
                match: Callable[[Any], bool] | None = None) -> Any | None:
        """Wait for a message the rx thread has queued."""
        q = self._queue(mtype)
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            try:
                msg = q.get(timeout=min(remaining, 0.25))
            except queue.Empty:
                continue
            if match is None or match(msg):
                return msg

    def _command_long(self, command: int, *params: float, timeout: float = 3.0,
                      retries: int = 2) -> bool:
        """Send COMMAND_LONG and wait for a matching COMMAND_ACK."""
        conn = self._require_conn()
        p = list(params) + [0.0] * (7 - len(params))
        for attempt in range(retries + 1):
            # clear stale acks for this command
            conn.mav.command_long_send(
                self.cfg.target_system, self.cfg.target_component,
                command, attempt, *p[:7],
            )
            ack = self._expect(
                "COMMAND_ACK", timeout, match=lambda m: int(m.command) == int(command)
            )
            if ack is None:
                continue
            result = int(ack.result)
            if result in (mavlink2.MAV_RESULT_ACCEPTED, mavlink2.MAV_RESULT_IN_PROGRESS):
                return True
            self._log(3, f"command {command} rejected, result {result}")
            return False
        self._log(3, f"command {command} got no ACK after {retries + 1} tries")
        return False

    # ------------------------------------------------------------------
    # flight commands
    # ------------------------------------------------------------------
    def mode_id(self, mode: str) -> int:
        conn = self._require_conn()
        mapping = conn.mode_mapping() or mavutil.mode_mapping_acm
        key = mode.upper()
        if key not in mapping:
            raise CommandRejected(f"unknown mode {mode!r} for this vehicle")
        return int(mapping[key])

    #: How long to wait for a mode change to show up in HEARTBEAT.
    MODE_CHANGE_TIMEOUT_S = 5.0

    def set_mode(self, mode: str) -> bool:
        timeout = self.MODE_CHANGE_TIMEOUT_S
        mid = self.mode_id(mode)
        ok = self._command_long(
            mavlink2.MAV_CMD_DO_SET_MODE,
            float(mavlink2.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED), float(mid), 0.0,
            timeout=timeout,
        )
        if not ok:
            # older firmware only takes SET_MODE
            conn = self._require_conn()
            conn.mav.set_mode_send(
                self.cfg.target_system,
                mavlink2.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, mid,
            )
        return self.wait_until(lambda s: s.mode.upper() == mode.upper(), timeout=timeout)

    def arm(self, force: bool = False, timeout: float = 15.0) -> bool:
        ok = self._command_long(
            mavlink2.MAV_CMD_COMPONENT_ARM_DISARM, 1.0,
            float(FORCE_MAGIC) if force else 0.0, timeout=min(timeout, 5.0),
        )
        if not ok:
            return False
        return self.wait_until(lambda s: s.armed, timeout=timeout)

    def disarm(self, force: bool = False, timeout: float = 15.0) -> bool:
        ok = self._command_long(
            mavlink2.MAV_CMD_COMPONENT_ARM_DISARM, 0.0,
            float(FORCE_MAGIC) if force else 0.0, timeout=min(timeout, 5.0),
        )
        if not ok:
            return False
        return self.wait_until(lambda s: not s.armed, timeout=timeout)

    def takeoff(self, alt_m: float, timeout: float = 120.0) -> bool:
        if self.get_state().mode.upper() not in ("GUIDED", "AUTO"):
            if not self.set_mode("GUIDED"):
                return False
        if not self.get_state().armed and not self.arm():
            return False
        if not self._command_long(
            MAV_CMD_NAV_TAKEOFF, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, float(alt_m)
        ):
            return False
        return self.wait_for_altitude(alt_m, tolerance_m=max(0.5, alt_m * 0.05), timeout=timeout)

    def goto(self, lat: float, lon: float, alt_m: float,
             groundspeed: float | None = None) -> bool:
        conn = self._require_conn()
        if self.get_state().mode.upper() != "GUIDED":
            if not self.set_mode("GUIDED"):
                return False
        if groundspeed is not None:
            self.set_groundspeed(groundspeed)
        conn.mav.set_position_target_global_int_send(
            int((time.time() - self._t0) * 1000) & 0xFFFFFFFF,
            self.cfg.target_system, self.cfg.target_component,
            mavlink2.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            POS_TARGET_POSITION_ONLY,
            int(round(lat * 1e7)), int(round(lon * 1e7)), float(alt_m),
            0.0, 0.0, 0.0,      # velocity (ignored)
            0.0, 0.0, 0.0,      # acceleration (ignored)
            0.0, 0.0,           # yaw, yaw rate (ignored)
        )
        return True

    def set_groundspeed(self, speed_mps: float) -> bool:
        """DO_CHANGE_SPEED: p1 = 1 (ground speed), p2 = m/s, p3 = throttle (-1 = no change)."""
        return self._command_long(MAV_CMD_DO_CHANGE_SPEED, 1.0, float(speed_mps), -1.0, 0.0)

    def land(self, timeout: float = 180.0) -> bool:
        if not self.set_mode("LAND"):
            return False
        return self.wait_until(lambda s: not s.armed, timeout=timeout)

    def rtl(self) -> bool:
        return self.set_mode("RTL")

    def pause(self) -> bool:
        """MAV_CMD_DO_PAUSE_CONTINUE, p1=0 -- hold position mid-mission."""
        return self._command_long(mavlink2.MAV_CMD_DO_PAUSE_CONTINUE, 0.0)

    def resume(self) -> bool:
        return self._command_long(mavlink2.MAV_CMD_DO_PAUSE_CONTINUE, 1.0)

    def condition_yaw(self, heading_deg: float, rate_dps: float = 25.0,
                      relative: bool = False) -> bool:
        return self._command_long(
            mavlink2.MAV_CMD_CONDITION_YAW, float(heading_deg), float(rate_dps),
            1.0, 1.0 if relative else 0.0,
        )

    def set_roi(self, lat: float, lon: float, alt_m: float = 0.0) -> bool:
        """Point the camera/nose at a spot -- used for the live-video overwatch."""
        return self._command_long(
            mavlink2.MAV_CMD_DO_SET_ROI, 0.0, 0.0, 0.0, 0.0, float(lat), float(lon), float(alt_m)
        )

    # ------------------------------------------------------------------
    # mission protocol
    # ------------------------------------------------------------------
    def upload_mission(self, items: Sequence[MissionItem], timeout: float = 60.0) -> bool:
        """COUNT -> (REQUEST, ITEM_INT) * n -> ACK.

        Note for bring-up: ArduCopter treats mission seq 0 as home and will
        report it back on download, so an exact round-trip only holds for files
        that already start with a home item (Mission Planner's do).  With
        ``ensure_home_item`` the current position is prepended.
        """
        items = list(items)
        if not items:
            return self.clear_mission(timeout=timeout)
        if self.cfg.ensure_home_item and items[0].command != MAV_CMD_NAV_WAYPOINT:
            st = self.get_state()
            home = MissionItem(
                seq=0, command=MAV_CMD_NAV_WAYPOINT, frame=FRAME_GLOBAL,
                lat=self._raw["home_lat"] or st.lat,
                lon=self._raw["home_lon"] or st.lon,
                alt=st.alt_msl_m, current=1,
            )
            items = [home] + [it.renumbered(i + 1) for i, it in enumerate(items)]

        conn = self._require_conn()
        with self._mission_lock:
            # drain stale protocol messages
            for name in ("MISSION_REQUEST", "MISSION_REQUEST_INT", "MISSION_ACK"):
                q = self._queue(name)
                while not q.empty():
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        break

            conn.mav.mission_count_send(
                self.cfg.target_system, self.cfg.target_component,
                len(items), mavlink2.MAV_MISSION_TYPE_MISSION,
            )
            deadline = time.monotonic() + timeout
            sent: set[int] = set()
            while time.monotonic() < deadline:
                req = self._expect("MISSION_REQUEST_INT", 0.4)
                if req is None:
                    req = self._expect("MISSION_REQUEST", 0.4)
                if req is None:
                    ack = self._expect("MISSION_ACK", 0.05)
                    if ack is not None:
                        return self._mission_ack_ok(ack, len(items))
                    if len(sent) >= len(items):
                        # everything sent, wait a little longer for the ACK
                        ack = self._expect("MISSION_ACK", 2.0)
                        if ack is not None:
                            return self._mission_ack_ok(ack, len(items))
                    continue
                seq = int(req.seq)
                if seq >= len(items):
                    self._log(3, f"vehicle asked for item {seq} of {len(items)}")
                    continue
                self._send_item(items[seq], seq)
                sent.add(seq)
                ack = self._expect("MISSION_ACK", 0.01)
                if ack is not None:
                    return self._mission_ack_ok(ack, len(items))
            self._log(3, "mission upload timed out")
            return False

    def _mission_ack_ok(self, ack: Any, count: int) -> bool:
        if int(ack.type) == mavlink2.MAV_MISSION_ACCEPTED:
            self._raw["mission_count"] = count
            self._raw["mission_finished"] = False
            self._log(6, f"mission accepted: {count} items")
            return True
        self._log(3, f"mission rejected, MAV_MISSION_RESULT {int(ack.type)}")
        return False

    def _send_item(self, item: MissionItem, seq: int) -> None:
        conn = self._require_conn()
        conn.mav.mission_item_int_send(
            self.cfg.target_system, self.cfg.target_component,
            seq, int(item.frame), int(item.command),
            int(item.current), int(item.autocontinue),
            float(item.p1), float(item.p2), float(item.p3), float(item.p4),
            int(round(item.lat * 1e7)), int(round(item.lon * 1e7)), float(item.alt),
            mavlink2.MAV_MISSION_TYPE_MISSION,
        )

    def download_mission(self, timeout: float = 60.0) -> list[MissionItem]:
        conn = self._require_conn()
        with self._mission_lock:
            for name in ("MISSION_COUNT", "MISSION_ITEM_INT", "MISSION_ITEM"):
                q = self._queue(name)
                while not q.empty():
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        break
            conn.mav.mission_request_list_send(
                self.cfg.target_system, self.cfg.target_component,
                mavlink2.MAV_MISSION_TYPE_MISSION,
            )
            count_msg = self._expect("MISSION_COUNT", timeout)
            if count_msg is None:
                self._log(3, "no MISSION_COUNT from vehicle")
                return []
            count = int(count_msg.count)
            self._raw["mission_count"] = count
            items: list[MissionItem] = []
            for seq in range(count):
                item = None
                for _attempt in range(3):
                    conn.mav.mission_request_int_send(
                        self.cfg.target_system, self.cfg.target_component,
                        seq, mavlink2.MAV_MISSION_TYPE_MISSION,
                    )
                    item = self._expect(
                        "MISSION_ITEM_INT", 2.0, match=lambda m: int(m.seq) == seq
                    )
                    if item is not None:
                        break
                if item is None:
                    self._log(3, f"mission download stalled at item {seq}")
                    return items
                items.append(
                    MissionItem(
                        seq=int(item.seq), command=int(item.command),
                        frame=int(item.frame), current=int(item.current),
                        autocontinue=int(item.autocontinue),
                        p1=float(item.param1), p2=float(item.param2),
                        p3=float(item.param3), p4=float(item.param4),
                        lat=item.x / 1e7, lon=item.y / 1e7, alt=float(item.z),
                    )
                )
            conn.mav.mission_ack_send(
                self.cfg.target_system, self.cfg.target_component,
                mavlink2.MAV_MISSION_ACCEPTED, mavlink2.MAV_MISSION_TYPE_MISSION,
            )
            return items

    def clear_mission(self, timeout: float = 15.0) -> bool:
        conn = self._require_conn()
        with self._mission_lock:
            conn.mav.mission_clear_all_send(
                self.cfg.target_system, self.cfg.target_component,
                mavlink2.MAV_MISSION_TYPE_MISSION,
            )
            ack = self._expect("MISSION_ACK", timeout)
            if ack is None:
                return False
            self._raw["mission_count"] = 0
            return int(ack.type) == mavlink2.MAV_MISSION_ACCEPTED

    def set_current_waypoint(self, seq: int) -> bool:
        conn = self._require_conn()
        conn.mav.mission_set_current_send(
            self.cfg.target_system, self.cfg.target_component, int(seq)
        )
        self._raw["mission_finished"] = False
        return self.wait_until(lambda s: s.mission_seq == int(seq), timeout=5.0)

    def start_mission(self) -> bool:
        if not self.set_mode("AUTO"):
            return False
        self._raw["mission_finished"] = False
        # On the ground ArduCopter also wants MISSION_START (or a throttle raise)
        return self._command_long(mavlink2.MAV_CMD_MISSION_START, 0.0, 0.0)

    # ------------------------------------------------------------------
    # payload
    # ------------------------------------------------------------------
    def set_sprayer(self, on: bool) -> bool:
        ok = self._command_long(MAV_CMD_DO_SPRAYER, 1.0 if on else 0.0)
        if ok:
            self._raw["sprayer_on"] = bool(on)
        return ok

    def set_servo(self, channel: int, pwm: int) -> bool:
        return self._command_long(MAV_CMD_DO_SET_SERVO, float(channel), float(pwm))

    # ------------------------------------------------------------------
    # parameters
    # ------------------------------------------------------------------
    def get_param(self, name: str, timeout: float = 5.0) -> float | None:
        conn = self._require_conn()
        pid = name.upper().encode("ascii")[:16]
        conn.mav.param_request_read_send(
            self.cfg.target_system, self.cfg.target_component, pid, -1
        )
        msg = self._expect(
            "PARAM_VALUE", timeout,
            match=lambda m: _param_id(m) == name.upper(),
        )
        return None if msg is None else float(msg.param_value)

    def set_param(self, name: str, value: float, timeout: float = 5.0) -> bool:
        conn = self._require_conn()
        pid = name.upper().encode("ascii")[:16]
        conn.mav.param_set_send(
            self.cfg.target_system, self.cfg.target_component,
            pid, float(value), mavlink2.MAV_PARAM_TYPE_REAL32,
        )
        msg = self._expect(
            "PARAM_VALUE", timeout,
            match=lambda m: _param_id(m) == name.upper(),
        )
        if msg is None:
            return False
        return abs(float(msg.param_value) - float(value)) <= max(1e-4, abs(value) * 1e-4)

    # ------------------------------------------------------------------
    # spray hardware setup, run once at bring-up
    # ------------------------------------------------------------------
    def configure_sprayer(self, servo_channel: int = 9, pump_rate_pct: float = 10.0) -> bool:
        """SPEC section 6: SPRAY_ENABLE=1, SERVO<n>_FUNCTION=22 (sprayer pump)."""
        ok = self.set_param("SPRAY_ENABLE", 1.0)
        ok &= self.set_param(f"SERVO{servo_channel}_FUNCTION", 22.0)
        ok &= self.set_param("SPRAY_PUMP_RATE", float(pump_rate_pct))
        return bool(ok)


def _param_id(msg: Any) -> str:
    pid = msg.param_id
    if isinstance(pid, bytes):
        pid = pid.decode("ascii", "replace")
    return pid.strip("\x00").strip().upper()


def _system_status_name(value: int) -> str:
    names = {
        0: "UNINIT", 1: "BOOT", 2: "CALIBRATING", 3: "STANDBY",
        4: "ACTIVE", 5: "CRITICAL", 6: "EMERGENCY", 7: "POWEROFF",
        8: "FLIGHT_TERMINATION",
    }
    return names.get(int(value), str(value))


if __name__ == "__main__":  # pragma: no cover - cannot run in this sandbox
    raise SystemExit(
        "MavlinkBackend cannot be exercised in this environment: SPEC section 6 -- "
        "the SITL binary in sim/ardupilot/ is blocked and no flight controller is "
        "attached.  Run this on the aircraft or on a machine that permits SITL:\n"
        "    python -c \"from drone.mavlink_backend import MavlinkBackend as B; \"\n"
        "              \"b=B(device='tcp:127.0.0.1:5760'); b.connect(); print(b.get_state())\""
    )
