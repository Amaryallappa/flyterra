"""Flight-backend interface for the HecTerra spray-drone companion computer.

Everything above this file (sortie logic, refill-and-resume, cleaning handshake,
telemetry, operator commands) is written against :class:`FlightBackend` and is
therefore backend-agnostic.  Two implementations exist:

* :mod:`drone.sim_backend`     -- pure-python kinematic flight model, used for
  every test and for the end-to-end demo in this environment.
* :mod:`drone.mavlink_backend` -- real pymavlink/ArduPilot link, used on the
  aircraft and on a machine that permits running SITL.  See SPEC.md section 6:
  the SITL binary cannot be executed in this build sandbox.

Units everywhere: metres, seconds, m/s, degrees, millilitres, volts, amps.
Latitude/longitude are WGS84 decimal degrees.
"""

from __future__ import annotations

import abc
import math
import time
from dataclasses import asdict, dataclass, replace
from typing import Callable, Sequence

__all__ = [
    "MAV_CMD_NAV_WAYPOINT",
    "MAV_CMD_NAV_TAKEOFF",
    "MAV_CMD_NAV_LAND",
    "MAV_CMD_NAV_RETURN_TO_LAUNCH",
    "MAV_CMD_DO_CHANGE_SPEED",
    "MAV_CMD_DO_SET_SERVO",
    "MAV_CMD_DO_SPRAYER",
    "FRAME_GLOBAL",
    "FRAME_GLOBAL_REL_ALT",
    "MissionItem",
    "DroneState",
    "StatusText",
    "FlightBackendError",
    "CommandRejected",
    "NotConnected",
    "FlightBackend",
    "parse_waypoints_text",
    "format_waypoints_text",
    "load_waypoints",
    "save_waypoints",
]

# --------------------------------------------------------------------------
# MAVLink command / frame numbers used by this project (SPEC section 5).
# Declared here as plain ints so that the simulator and the mission-file parser
# do not have to import pymavlink.  drone/mavlink_backend.py asserts that these
# match the pymavlink dialect at import time.
# --------------------------------------------------------------------------
MAV_CMD_NAV_WAYPOINT = 16
MAV_CMD_NAV_LOITER_UNLIM = 17
MAV_CMD_NAV_LAND = 21
MAV_CMD_NAV_TAKEOFF = 22
MAV_CMD_NAV_RETURN_TO_LAUNCH = 20
MAV_CMD_DO_CHANGE_SPEED = 178
MAV_CMD_DO_SET_SERVO = 183
MAV_CMD_DO_SPRAYER = 216

FRAME_GLOBAL = 0          # absolute altitude (AMSL)
FRAME_GLOBAL_REL_ALT = 3  # altitude relative to home

#: Commands that carry a position and are navigated to.
NAV_COMMANDS = frozenset(
    {
        MAV_CMD_NAV_WAYPOINT,
        MAV_CMD_NAV_TAKEOFF,
        MAV_CMD_NAV_LAND,
        MAV_CMD_NAV_LOITER_UNLIM,
        MAV_CMD_NAV_RETURN_TO_LAUNCH,
    }
)

WAYPOINTS_HEADER = "QGC WPL 110"


