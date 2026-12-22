"""Mission Planner / QGroundControl ``.waypoints`` files, and mission builders.

SPEC.md section 5.  The existing HecTerra system already stores ``.waypoints``
text files in the Supabase ``missions`` bucket, so this is the interchange
format for everything: the operator web app writes them, the drone agent reads
them and uploads them to the flight controller.

File format::

    QGC WPL 110
    <seq>\\t<current>\\t<frame>\\t<command>\\t<p1>\\t<p2>\\t<p3>\\t<p4>\\t<lat>\\t<lon>\\t<alt>\\t<autocontinue>

Round-tripping
--------------
:meth:`MissionFile.to_text` formats every float with the fewest decimals that
still parse back to the identical double, starting at Mission Planner's
conventional 6, so ``from_text(to_text(m)) == m`` is exact -- no silent drift in
the eighth decimal of a latitude between the planner and the aircraft.

Command IDs below were checked against the installed ArduPilot MAVLink dialect
(``pymavlink.dialects.v20.ardupilotmega``), which is what the SITL in
``sim/ardupilot`` speaks.  Note 216 is ``MAV_CMD_DO_SPRAYER`` in the ArduPilot
dialect specifically; generic MAVLink reuses that number elsewhere.
"""

from __future__ import annotations

import math
import os
import time
from dataclasses import dataclass, field as _dc_field, replace
from typing import Any, Iterable, Sequence

from . import geo

__all__ = [
    "WPL_HEADER",
    "NAV_WAYPOINT",
    "NAV_LOITER_UNLIM",
    "NAV_RETURN_TO_LAUNCH",
    "NAV_LAND",
    "NAV_TAKEOFF",
    "DO_CHANGE_SPEED",
    "DO_SET_SERVO",
    "DO_SPRAYER",
    "FRAME_GLOBAL",
    "FRAME_GLOBAL_RELATIVE_ALT",
    "FRAME_GLOBAL_TERRAIN_ALT",
    "SPEED_TYPE_AIRSPEED",
    "SPEED_TYPE_GROUNDSPEED",
    "MissionValidationError",
    "Waypoint",
    "MissionFile",
    "build_transit_mission",
    "build_spray_mission",
    "build_return_mission",
    "mission_filename",
    "MISSION_KINDS",
]

WPL_HEADER = "QGC WPL 110"

# --- MAVLink command IDs (SPEC section 5) ---------------------------------
NAV_WAYPOINT = 16
NAV_LOITER_UNLIM = 17
NAV_RETURN_TO_LAUNCH = 20
NAV_LAND = 21
NAV_TAKEOFF = 22
DO_CHANGE_SPEED = 178
DO_SET_SERVO = 183
DO_SPRAYER = 216

# --- MAV_FRAME ------------------------------------------------------------
FRAME_GLOBAL = 0                   # altitude is AMSL
FRAME_GLOBAL_RELATIVE_ALT = 3      # altitude is relative to home
FRAME_GLOBAL_TERRAIN_ALT = 10

# DO_CHANGE_SPEED param1
SPEED_TYPE_AIRSPEED = 0
SPEED_TYPE_GROUNDSPEED = 1

_NAV_COMMANDS = {NAV_WAYPOINT, NAV_LOITER_UNLIM, NAV_LAND, NAV_TAKEOFF}
_KNOWN_FRAMES = {0, 1, 2, 3, 4, 5, 6, 10, 11, 20, 21}

# Coordinates are stored quantised to 1e-8 deg (~1.1 mm) and other fields to
# 1e-6.  Far finer than any GPS fix, but it keeps written files to the decimal
# count Mission Planner uses and makes write/parse round-trips bit-exact, so a
# coordinate cannot drift between the planner, the file and the aircraft.
COORD_DECIMALS = 8
FIELD_DECIMALS = 6

# Sanity bounds used by validate()
_ALT_MIN_M = -500.0
_ALT_MAX_M = 10000.0

