"""WGS84 geodesy for the HecTerra spray-drone system.

Pure standard library (``math`` only) -- no network, no external geodesy
service, no import-time side effects.  Everything here works offline on the
flight computer.

Conventions used across the whole ``common`` package
----------------------------------------------------
* Coordinates are ``(lat, lon)`` tuples, WGS84 decimal degrees, **lat first**.
* Distances in metres, areas in square metres (or acres where named), angles in
  degrees.
* Local tangent-plane coordinates are ``(x, y)`` metres with **x = east**,
  **y = north**.
* Bearings are compass bearings: 0 deg = north, 90 deg = east, clockwise.

Accuracy note
-------------
``haversine_m`` uses the haversine formula with the WGS84 *radius of curvature
in the azimuth of travel* (Euler's formula) evaluated at the mean latitude of
the two points, instead of a fixed global mean radius.

This matters more than it sounds.  ``to_local_xy`` measures northings with the
meridional radius M and eastings with the prime-vertical radius N, and at
Punjab latitudes those differ by 0.5 %.  A fixed-radius haversine therefore
disagrees with the local tangent plane by up to +/-0.25 %, with the sign
depending on the direction of travel -- so an east-west spray row and a
north-south one would convert to different sprayed areas for the same ground.
Euler's radius removes that: distance, bearing, the tangent plane and polygon
area all agree.  Measured against the independent :func:`vincenty_m` below, at
field and transit scale (up to ~5 km) the agreement with the true WGS84 geodesic
is ~1e-10 relative on cardinal headings -- where the radius is exactly M or N --
and ~1e-5 relative (roughly a centimetre per kilometre) on oblique headings,
where the geodesic's azimuth turns along the path and a single radius can only
be first order.  Both are far inside GPS noise.

Pass ``radius_m=EARTH_RADIUS_MEAN_M`` if you specifically want plain-sphere
numbers, e.g. to compare against an online calculator.
"""

from __future__ import annotations

import math
from typing import Iterable, Sequence

__all__ = [
    "WGS84_A",
    "WGS84_F",
    "WGS84_B",
    "WGS84_E2",
    "EARTH_RADIUS_MEAN_M",
    "M2_PER_ACRE",
    "earth_radius_at_lat_m",
    "radius_for_azimuth_m",
    "meridional_radius_m",
    "normal_radius_m",
    "haversine_m",
    "vincenty_m",
    "bearing_deg",
    "destination_point",
    "to_local_xy",
    "from_local_xy",
    "polygon_area_m2",
    "polygon_area_acres",
    "polygon_perimeter_m",
    "polygon_centroid",
    "point_in_polygon",
    "polyline_length_m",
    "normalize_bearing",
    "normalize_lon",
    "m2_to_acres",
    "acres_to_m2",
    "interpolate",
]

# --- WGS84 ellipsoid -------------------------------------------------------
WGS84_A = 6378137.0                      # semi-major axis, m
WGS84_F = 1.0 / 298.257223563            # flattening
WGS84_B = WGS84_A * (1.0 - WGS84_F)      # semi-minor axis, m
WGS84_E2 = WGS84_F * (2.0 - WGS84_F)     # first eccentricity squared

# IUGG mean radius, kept for callers that explicitly want a plain sphere.
EARTH_RADIUS_MEAN_M = 6371008.7714

M2_PER_ACRE = 4046.8564224               # exact, international acre


# --- radii of curvature ----------------------------------------------------
def meridional_radius_m(lat_deg: float) -> float:
    """Radius of curvature in the meridian (north-south) at ``lat_deg``."""
    s = math.sin(math.radians(lat_deg))
    w = 1.0 - WGS84_E2 * s * s
    return WGS84_A * (1.0 - WGS84_E2) / (w * math.sqrt(w))


def normal_radius_m(lat_deg: float) -> float:
    """Radius of curvature in the prime vertical (east-west) at ``lat_deg``."""
    s = math.sin(math.radians(lat_deg))
    return WGS84_A / math.sqrt(1.0 - WGS84_E2 * s * s)