# --------------------------------------------------------------------------
# Mission items
# --------------------------------------------------------------------------
@dataclass(frozen=True, slots=True)
class MissionItem:
    """One line of a Mission Planner ``.waypoints`` file.

    Column order is exactly the on-disk order (SPEC section 5)::

        seq  current  frame  command  p1 p2 p3 p4  lat  lon  alt  autocontinue
    """

    seq: int
    command: int
    lat: float = 0.0
    lon: float = 0.0
    alt: float = 0.0
    p1: float = 0.0
    p2: float = 0.0
    p3: float = 0.0
    p4: float = 0.0
    frame: int = FRAME_GLOBAL_REL_ALT
    current: int = 0
    autocontinue: int = 1

    # -- predicates ------------------------------------------------------
    @property
    def is_nav(self) -> bool:
        """True for items the vehicle navigates to (as opposed to DO_* items)."""
        return self.command in NAV_COMMANDS

    @property
    def has_position(self) -> bool:
        """True when lat/lon are meaningful (TAKEOFF and RTL often carry 0/0)."""
        return self.is_nav and not (self.lat == 0.0 and self.lon == 0.0)

    # -- text format -----------------------------------------------------
    def to_line(self) -> str:
        return (
            f"{self.seq}\t{self.current}\t{self.frame}\t{self.command}\t"
            f"{self.p1:.8f}\t{self.p2:.8f}\t{self.p3:.8f}\t{self.p4:.8f}\t"
            f"{self.lat:.8f}\t{self.lon:.8f}\t{self.alt:.6f}\t{self.autocontinue}"
        )

    @classmethod
    def from_line(cls, line: str) -> "MissionItem":
        parts = line.rstrip("\r\n").split("\t")
        if len(parts) < 12:
            # Some tools emit space-separated files; fall back to whitespace.
            parts = line.split()
        if len(parts) < 12:
            raise ValueError(f"mission line needs 12 columns, got {len(parts)}: {line!r}")
        return cls(
            seq=int(float(parts[0])),
            current=int(float(parts[1])),
            frame=int(float(parts[2])),
            command=int(float(parts[3])),
            p1=float(parts[4]),
            p2=float(parts[5]),
            p3=float(parts[6]),
            p4=float(parts[7]),
            lat=float(parts[8]),
            lon=float(parts[9]),
            alt=float(parts[10]),
            autocontinue=int(float(parts[11])),
        )

    def renumbered(self, seq: int) -> "MissionItem":
        return replace(self, seq=seq)

    def as_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "MissionItem":
        fields = {f for f in cls.__slots__}
        return cls(**{k: v for k, v in d.items() if k in fields})

    # Convenience constructors -------------------------------------------
    @classmethod
    def waypoint(cls, seq: int, lat: float, lon: float, alt: float, hold_s: float = 0.0) -> "MissionItem":
        return cls(seq=seq, command=MAV_CMD_NAV_WAYPOINT, lat=lat, lon=lon, alt=alt, p1=hold_s)

    @classmethod
    def takeoff(cls, seq: int, alt: float, lat: float = 0.0, lon: float = 0.0) -> "MissionItem":
        return cls(seq=seq, command=MAV_CMD_NAV_TAKEOFF, lat=lat, lon=lon, alt=alt)

    @classmethod
    def sprayer(cls, seq: int, on: bool) -> "MissionItem":
        return cls(seq=seq, command=MAV_CMD_DO_SPRAYER, p1=1.0 if on else 0.0, frame=FRAME_GLOBAL_REL_ALT)

    @classmethod
    def change_speed(cls, seq: int, speed_mps: float, speed_type: int = 1) -> "MissionItem":
        # p1 = speed type (1 = ground speed), p2 = speed m/s, p3 = throttle %, -1 = no change
        return cls(seq=seq, command=MAV_CMD_DO_CHANGE_SPEED, p1=float(speed_type), p2=float(speed_mps), p3=-1.0)

    @classmethod
    def rtl(cls, seq: int) -> "MissionItem":
        return cls(seq=seq, command=MAV_CMD_NAV_RETURN_TO_LAUNCH)


def parse_waypoints_text(text: str) -> list[MissionItem]:
    """Parse ``QGC WPL 110`` text into mission items.

    ``common/`` owns file-level mission I/O for the wider system; this parser
    exists so the drone agent stays importable and testable on its own.
    """
    items: list[MissionItem] = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.upper().startswith("QGC WPL"):
            continue
        items.append(MissionItem.from_line(raw))
    return items


def format_waypoints_text(items: Sequence[MissionItem]) -> str:
    lines = [WAYPOINTS_HEADER]
    lines.extend(it.to_line() for it in items)
    return "\n".join(lines) + "\n"