MISSION_KINDS = ("base_to_field", "field_to_base", "polygon_spray")


class MissionValidationError(ValueError):
    """A mission failed validation.  ``.problems`` lists every fault found."""

    def __init__(self, problems: Sequence[str]):
        self.problems = list(problems)
        super().__init__(
            f"{len(self.problems)} mission problem(s): " + "; ".join(self.problems)
        )


# ---------------------------------------------------------------------------
# formatting
# ---------------------------------------------------------------------------
# Decimal places used per column, matched against the customer's real files in
# db/samples/ so our output is byte-for-byte the shape Mission Planner writes.
# The home row (seq 0) is special there, exactly as Mission Planner writes it:
# integral params as bare integers and coordinates at 7 places.
DP_PARAM = 8
DP_COORD = 8
DP_ALT = 6
DP_HOME_COORD = 7


def _fmt(v: float, min_dp: int = DP_ALT, allow_int: bool = False) -> str:
    """Format a float so that ``float(_fmt(v)) == v`` exactly.

    ``min_dp`` is the conventional width for the column; the width is only
    widened past it when the value genuinely needs more places to survive the
    round trip, so no coordinate can drift between planner, file and aircraft.
    """
    v = float(v)
    if math.isnan(v) or math.isinf(v):
        raise ValueError(f"cannot write non-finite value {v!r} to a .waypoints file")
    if allow_int and abs(v) < 1e15 and v == int(v):
        return str(int(v))
    for places in range(min_dp, 16):
        s = f"{v:.{places}f}"
        if float(s) == v:
            return s
    return repr(v)                                   # shortest exact round-trip