def earth_radius_at_lat_m(lat_deg: float) -> float:
    """Gaussian mean radius of curvature at ``lat_deg`` (sqrt(M * N))."""
    return math.sqrt(meridional_radius_m(lat_deg) * normal_radius_m(lat_deg))


def radius_for_azimuth_m(lat_deg: float, azimuth_deg: float) -> float:
    """Radius of curvature at ``lat_deg`` in the direction ``azimuth_deg``.

    Euler's formula: ``1 / (cos^2(a)/M + sin^2(a)/N)``, with the azimuth measured
    from north.  Due north this is M, due east it is N.  Using it makes
    :func:`haversine_m` agree with :func:`to_local_xy` in every direction.
    """
    m = meridional_radius_m(lat_deg)
    n = normal_radius_m(lat_deg)
    a = math.radians(azimuth_deg)
    ca, sa = math.cos(a), math.sin(a)
    return 1.0 / (ca * ca / m + sa * sa / n)


# --- small helpers ---------------------------------------------------------
def normalize_bearing(deg: float) -> float:
    """Wrap a bearing into [0, 360)."""
    return deg % 360.0


def normalize_lon(deg: float) -> float:
    """Wrap a longitude into [-180, 180)."""
    return (deg + 180.0) % 360.0 - 180.0


def m2_to_acres(m2: float) -> float:
    return m2 / M2_PER_ACRE


def acres_to_m2(acres: float) -> float:
    return acres * M2_PER_ACRE


def _check_latlon(lat: float, lon: float, what: str = "point") -> None:
    if not (-90.0 <= lat <= 90.0):
        raise ValueError(f"{what}: latitude {lat!r} out of range [-90, 90]")
    if not (-180.0 <= lon <= 180.0):
        raise ValueError(f"{what}: longitude {lon!r} out of range [-180, 180]")


# --- core geodesy ----------------------------------------------------------
def haversine_m(
    lat1: float,
    lon1: float,
    lat2: float,
    lon2: float,
    radius_m: float | None = None,
) -> float:
    """Distance between two WGS84 points, in metres.

    Haversine formula on a sphere whose radius is the WGS84 radius of curvature
    at the mean latitude *in the direction of travel* (see the module docstring
    for why that matters).  Override with ``radius_m`` for a plain sphere.
    """
    if radius_m is None:
        mid_lat = 0.5 * (lat1 + lat2)
        north = lat2 - lat1
        east = normalize_lon(lon2 - lon1) * math.cos(math.radians(mid_lat))
        az = 0.0 if (north == 0.0 and east == 0.0) else math.degrees(
            math.atan2(east, north)
        )
        radius_m = radius_for_azimuth_m(mid_lat, az)
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = phi2 - phi1
    dlam = math.radians(normalize_lon(lon2 - lon1))
    a = (
        math.sin(dphi * 0.5) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlam * 0.5) ** 2
    )
    # clamp guards against a>1 from floating point at antipodes
    return 2.0 * radius_m * math.asin(math.sqrt(min(1.0, a)))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial great-circle bearing from point 1 to point 2, degrees [0, 360)."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dlam = math.radians(normalize_lon(lon2 - lon1))
    y = math.sin(dlam) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlam)
    if x == 0.0 and y == 0.0:
        return 0.0
    return normalize_bearing(math.degrees(math.atan2(y, x)))