def load_waypoints(path: str) -> list[MissionItem]:
    with open(path, "r", encoding="utf-8") as fh:
        return parse_waypoints_text(fh.read())


def save_waypoints(path: str, items: Sequence[MissionItem]) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(format_waypoints_text(items))


# --------------------------------------------------------------------------
# Telemetry snapshot
# --------------------------------------------------------------------------
@dataclass(frozen=True, slots=True)
class DroneState:
    """Immutable snapshot of everything the layers above need to know."""

    # time
    time_s: float = 0.0            # vehicle clock (sim seconds, or time since connect)
    wall_time_s: float = 0.0       # host clock when the snapshot was taken

    # position
    lat: float = 0.0
    lon: float = 0.0
    alt_agl_m: float = 0.0         # relative to home / takeoff altitude
    alt_msl_m: float = 0.0

    # velocity / attitude
    groundspeed_mps: float = 0.0
    climb_mps: float = 0.0
    heading_deg: float = 0.0
    roll_deg: float = 0.0
    pitch_deg: float = 0.0
    yaw_deg: float = 0.0

    # power
    battery_voltage_v: float = 0.0
    battery_current_a: float = 0.0
    battery_remaining_pct: float = 100.0
    battery_consumed_mah: float = 0.0

    # GNSS
    gps_fix_type: int = 0          # 0 none, 2 2D, 3 3D, 4 DGPS, 5/6 RTK
    satellites_visible: int = 0
    hdop: float = 99.99

    # vehicle
    armed: bool = False
    mode: str = "UNKNOWN"
    system_status: str = "UNINIT"
    sprayer_on: bool = False

    # mission
    mission_seq: int = 0           # sequence number of the item being flown
    mission_count: int = 0
    dist_to_wp_m: float = 0.0
    mission_finished: bool = False

    # link
    connected: bool = False
    link_quality_pct: float = 0.0

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass(frozen=True, slots=True)
class StatusText:
    time_s: float
    severity: int          # MAV_SEVERITY: 0 emergency .. 6 info, 7 debug
    text: str

    def to_dict(self) -> dict:
        return asdict(self)


# --------------------------------------------------------------------------
# Errors
# --------------------------------------------------------------------------
class FlightBackendError(RuntimeError):
    """Base class for backend failures."""


class NotConnected(FlightBackendError):
    pass


class CommandRejected(FlightBackendError):
    pass


# --------------------------------------------------------------------------
# The interface
# --------------------------------------------------------------------------
StateObserver = Callable[[DroneState], None]


