"""Base-station <-> field transit routes.

SPEC.md section 3 requires the drone to fly out to the field on a stored path
and come home **by that same path reversed**, so that every refill trip retraces
a route the operator has already approved.  :func:`plan_transit` builds the
outbound route and :func:`reverse_transit` produces the return leg.

Points here are 3-tuples ``(lat, lon, alt_m)``.  The altitude reference is
whatever frame the mission builder writes them in -- normally frame 3,
relative to the home/base altitude (see :mod:`common.waypoints`).

Vertical profile
----------------
::

    cruise_alt ....... o-------------------------o
                       |                         |
    climb_alt  ....... o                         o
                       |                         |
    ground     ....... B (base)             F (field entry)

``climb_alt_m`` is the low "clear of the station" altitude: the drone goes
straight up to it over the landing pad -- above the station roof halves, which
reach 1.8 m -- before it starts moving horizontally, and it descends back to the
same altitude over the field before the spray run begins.  ``cruise_alt_m`` is
the en-route altitude.
"""

from __future__ import annotations

import math
from typing import Sequence

from . import geo

__all__ = [
    "LatLonAlt",
    "plan_transit",
    "reverse_transit",
    "transit_length_m",
    "estimate_transit_time_s",
    "transit_bearing_deg",
]

LatLonAlt = tuple[float, float, float]


def plan_transit(
    base_lat: float,
    base_lon: float,
    field_entry_lat: float,
    field_entry_lon: float,
    cruise_alt_m: float,
    climb_alt_m: float,
    max_leg_m: float | None = None,
) -> list[LatLonAlt]:
    """Outbound route from the base station to the field entry point.

    Returns ``[(lat, lon, alt), ...]``: climb over the base, climb to cruise,
    cruise across, descend over the field entry.

    ``max_leg_m`` optionally breaks the cruise into legs no longer than this, so
    long transits get intermediate waypoints (useful for geofence checks and for
    telemetry progress reporting).  Default: one straight cruise leg.
    """
    geo._check_latlon(base_lat, base_lon, "base")
    geo._check_latlon(field_entry_lat, field_entry_lon, "field entry")
    if climb_alt_m <= 0.0:
        raise ValueError(f"climb_alt_m must be > 0, got {climb_alt_m!r}")
    if cruise_alt_m < climb_alt_m:
        raise ValueError(
            f"cruise_alt_m ({cruise_alt_m}) must be >= climb_alt_m ({climb_alt_m})"
        )
    if max_leg_m is not None and max_leg_m <= 0.0:
        raise ValueError(f"max_leg_m must be > 0 or None, got {max_leg_m!r}")

    path: list[LatLonAlt] = [
        (base_lat, base_lon, float(climb_alt_m)),
        (base_lat, base_lon, float(cruise_alt_m)),
    ]

    dist = geo.haversine_m(base_lat, base_lon, field_entry_lat, field_entry_lon)
    if max_leg_m is not None and dist > max_leg_m:
        brg = geo.bearing_deg(base_lat, base_lon, field_entry_lat, field_entry_lon)
        n = int(math.ceil(dist / max_leg_m))
        for i in range(1, n):
            lat, lon = geo.destination_point(base_lat, base_lon, brg, dist * i / n)
            path.append((lat, lon, float(cruise_alt_m)))

    path.append((field_entry_lat, field_entry_lon, float(cruise_alt_m)))
    if cruise_alt_m != climb_alt_m:
        path.append((field_entry_lat, field_entry_lon, float(climb_alt_m)))
    return path


def reverse_transit(path: Sequence[Sequence[float]]) -> list[tuple[float, ...]]:
    """The exact reverse of a transit route, for the trip home.

    Works for ``(lat, lon)`` and ``(lat, lon, alt)`` points alike; tuples are
    returned unchanged apart from their order, so the drone retraces the stored
    route point for point as SPEC.md section 3 requires.
    """
    pts = [tuple(float(v) for v in p) for p in path]
    if not pts:
        return []
    widths = {len(p) for p in pts}
    if len(widths) != 1:
        raise ValueError(f"mixed point widths in path: {sorted(widths)}")
    if widths.pop() < 2:
        raise ValueError("transit points need at least (lat, lon)")
    return list(reversed(pts))


def transit_length_m(path: Sequence[Sequence[float]], include_alt: bool = False) -> float:
    """Length of a transit route in metres (ground track, or 3D with alt)."""
    return geo.polyline_length_m(path, include_alt=include_alt)


def estimate_transit_time_s(
    path: Sequence[Sequence[float]],
    cruise_speed_mps: float,
    climb_speed_mps: float = 2.5,
    descend_speed_mps: float = 1.5,
) -> float:
    """Rough flight time for a transit route.

    Purely-vertical legs are timed at ``climb_speed_mps`` / ``descend_speed_mps``
    (ArduPilot defaults: WPNAV_SPEED_UP 2.5 m/s, WPNAV_SPEED_DN 1.5 m/s);
    horizontal legs at ``cruise_speed_mps``.
    """
    if cruise_speed_mps <= 0 or climb_speed_mps <= 0 or descend_speed_mps <= 0:
        raise ValueError("speeds must be > 0")
    pts = list(path)
    total = 0.0
    for a, b in zip(pts, pts[1:]):
        horiz = geo.haversine_m(a[0], a[1], b[0], b[1])
        dz = (float(b[2]) - float(a[2])) if (len(a) > 2 and len(b) > 2) else 0.0
        if horiz < 0.5 and dz != 0.0:
            total += abs(dz) / (climb_speed_mps if dz > 0 else descend_speed_mps)
        else:
            total += horiz / cruise_speed_mps
            if dz != 0.0:                       # overlapping climb, take the max
                v = climb_speed_mps if dz > 0 else descend_speed_mps
                total += max(0.0, abs(dz) / v - horiz / cruise_speed_mps)
    return total


def transit_bearing_deg(path: Sequence[Sequence[float]]) -> float:
    """Bearing of the overall transit, base to field entry (0 if it has no run)."""
    pts = [p for p in path]
    if len(pts) < 2:
        return 0.0
    return geo.bearing_deg(pts[0][0], pts[0][1], pts[-1][0], pts[-1][1])


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    BASE = (30.7046, 76.2172)
    FIELD = geo.destination_point(BASE[0], BASE[1], 45.0, 600.0)
    out = plan_transit(BASE[0], BASE[1], FIELD[0], FIELD[1], cruise_alt_m=30.0, climb_alt_m=10.0)
    back = reverse_transit(out)
    for i, p in enumerate(out):
        print(f"  out  {i}  {p[0]:.7f} {p[1]:.7f}  {p[2]:5.1f} m")
    print(f"  ground track {transit_length_m(out):.1f} m")
    print(f"  bearing      {transit_bearing_deg(out):.1f} deg")
    print(f"  out time     {estimate_transit_time_s(out, 8.0):.1f} s")
    print(f"  reverse ok   {back == list(reversed(out))}")