def destination_point(
    lat: float,
    lon: float,
    bearing_deg: float,
    dist_m: float,
    radius_m: float | None = None,
) -> tuple[float, float]:
    """Point reached by travelling ``dist_m`` from (lat, lon) on ``bearing_deg``.

    Returns ``(lat, lon)``.  Inverse of :func:`haversine_m` + :func:`bearing_deg`
    to sub-millimetre over the distances this system flies.
    """
    _check_latlon(lat, lon, "destination_point origin")
    theta = math.radians(bearing_deg)
    phi1 = math.radians(lat)
    lam1 = math.radians(lon)

    def step(r: float) -> tuple[float, float]:
        delta = dist_m / r
        sin_phi2 = (
            math.sin(phi1) * math.cos(delta)
            + math.cos(phi1) * math.sin(delta) * math.cos(theta)
        )
        sin_phi2 = max(-1.0, min(1.0, sin_phi2))
        phi2 = math.asin(sin_phi2)
        lam2 = lam1 + math.atan2(
            math.sin(theta) * math.sin(delta) * math.cos(phi1),
            math.cos(delta) - math.sin(phi1) * sin_phi2,
        )
        return (math.degrees(phi2), normalize_lon(math.degrees(lam2)))

    if radius_m is not None:
        return step(radius_m)

    # One refinement: start with the radius at the origin, then redo it with the
    # radius at the mean latitude, so this stays the exact inverse of
    # haversine_m (which uses the mean latitude) rather than drifting by a
    # centimetre or so over a few kilometres.
    first = step(radius_for_azimuth_m(lat, bearing_deg))
    return step(radius_for_azimuth_m(0.5 * (lat + first[0]), bearing_deg))


def vincenty_m(
    lat1: float, lon1: float, lat2: float, lon2: float, tol: float = 1e-12
) -> float:
    """True WGS84 ellipsoidal geodesic distance (Vincenty inverse), in metres.

    Slower and iterative, so :func:`haversine_m` is the one the rest of this
    package calls.  This exists as an independent reference: the test suite uses
    it to prove ``haversine_m`` is accurate at field and transit scale.  Returns
    ``nan`` if the iteration fails to converge (near-antipodal points).
    """
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(normalize_lon(lon2 - lon1))
    u1 = math.atan((1.0 - WGS84_F) * math.tan(phi1))
    u2 = math.atan((1.0 - WGS84_F) * math.tan(phi2))
    sin_u1, cos_u1 = math.sin(u1), math.cos(u1)
    sin_u2, cos_u2 = math.sin(u2), math.cos(u2)

    lam = dl
    for _ in range(200):
        sin_lam, cos_lam = math.sin(lam), math.cos(lam)
        sin_sigma = math.hypot(
            cos_u2 * sin_lam, cos_u1 * sin_u2 - sin_u1 * cos_u2 * cos_lam
        )
        if sin_sigma == 0.0:
            return 0.0                                  # coincident points
        cos_sigma = sin_u1 * sin_u2 + cos_u1 * cos_u2 * cos_lam
        sigma = math.atan2(sin_sigma, cos_sigma)
        sin_alpha = cos_u1 * cos_u2 * sin_lam / sin_sigma
        cos2_alpha = 1.0 - sin_alpha * sin_alpha
        cos_2sm = (
            cos_sigma - 2.0 * sin_u1 * sin_u2 / cos2_alpha if cos2_alpha != 0.0 else 0.0
        )
        c = WGS84_F / 16.0 * cos2_alpha * (4.0 + WGS84_F * (4.0 - 3.0 * cos2_alpha))
        lam_prev = lam
        lam = dl + (1.0 - c) * WGS84_F * sin_alpha * (
            sigma
            + c * sin_sigma * (cos_2sm + c * cos_sigma * (-1.0 + 2.0 * cos_2sm ** 2))
        )
        if abs(lam - lam_prev) < tol:
            break
    else:
        return float("nan")

    u2_ = cos2_alpha * (WGS84_A ** 2 - WGS84_B ** 2) / WGS84_B ** 2
    a_ = 1.0 + u2_ / 16384.0 * (4096.0 + u2_ * (-768.0 + u2_ * (320.0 - 175.0 * u2_)))
    b_ = u2_ / 1024.0 * (256.0 + u2_ * (-128.0 + u2_ * (74.0 - 47.0 * u2_)))
    d_sigma = (
        b_
        * sin_sigma
        * (
            cos_2sm
            + b_
            / 4.0
            * (
                cos_sigma * (-1.0 + 2.0 * cos_2sm ** 2)
                - b_
                / 6.0
                * cos_2sm
                * (-3.0 + 4.0 * sin_sigma ** 2)
                * (-3.0 + 4.0 * cos_2sm ** 2)
            )
        )
    )
    return WGS84_B * a_ * (sigma - d_sigma)