# ---------------------------------------------------------------------------
# Waypoint
# ---------------------------------------------------------------------------
@dataclass
class Waypoint:
    """One line of a ``.waypoints`` file.

    ``p1``..``p4`` are the MAVLink command parameters; their meaning depends on
    ``command`` (see the builders below for the combinations this system uses).
    """

    seq: int
    current: int
    frame: int
    command: int
    p1: float
    p2: float
    p3: float
    p4: float
    lat: float
    lon: float
    alt: float
    autocontinue: int

    # -- convenience --------------------------------------------------------
    @property
    def is_nav(self) -> bool:
        return self.command in _NAV_COMMANDS

    @property
    def latlon(self) -> tuple[float, float]:
        return (self.lat, self.lon)

    def quantized(self) -> "Waypoint":
        """Copy with coordinates snapped to :data:`COORD_DECIMALS`.

        Applied by :meth:`MissionFile.add` to everything this library builds.
        Parsing never re-quantises, so a file written elsewhere is preserved
        exactly as it was read.
        """
        return replace(
            self,
            p1=round(float(self.p1), FIELD_DECIMALS),
            p2=round(float(self.p2), FIELD_DECIMALS),
            p3=round(float(self.p3), FIELD_DECIMALS),
            p4=round(float(self.p4), FIELD_DECIMALS),
            lat=round(float(self.lat), COORD_DECIMALS),
            lon=round(float(self.lon), COORD_DECIMALS),
            alt=round(float(self.alt), FIELD_DECIMALS),
        )

    @classmethod
    def nav(
        cls,
        lat: float,
        lon: float,
        alt: float,
        *,
        frame: int = FRAME_GLOBAL_RELATIVE_ALT,
        hold_s: float = 0.0,
        accept_radius_m: float = 0.0,
        pass_radius_m: float = 0.0,
        yaw_deg: float = 0.0,
        seq: int = 0,
        current: int = 0,
        autocontinue: int = 1,
    ) -> "Waypoint":
        """A NAV_WAYPOINT (16)."""
        return cls(
            seq, current, frame, NAV_WAYPOINT,
            hold_s, accept_radius_m, pass_radius_m, yaw_deg,
            lat, lon, alt, autocontinue,
        )

    @classmethod
    def command_item(
        cls,
        command: int,
        *,
        p1: float = 0.0,
        p2: float = 0.0,
        p3: float = 0.0,
        p4: float = 0.0,
        lat: float = 0.0,
        lon: float = 0.0,
        alt: float = 0.0,
        frame: int = FRAME_GLOBAL_RELATIVE_ALT,
        seq: int = 0,
        current: int = 0,
        autocontinue: int = 1,
    ) -> "Waypoint":
        """A non-navigation DO_* / NAV_* command item."""
        return cls(seq, current, frame, command, p1, p2, p3, p4, lat, lon, alt, autocontinue)

    # -- text ---------------------------------------------------------------
    def to_line(self) -> str:
        """One tab-separated row, in the column widths the real bucket files use."""
        home = int(self.seq) == 0
        dp_coord = DP_HOME_COORD if home else DP_COORD
        return "\t".join(
            [
                str(int(self.seq)),
                str(int(self.current)),
                str(int(self.frame)),
                str(int(self.command)),
                _fmt(self.p1, DP_PARAM, home),
                _fmt(self.p2, DP_PARAM, home),
                _fmt(self.p3, DP_PARAM, home),
                _fmt(self.p4, DP_PARAM, home),
                _fmt(self.lat, dp_coord),
                _fmt(self.lon, dp_coord),
                _fmt(self.alt, DP_ALT),
                str(int(self.autocontinue)),
            ]
        )

    @classmethod
    def from_line(cls, line: str) -> "Waypoint":
        # tab-separated by spec; fall back to any whitespace for files written
        # by other tools
        parts = line.rstrip("\r\n").split("\t")
        if len(parts) != 12:
            parts = line.split()
        if len(parts) != 12:
            raise ValueError(
                f"expected 12 tab-separated fields, got {len(parts)}: {line!r}"
            )
        return cls(
            seq=int(float(parts[0])),
            current=int(float(parts[1])),
            frame=int(float(parts[2])),
            command=int(float(parts[3])),
            p1=float(parts[4]), p2=float(parts[5]),
            p3=float(parts[6]), p4=float(parts[7]),
            lat=float(parts[8]), lon=float(parts[9]), alt=float(parts[10]),
            autocontinue=int(float(parts[11])),
        )