class FlightBackend(abc.ABC):
    """Everything the companion computer can ask of a flight controller.

    The method set deliberately mirrors what an operator can do from Mission
    Planner over a telemetry link, because that is an explicit customer
    requirement (SPEC section 6).
    """

    # -- lifecycle -------------------------------------------------------
    @abc.abstractmethod
    def connect(self, timeout: float = 30.0) -> bool:
        """Open the link and block until the vehicle is talking. True on success."""

    @abc.abstractmethod
    def close(self) -> None:
        """Shut the link down and release threads."""

    @property
    @abc.abstractmethod
    def connected(self) -> bool:
        ...

    # -- telemetry -------------------------------------------------------
    @abc.abstractmethod
    def get_state(self) -> DroneState:
        """Current snapshot.  Must be cheap: called at telemetry rate."""

    @abc.abstractmethod
    def add_state_observer(self, callback: StateObserver) -> None:
        """Register a callback invoked on every state update.

        Called from the backend's own thread at the full internal rate (sim
        step / MAVLink position message), *not* at the operator telemetry rate.
        This is how the tank model and the spray controller stay in step with
        the vehicle instead of polling and overshooting.  Keep callbacks short
        and non-blocking.
        """

    @abc.abstractmethod
    def remove_state_observer(self, callback: StateObserver) -> None:
        ...

    @abc.abstractmethod
    def status_log(self, since: float = 0.0) -> list[StatusText]:
        """STATUSTEXT messages with ``time_s >= since``, oldest first."""

    # -- flight commands -------------------------------------------------
    @abc.abstractmethod
    def set_mode(self, mode: str) -> bool:
        """Change flight mode by ArduCopter name, e.g. GUIDED / AUTO / RTL / LAND."""

    @abc.abstractmethod
    def arm(self, force: bool = False, timeout: float = 15.0) -> bool:
        ...

    @abc.abstractmethod
    def disarm(self, force: bool = False, timeout: float = 15.0) -> bool:
        ...

    @abc.abstractmethod
    def takeoff(self, alt_m: float, timeout: float = 120.0) -> bool:
        """Take off to ``alt_m`` AGL and block until reached (or timeout)."""

    @abc.abstractmethod
    def goto(self, lat: float, lon: float, alt_m: float, groundspeed: float | None = None) -> bool:
        """GUIDED-mode reposition.  Non-blocking; use :meth:`wait_until_reached`."""

    @abc.abstractmethod
    def land(self, timeout: float = 180.0) -> bool:
        """Land here and block until disarmed (or timeout)."""

    @abc.abstractmethod
    def rtl(self) -> bool:
        """Return to launch."""

    # -- missions --------------------------------------------------------
    @abc.abstractmethod
    def upload_mission(self, items: Sequence[MissionItem], timeout: float = 60.0) -> bool:
        """Full MAVLink mission upload (count / request / item / ack)."""

    @abc.abstractmethod
    def download_mission(self, timeout: float = 60.0) -> list[MissionItem]:
        """Read the mission back off the vehicle."""

    @abc.abstractmethod
    def clear_mission(self, timeout: float = 15.0) -> bool:
        ...

    @abc.abstractmethod
    def set_current_waypoint(self, seq: int) -> bool:
        """Jump the mission pointer -- this is what makes resume-after-refill work."""

    @abc.abstractmethod
    def start_mission(self) -> bool:
        """Switch to AUTO and run the mission from the current pointer."""

    # -- payload ---------------------------------------------------------
    @abc.abstractmethod
    def set_sprayer(self, on: bool) -> bool:
        """MAV_CMD_DO_SPRAYER (216)."""

    @abc.abstractmethod
    def set_servo(self, channel: int, pwm: int) -> bool:
        """MAV_CMD_DO_SET_SERVO (183) -- nozzle pump, roof, etc."""

    # -- parameters ------------------------------------------------------
    @abc.abstractmethod
    def get_param(self, name: str, timeout: float = 5.0) -> float | None:
        ...

    @abc.abstractmethod
    def set_param(self, name: str, value: float, timeout: float = 5.0) -> bool:
        ...

    # -- shared helpers (concrete) ---------------------------------------
    #: Wall-clock seconds between polls in the ``wait_*`` helpers.
    poll_interval: float = 0.02

    #: Floor on the wall-clock budget of a ``wait_*`` call.  On a real link
    #: ``time_scale`` is 1 so this never binds; under a large simulator time
    #: multiplier it stops a loaded host (several agents building at once)
    #: from turning a generous vehicle-time timeout into a few milliseconds of
    #: wall clock.
    min_wait_wall_s: float = 0.5

    @property
    def time_scale(self) -> float:
        """Vehicle seconds per wall-clock second.

        1.0 on real hardware; the simulator overrides it with its time
        multiplier.  Every ``timeout`` argument in this interface is expressed
        in *vehicle* seconds and divided by this before being waited on.
        """
        return 1.0

    def wait_until(
        self,
        predicate: Callable[[DroneState], bool],
        timeout: float = 60.0,
        poll: float | None = None,
    ) -> bool:
        """Poll :meth:`get_state` until ``predicate`` is true or ``timeout`` elapses."""
        poll = self.poll_interval if poll is None else poll
        deadline = time.monotonic() + max(self.min_wait_wall_s, timeout / self.time_scale)
        while True:
            if predicate(self.get_state()):
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(poll)

    def wait_until_reached(
        self,
        lat: float,
        lon: float,
        radius_m: float = 3.0,
        timeout: float = 300.0,
    ) -> bool:
        """Block until the vehicle is within ``radius_m`` of a point."""
        return self.wait_until(
            lambda s: haversine_m(s.lat, s.lon, lat, lon) <= radius_m, timeout=timeout
        )

    def wait_for_altitude(self, alt_m: float, tolerance_m: float = 1.0, timeout: float = 120.0) -> bool:
        return self.wait_until(
            lambda s: abs(s.alt_agl_m - alt_m) <= tolerance_m, timeout=timeout
        )

    def wait_mission_finished(self, timeout: float = 1800.0) -> bool:
        return self.wait_until(lambda s: s.mission_finished, timeout=timeout)

    def __enter__(self) -> "FlightBackend":
        self.connect()
        return self

    def __exit__(self, *exc) -> None:
        self.close()