# --- local tangent plane ---------------------------------------------------
def to_local_xy(
    lat: float, lon: float, origin_lat: float, origin_lon: float
) -> tuple[float, float]:
    """Project (lat, lon) to local metres about an origin.

    Equirectangular local tangent plane using the WGS84 radii of curvature at
    the origin latitude.  ``x`` is east, ``y`` is north.  Error is well under
    0.1 % out to a few km from the origin, which covers any single field plus
    its transit leg.
    """
    m = meridional_radius_m(origin_lat)
    n = normal_radius_m(origin_lat)
    dlat = math.radians(lat - origin_lat)
    dlon = math.radians(normalize_lon(lon - origin_lon))
    x = n * math.cos(math.radians(origin_lat)) * dlon
    y = m * dlat
    return (x, y)


def from_local_xy(
    x: float, y: float, origin_lat: float, origin_lon: float
) -> tuple[float, float]:
    """Inverse of :func:`to_local_xy`.  Returns ``(lat, lon)``."""
    m = meridional_radius_m(origin_lat)
    n = normal_radius_m(origin_lat)
    lat = origin_lat + math.degrees(y / m)
    coslat = math.cos(math.radians(origin_lat))
    if abs(coslat) < 1e-12:                      # at a pole, longitude is moot
        lon = origin_lon
    else:
        lon = origin_lon + math.degrees(x / (n * coslat))
    return (lat, normalize_lon(lon))


# --- polygons --------------------------------------------------------------
def _ring(coords: Sequence[Sequence[float]]) -> list[tuple[float, float]]:
    """Normalise a lat/lon ring: open it (drop a repeated closing vertex)."""
    pts = [(float(c[0]), float(c[1])) for c in coords]
    if len(pts) >= 2 and pts[0] == pts[-1]:
        pts = pts[:-1]
    if len(pts) < 3:
        raise ValueError(f"polygon needs at least 3 distinct vertices, got {len(pts)}")
    return pts


def polygon_centroid(coords: Sequence[Sequence[float]]) -> tuple[float, float]:
    """Area-weighted centroid of a lat/lon ring, as ``(lat, lon)``.

    Falls back to the vertex mean for a degenerate (zero-area) ring.
    """
    pts = _ring(coords)
    olat = sum(p[0] for p in pts) / len(pts)
    olon = sum(p[1] for p in pts) / len(pts)
    xy = [to_local_xy(la, lo, olat, olon) for la, lo in pts]

    a2 = 0.0
    cx = 0.0
    cy = 0.0
    for i in range(len(xy)):
        x0, y0 = xy[i]
        x1, y1 = xy[(i + 1) % len(xy)]
        cross = x0 * y1 - x1 * y0
        a2 += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if abs(a2) < 1e-12:
        return (olat, olon)
    cx /= 3.0 * a2
    cy /= 3.0 * a2
    return from_local_xy(cx, cy, olat, olon)


def polygon_area_m2(coords: Sequence[Sequence[float]]) -> float:
    """Area of a lat/lon ring in square metres (always positive).

    The ring is projected to the local tangent plane about its vertex mean and
    measured with the shoelace formula.  Winding order does not matter.
    """
    pts = _ring(coords)
    olat = sum(p[0] for p in pts) / len(pts)
    olon = sum(p[1] for p in pts) / len(pts)
    xy = [to_local_xy(la, lo, olat, olon) for la, lo in pts]
    acc = 0.0
    for i in range(len(xy)):
        x0, y0 = xy[i]
        x1, y1 = xy[(i + 1) % len(xy)]
        acc += x0 * y1 - x1 * y0
    return abs(acc) * 0.5


def polygon_area_acres(coords: Sequence[Sequence[float]]) -> float:
    """Area of a lat/lon ring in acres.  Billing uses this."""
    return m2_to_acres(polygon_area_m2(coords))