# ---------------------------------------------------------------------------
# MissionFile
# ---------------------------------------------------------------------------
@dataclass
class MissionFile:
    """An ordered list of :class:`Waypoint` items, readable and writable as text."""

    items: list[Waypoint] = _dc_field(default_factory=list)
    header: str = WPL_HEADER

    # -- list-ish behaviour -------------------------------------------------
    def __len__(self) -> int:
        return len(self.items)

    def __iter__(self):
        return iter(self.items)

    def __getitem__(self, i):
        return self.items[i]

    def add(self, wp: Waypoint) -> Waypoint:
        """Append an item, give it the next sequence number, quantise its floats.

        See :meth:`Waypoint.quantized` -- coordinates are snapped to ~1 mm so
        the written file round-trips exactly.
        """
        wp = replace(
            wp.quantized(), seq=len(self.items), current=1 if not self.items else 0
        )
        self.items.append(wp)
        return wp

    def extend(self, wps: Iterable[Waypoint]) -> None:
        for wp in wps:
            self.add(wp)

    def renumber(self) -> "MissionFile":
        """Rewrite seq 0..n-1 and set ``current`` on item 0 only (MP convention)."""
        self.items = [
            replace(wp, seq=i, current=1 if i == 0 else 0)
            for i, wp in enumerate(self.items)
        ]
        return self

    # -- queries other agents use ------------------------------------------
    def nav_coords(self) -> list[tuple[float, float]]:
        """``(lat, lon)`` of every navigation item that carries a real position."""
        return [
            (wp.lat, wp.lon)
            for wp in self.items
            if wp.is_nav and not (wp.lat == 0.0 and wp.lon == 0.0)
        ]

    def spray_segments(self) -> list[tuple[int, int]]:
        """``(on_seq, off_seq)`` pairs of the DO_SPRAYER brackets.

        An unterminated bracket (sprayer left on at the end of the file) is
        reported with ``off_seq = -1``; :meth:`validate` flags that too.
        """
        out: list[tuple[int, int]] = []
        on: int | None = None
        for wp in self.items:
            if wp.command != DO_SPRAYER:
                continue
            if wp.p1 >= 0.5:
                if on is None:
                    on = wp.seq
            else:
                if on is not None:
                    out.append((on, wp.seq))
                    on = None
        if on is not None:
            out.append((on, -1))
        return out

    def total_distance_m(self) -> float:
        """Ground distance through the positioned navigation items."""
        return geo.polyline_length_m(self.nav_coords())

    # -- validation ---------------------------------------------------------
    def validate(self, strict: bool = True) -> list[str]:
        """Check the mission.  Returns the problem list; raises if ``strict``.

        Rules (SPEC section 5 plus flight-safety basics):

        * at least one item, sequence numbers contiguous from 0
        * item 0 is the home / takeoff item, with ``current`` set
        * lat in [-90, 90], lon in [-180, 180], altitude within sane bounds
        * a NAV_WAYPOINT must carry a real position, not (0, 0)
        * relative-frame NAV_WAYPOINTs must be above ground
        * DO_SPRAYER brackets are balanced and only ever 0 or 1
        """
        p: list[str] = []
        if not self.items:
            p.append("mission is empty")
            if strict:
                raise MissionValidationError(p)
            return p

        for i, wp in enumerate(self.items):
            if wp.seq != i:
                p.append(f"item {i}: seq is {wp.seq}, expected {i} (must be contiguous from 0)")
            if wp.current not in (0, 1):
                p.append(f"item {i}: current must be 0 or 1, got {wp.current}")
            if wp.autocontinue not in (0, 1):
                p.append(f"item {i}: autocontinue must be 0 or 1, got {wp.autocontinue}")
            if wp.frame not in _KNOWN_FRAMES:
                p.append(f"item {i}: unknown MAV_FRAME {wp.frame}")
            if not (-90.0 <= wp.lat <= 90.0):
                p.append(f"item {i}: latitude {wp.lat} out of range [-90, 90]")
            if not (-180.0 <= wp.lon <= 180.0):
                p.append(f"item {i}: longitude {wp.lon} out of range [-180, 180]")
            if not (_ALT_MIN_M <= wp.alt <= _ALT_MAX_M):
                p.append(
                    f"item {i}: altitude {wp.alt} m out of range "
                    f"[{_ALT_MIN_M}, {_ALT_MAX_M}]"
                )
            for name, val in (("p1", wp.p1), ("p2", wp.p2), ("p3", wp.p3), ("p4", wp.p4),
                              ("lat", wp.lat), ("lon", wp.lon), ("alt", wp.alt)):
                if math.isnan(val) or math.isinf(val):
                    p.append(f"item {i}: {name} is not finite ({val})")
            if wp.command == NAV_WAYPOINT and i > 0 and wp.lat == 0.0 and wp.lon == 0.0:
                p.append(f"item {i}: NAV_WAYPOINT at (0, 0) -- missing position")
            if (
                wp.command == NAV_WAYPOINT
                and i > 0
                and wp.frame == FRAME_GLOBAL_RELATIVE_ALT
                and wp.alt <= 0.0
            ):
                p.append(
                    f"item {i}: NAV_WAYPOINT relative altitude {wp.alt} m is at or "
                    "below home -- the drone would fly into the ground"
                )
            if wp.command == DO_SPRAYER and wp.p1 not in (0.0, 1.0):
                p.append(f"item {i}: DO_SPRAYER p1 must be 0 or 1, got {wp.p1}")

        head = self.items[0]
        if head.command not in (NAV_WAYPOINT, NAV_TAKEOFF):
            p.append(
                f"item 0: first item must be the home or takeoff item "
                f"(command 16 or 22), got command {head.command}"
            )
        if head.current != 1:
            p.append("item 0: the home item must have current = 1")
        for i, wp in enumerate(self.items[1:], start=1):
            if wp.current == 1:
                p.append(f"item {i}: only item 0 may have current = 1")

        for on, off in self.spray_segments():
            if off < 0:
                p.append(f"item {on}: DO_SPRAYER turned on and never turned off")

        if self.header.split()[:3] != WPL_HEADER.split()[:3]:
            p.append(f"header is {self.header!r}, expected {WPL_HEADER!r}")

        if strict and p:
            raise MissionValidationError(p)
        return p

    # -- text ---------------------------------------------------------------
    def to_text(self, validate: bool = True) -> str:
        """Serialise to ``.waypoints`` text (validated first unless told not to)."""
        if validate:
            self.validate(strict=True)
        lines = [self.header]
        lines.extend(wp.to_line() for wp in self.items)
        return "\n".join(lines) + "\n"

    @classmethod
    def from_text(cls, text: str) -> "MissionFile":
        """Parse ``.waypoints`` text.  Does not validate -- call :meth:`validate`."""
        raw = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        lines = [ln for ln in raw if ln.strip() and not ln.lstrip().startswith("#")]
        if not lines:
            raise ValueError("empty .waypoints file")
        header = lines[0].strip()
        if not header.upper().startswith("QGC WPL"):
            raise ValueError(f"missing 'QGC WPL' header, first line was {header!r}")
        items = [Waypoint.from_line(ln) for ln in lines[1:]]
        return cls(items=items, header=header)

    def save(self, path: str, validate: bool = True) -> str:
        """Write the mission to ``path``; returns the path."""
        text = self.to_text(validate=validate)
        d = os.path.dirname(os.path.abspath(path))
        if d:
            os.makedirs(d, exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
        return path

    @classmethod
    def load(cls, path: str) -> "MissionFile":
        with open(path, "r", encoding="utf-8") as fh:
            return cls.from_text(fh.read())


# ---------------------------------------------------------------------------
# builders
# ---------------------------------------------------------------------------
def _home_item(home: Sequence[float], home_alt_m: float) -> Waypoint:
    """Item 0: HOME.  Mission Planner writes it as NAV_WAYPOINT, frame 0, current 1."""
    lat, lon = float(home[0]), float(home[1])
    geo._check_latlon(lat, lon, "home")
    return Waypoint(
        seq=0, current=1, frame=FRAME_GLOBAL, command=NAV_WAYPOINT,
        p1=0.0, p2=0.0, p3=0.0, p4=0.0,
        lat=lat, lon=lon, alt=float(home_alt_m), autocontinue=1,
    )


def _speed_item(speed_mps: float, frame: int) -> Waypoint:
    """DO_CHANGE_SPEED (178): ground speed, no throttle change."""
    if speed_mps <= 0.0:
        raise ValueError(f"speed must be > 0 m/s, got {speed_mps!r}")
    return Waypoint.command_item(
        DO_CHANGE_SPEED,
        p1=float(SPEED_TYPE_GROUNDSPEED), p2=float(speed_mps), p3=-1.0, p4=0.0,
        frame=frame,
    )


def _sprayer_item(on: bool, frame: int) -> Waypoint:
    """DO_SPRAYER (216): p1 = 1 on / 0 off."""
    return Waypoint.command_item(DO_SPRAYER, p1=1.0 if on else 0.0, frame=frame)


def _servo_item(channel: int, pwm: int, frame: int) -> Waypoint:
    """DO_SET_SERVO (183): p1 = channel, p2 = PWM."""
    return Waypoint.command_item(
        DO_SET_SERVO, p1=float(channel), p2=float(pwm), frame=frame
    )


def _append_path(
    mission: MissionFile,
    path: Sequence[Sequence[float]],
    default_alt_m: float,
    frame: int,
    accept_radius_m: float,
) -> None:
    """Append (lat, lon[, alt]) points as NAV_WAYPOINTs."""
    for p in list(path):
        alt = float(p[2]) if len(p) > 2 else float(default_alt_m)
        mission.add(
            Waypoint.nav(
                float(p[0]), float(p[1]), alt,
                frame=frame, accept_radius_m=accept_radius_m,
            )
        )


def _normalize_passes(passes: Any) -> list[list[tuple[float, float]]]:
    """Accept a CoveragePlan, a list of CoveragePass, or raw point lists."""
    if hasattr(passes, "passes"):                 # a CoveragePlan
        passes = passes.passes
    out: list[list[tuple[float, float]]] = []
    for p in passes:
        pts = getattr(p, "points", p)
        seq = [(float(q[0]), float(q[1])) for q in pts]
        if len(seq) < 2:
            raise ValueError(f"spray pass needs at least 2 points, got {len(seq)}")
        out.append(seq)
    if not out:
        raise ValueError("no spray passes given")
    return out


def _final_item(final: str | None, home: Sequence[float], frame: int, land_alt_m: float) -> Waypoint | None:
    if final is None:
        return None
    f = final.lower()
    if f == "rtl":
        return Waypoint.command_item(NAV_RETURN_TO_LAUNCH, frame=frame)
    if f == "land":
        return Waypoint.command_item(
            NAV_LAND, lat=float(home[0]), lon=float(home[1]),
            alt=float(land_alt_m), frame=frame,
        )
    raise ValueError(f"final must be None, 'rtl' or 'land', got {final!r}")


def build_transit_mission(
    home: Sequence[float],
    transit_path: Sequence[Sequence[float]],
    *,
    takeoff_alt_m: float | None = None,
    speed_mps: float | None = None,
    home_alt_m: float = 0.0,
    frame: int = FRAME_GLOBAL_RELATIVE_ALT,
    accept_radius_m: float = 2.0,
    final: str | None = None,
    land_alt_m: float = 0.0,
) -> MissionFile:
    """Base -> field transit mission (``base_to_field_<ts>.waypoints``).

    ``home``         ``(lat, lon)`` of the base station landing pad.
    ``transit_path`` ``(lat, lon, alt)`` points from :func:`common.transit.plan_transit`.
    ``takeoff_alt_m`` NAV_TAKEOFF target; defaults to the first transit altitude.
    ``speed_mps``    optional DO_CHANGE_SPEED for the cruise.
    ``final``        ``None`` (default), ``"rtl"`` or ``"land"``.
    """
    pts = list(transit_path)
    if not pts:
        raise ValueError("transit_path is empty")
    if takeoff_alt_m is None:
        if len(pts[0]) < 3:
            raise ValueError(
                "transit_path carries no altitude, so takeoff_alt_m must be given "
                "explicitly (it comes from the drone_rules table, never a default)"
            )
        takeoff_alt_m = float(pts[0][2])
    if takeoff_alt_m <= 0.0:
        raise ValueError(f"takeoff_alt_m must be > 0, got {takeoff_alt_m!r}")

    m = MissionFile()
    m.add(_home_item(home, home_alt_m))
    m.add(
        Waypoint.command_item(
            NAV_TAKEOFF, p1=0.0, p4=0.0, lat=0.0, lon=0.0,
            alt=float(takeoff_alt_m), frame=frame,
        )
    )
    if speed_mps is not None:
        m.add(_speed_item(speed_mps, frame))
    _append_path(m, pts, float(takeoff_alt_m), frame, accept_radius_m)
    tail = _final_item(final, home, frame, land_alt_m)
    if tail is not None:
        m.add(tail)
    m.renumber().validate()
    return m


def build_spray_mission(
    home: Sequence[float],
    passes: Any,
    spray_alt_m: float,
    spray_speed_mps: float,
    *,
    approach_path: Sequence[Sequence[float]] | None = None,
    takeoff_alt_m: float | None = None,
    transit_speed_mps: float | None = None,
    home_alt_m: float = 0.0,
    frame: int = FRAME_GLOBAL_RELATIVE_ALT,
    accept_radius_m: float = 1.0,
    sprayer_servo: int | None = None,
    servo_on_pwm: int = 1900,
    servo_off_pwm: int = 1100,
    final: str | None = None,
    land_alt_m: float = 0.0,
) -> MissionFile:
    """Coverage spray mission (``polygon_spray_<ts>.waypoints``).

    Puts DO_CHANGE_SPEED (178) at the start and brackets **each pass** with
    DO_SPRAYER (216) p1=1 on arrival at the pass start and p1=0 at the pass end,
    so the sprayer runs only on the working legs and is off through every turn.

    ``passes``   a :class:`common.coverage.CoveragePlan`, its ``.passes`` list,
                 or raw ``[[(lat, lon), ...], ...]`` point lists.
    ``approach_path`` optional ``(lat, lon, alt)`` legs flown before the first
                 pass (e.g. the tail of the transit route).  Flown at
                 ``transit_speed_mps`` if that is given.
    ``sprayer_servo`` if set, also emit DO_SET_SERVO (183) on that channel
                 alongside each DO_SPRAYER, for airframes that drive the pump
                 off a plain servo output instead of the sprayer library.
    """
    if spray_alt_m <= 0.0:
        raise ValueError(f"spray_alt_m must be > 0, got {spray_alt_m!r}")
    if spray_speed_mps <= 0.0:
        raise ValueError(f"spray_speed_mps must be > 0, got {spray_speed_mps!r}")
    legs = _normalize_passes(passes)

    m = MissionFile()
    m.add(_home_item(home, home_alt_m))
    if takeoff_alt_m is not None:
        if takeoff_alt_m <= 0.0:
            raise ValueError(f"takeoff_alt_m must be > 0, got {takeoff_alt_m!r}")
        m.add(
            Waypoint.command_item(
                NAV_TAKEOFF, lat=0.0, lon=0.0, alt=float(takeoff_alt_m), frame=frame
            )
        )

    # SPEC: DO_CHANGE_SPEED at the start of the spray mission
    m.add(_speed_item(transit_speed_mps or spray_speed_mps, frame))

    if approach_path:
        _append_path(m, approach_path, spray_alt_m, frame, max(accept_radius_m, 2.0))
        if transit_speed_mps is not None:
            m.add(_speed_item(spray_speed_mps, frame))

    for leg in legs:
        # fly to the start of the pass with the sprayer still off
        first = leg[0]
        m.add(
            Waypoint.nav(
                first[0], first[1], float(spray_alt_m),
                frame=frame, accept_radius_m=accept_radius_m,
            )
        )
        # sprayer ON, then fly the working leg
        if sprayer_servo is not None:
            m.add(_servo_item(sprayer_servo, servo_on_pwm, frame))
        m.add(_sprayer_item(True, frame))
        for q in leg[1:]:
            m.add(
                Waypoint.nav(
                    q[0], q[1], float(spray_alt_m),
                    frame=frame, accept_radius_m=accept_radius_m,
                )
            )
        # sprayer OFF before the turn onto the next pass
        m.add(_sprayer_item(False, frame))
        if sprayer_servo is not None:
            m.add(_servo_item(sprayer_servo, servo_off_pwm, frame))

    tail = _final_item(final, home, frame, land_alt_m)
    if tail is not None:
        m.add(tail)
    m.renumber().validate()
    return m


def build_return_mission(
    home: Sequence[float],
    return_path: Sequence[Sequence[float]],
    *,
    speed_mps: float | None = None,
    cruise_alt_m: float | None = None,
    home_alt_m: float = 0.0,
    frame: int = FRAME_GLOBAL_RELATIVE_ALT,
    accept_radius_m: float = 2.0,
    final: str | None = "rtl",
    land_alt_m: float = 0.0,
) -> MissionFile:
    """Field -> base return mission (``field_to_base_<ts>.waypoints``).

    ``return_path`` is normally ``common.transit.reverse_transit(outbound)``, so
    the drone comes home along exactly the route it flew out on.  Ends with
    RETURN_TO_LAUNCH (20) by default -- home is the base station landing pad --
    or NAV_LAND (21) with ``final="land"``.

    ``cruise_alt_m`` is only needed when ``return_path`` is bare ``(lat, lon)``
    with no altitude column; take it from the ``drone_rules`` row for the drone.

    No NAV_TAKEOFF: the drone is already airborne when this mission is loaded.
    """
    pts = list(return_path)
    if not pts:
        raise ValueError("return_path is empty")

    m = MissionFile()
    m.add(_home_item(home, home_alt_m))
    if speed_mps is not None:
        m.add(_speed_item(speed_mps, frame))
    if cruise_alt_m is None:
        if len(pts[0]) < 3:
            raise ValueError(
                "return_path carries no altitude, so cruise_alt_m must be given "
                "explicitly (it comes from the drone_rules table, never a default)"
            )
        cruise_alt_m = float(pts[0][2])
    _append_path(m, pts, float(cruise_alt_m), frame, accept_radius_m)
    tail = _final_item(final, home, frame, land_alt_m)
    if tail is not None:
        m.add(tail)
    m.renumber().validate()
    return m


# ---------------------------------------------------------------------------
# storage naming (SPEC section 5)
# ---------------------------------------------------------------------------
def mission_filename(field_id: Any, kind: str, ts: int | float | None = None) -> str:
    """Object path inside the Supabase ``missions`` bucket.

    ``field_<id>/<kind>_<unix_ts>.waypoints`` with ``kind`` one of
    ``base_to_field``, ``field_to_base``, ``polygon_spray`` -- matching the
    naming already used in the bucket.
    """
    if kind not in MISSION_KINDS:
        raise ValueError(f"kind must be one of {MISSION_KINDS}, got {kind!r}")
    stamp = int(time.time() if ts is None else ts)
    return f"field_{field_id}/{kind}_{stamp}.waypoints"


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    from .coverage import plan_coverage_detailed
    from .transit import plan_transit, reverse_transit

    BASE = (30.7046, 76.2172)
    corner = geo.destination_point(BASE[0], BASE[1], 60.0, 500.0)
    e = geo.destination_point(corner[0], corner[1], 90.0, 160.0)
    ne = geo.destination_point(e[0], e[1], 0.0, 90.0)
    nw = geo.destination_point(corner[0], corner[1], 0.0, 90.0)
    field = [corner, e, ne, nw]

    plan = plan_coverage_detailed(field, swath_width_m=5.0, overlap_pct=15.0, headland_m=3.0)
    out = plan_transit(BASE[0], BASE[1], *plan.passes[0].start, cruise_alt_m=30.0, climb_alt_m=10.0)

    t = build_transit_mission(BASE, out, speed_mps=8.0)
    s = build_spray_mission(BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0)
    r = build_return_mission(BASE, reverse_transit(out), speed_mps=8.0)

    for name, m in (("base_to_field", t), ("polygon_spray", s), ("field_to_base", r)):
        rt = MissionFile.from_text(m.to_text())
        print(f"{name:14s} {len(m):4d} items  round-trip={rt.items == m.items}  "
              f"spray brackets={len(m.spray_segments())}  "
              f"-> {mission_filename(42, name, 1700000000)}")
    print()
    print(s.to_text().split("\n")[0])
    for line in s.to_text().split("\n")[1:9]:
        print(line)