# --------------------------------------------------------------------------
# Small geo helpers.
#
# ``common/geo.py`` is the project-wide geodesy library and is imported lazily
# where available (it may not exist yet while agents work in parallel); these
# local versions keep drone/ self-contained and are the ones used in the hot
# loop of the simulator.
# --------------------------------------------------------------------------
def meters_per_degree(lat_deg: float) -> tuple[float, float]:
    """(metres per degree latitude, metres per degree longitude) at ``lat_deg``.

    Standard WGS84 series expansion -- good to <1 cm/deg, which is far below
    anything that matters for a 2 m spray swath.
    """
    phi = math.radians(lat_deg)
    m_lat = 111132.92 - 559.82 * math.cos(2 * phi) + 1.175 * math.cos(4 * phi) - 0.0023 * math.cos(6 * phi)
    m_lon = 111412.84 * math.cos(phi) - 93.5 * math.cos(3 * phi) + 0.118 * math.cos(5 * phi)
    return m_lat, m_lon


#: WGS84 ellipsoid.
WGS84_A = 6378137.0
WGS84_F = 1.0 / 298.257223563
WGS84_E2 = WGS84_F * (2.0 - WGS84_F)


def earth_radius_m(lat_deg: float, azimuth_deg: float | None = None) -> float:
    """Radius of curvature of the WGS84 ellipsoid at a latitude.

    With an azimuth, Euler's radius of curvature in that direction; without
    one, the Gaussian mean radius.  Using this instead of a fixed mean radius
    keeps :func:`haversine_m` consistent with :func:`meters_per_degree` -- a
    fixed 6371 km sphere disagrees with the ellipsoidal per-degree scale by
    ~1.5 m per km at the latitudes this system works at, which is half a spray
    swath over a long row.
    """
    phi = math.radians(lat_deg)
    s = math.sin(phi)
    w2 = 1.0 - WGS84_E2 * s * s
    n = WGS84_A / math.sqrt(w2)                      # normal (east-west)
    m = WGS84_A * (1.0 - WGS84_E2) / (w2 * math.sqrt(w2))   # meridional (north-south)
    if azimuth_deg is None:
        return math.sqrt(m * n)
    a = math.radians(azimuth_deg)
    ca, sa = math.cos(a), math.sin(a)
    return 1.0 / (ca * ca / m + sa * sa / n)


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in metres on a locally-fitted ellipsoid radius."""
    m_lat, m_lon = meters_per_degree((lat1 + lat2) * 0.5)
    azimuth = math.degrees(
        math.atan2((lon2 - lon1) * m_lon, (lat2 - lat1) * m_lat)
    )
    r = earth_radius_m((lat1 + lat2) * 0.5, azimuth)
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial true bearing in degrees, 0-360."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def offset_m(lat: float, lon: float, east_m: float, north_m: float) -> tuple[float, float]:
    """Shift a lat/lon by a local east/north offset in metres."""
    m_lat, m_lon = meters_per_degree(lat)
    return lat + north_m / m_lat, lon + east_m / m_lon