def polygon_perimeter_m(coords: Sequence[Sequence[float]]) -> float:
    """Perimeter of a lat/lon ring in metres."""
    pts = _ring(coords)
    total = 0.0
    for i in range(len(pts)):
        a = pts[i]
        b = pts[(i + 1) % len(pts)]
        total += haversine_m(a[0], a[1], b[0], b[1])
    return total


def point_in_polygon(
    lat: float,
    lon: float,
    coords: Sequence[Sequence[float]],
    on_edge_is_inside: bool = True,
) -> bool:
    """Ray-casting point-in-polygon test for a lat/lon ring.

    Exact for the field-sized polygons this system handles.  Points lying on an
    edge return ``on_edge_is_inside``.
    """
    pts = _ring(coords)
    n = len(pts)
    eps = 1e-12

    # on-edge check first: ray casting is undefined on the boundary
    for i in range(n):
        y0, x0 = pts[i]
        y1, x1 = pts[(i + 1) % n]
        cross = (x1 - x0) * (lat - y0) - (y1 - y0) * (lon - x0)
        if abs(cross) <= eps:
            if min(x0, x1) - eps <= lon <= max(x0, x1) + eps and \
               min(y0, y1) - eps <= lat <= max(y0, y1) + eps:
                return on_edge_is_inside

    inside = False
    for i in range(n):
        y0, x0 = pts[i]
        y1, x1 = pts[(i + 1) % n]
        if (y0 > lat) != (y1 > lat):
            x_at = x0 + (lat - y0) * (x1 - x0) / (y1 - y0)
            if lon < x_at:
                inside = not inside
    return inside


# --- paths -----------------------------------------------------------------
def polyline_length_m(
    points: Iterable[Sequence[float]], include_alt: bool = False
) -> float:
    """Length of a polyline of ``(lat, lon)`` or ``(lat, lon, alt)`` points.

    With ``include_alt`` the vertical component is added in 3D (only valid when
    every point carries an altitude in the same reference frame).
    """
    pts = list(points)
    total = 0.0
    for a, b in zip(pts, pts[1:]):
        d = haversine_m(a[0], a[1], b[0], b[1])
        if include_alt and len(a) > 2 and len(b) > 2:
            dz = float(b[2]) - float(a[2])
            d = math.hypot(d, dz)
        total += d
    return total


def interpolate(
    a: Sequence[float], b: Sequence[float], frac: float
) -> tuple[float, float]:
    """Point ``frac`` of the way from ``a`` to ``b`` along the great circle.

    Linear in the local tangent plane, which is what the segment lengths in
    this package assume.  ``frac`` is clamped to [0, 1].
    """
    frac = max(0.0, min(1.0, float(frac)))
    olat, olon = float(a[0]), float(a[1])
    bx, by = to_local_xy(float(b[0]), float(b[1]), olat, olon)
    return from_local_xy(bx * frac, by * frac, olat, olon)


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    BASE = (30.7046, 76.2172)
    far = destination_point(BASE[0], BASE[1], 45.0, 1000.0)
    print(f"base              {BASE}")
    print(f"1 km on brg 45    {far}")
    print(f"  back-distance   {haversine_m(BASE[0], BASE[1], *far):.6f} m")
    print(f"  back-bearing    {bearing_deg(BASE[0], BASE[1], *far):.6f} deg")
    sq = [
        BASE,
        destination_point(BASE[0], BASE[1], 90.0, 200.0),
        destination_point(*destination_point(BASE[0], BASE[1], 90.0, 200.0), 0.0, 200.0),
        destination_point(BASE[0], BASE[1], 0.0, 200.0),
    ]
    print(f"200 m square      {polygon_area_m2(sq):.3f} m2 "
          f"= {polygon_area_acres(sq):.6f} acres (expect 40000 m2 / 9.8842 ac)")
    print(f"centre inside     {point_in_polygon(*polygon_centroid(sq), sq)}")
