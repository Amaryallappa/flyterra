"""Spray coverage path planning -- boustrophedon (back-and-forth) field passes.

This is the core field-work algorithm for the HecTerra spray drone.  Given a
field boundary it produces the ordered waypoint list the drone flies with the
sprayer running, plus the machinery to cut that list into tank-sized "sorties"
so the drone can fly home, refill, and **resume exactly where it ran dry** --
the refill-and-resume loop in SPEC.md section 3.

Method
------
1. Project the lat/lon boundary into a local tangent plane (metres, x=east,
   y=north) about the field centroid -- see :mod:`common.geo`.
2. Rotate so the requested row bearing lies along +x.
3. Slice with horizontal lines spaced ``swath_width_m * (1 - overlap_pct/100)``
   and intersect each line with the polygon (shapely).  A line may cut a concave
   polygon in several disjoint pieces; each piece becomes its own pass.
4. Order the pieces serpentine so the drone alternates direction and the turns
   are short.
5. Rotate back and unproject to lat/lon.

If ``angle_deg`` is None the planner tries bearings 0..175 in 5 deg steps and
keeps the one with the shortest total path (working legs + turns), tie-broken on
fewest passes.  On a long thin field that puts the rows along the long axis,
which is what a real operator asks for.

Coordinates are ``(lat, lon)`` throughout.  Bearings are compass bearings
(0 = north, 90 = east), matching Mission Planner's survey-grid "angle".
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field as _dc_field
from typing import Iterable, Sequence

from shapely.geometry import LineString, MultiPolygon, Point, Polygon
from shapely.geometry.base import BaseGeometry

from . import geo

__all__ = [
    "CoveragePass",
    "CoveragePlan",
    "Sortie",
    "plan_coverage",
    "plan_coverage_detailed",
    "split_path_by_capacity",
    "concat_sorties",
    "path_length_m",
    "estimate_spray_time_s",
    "swath_polygon",
    "coverage_fraction",
]

LatLon = tuple[float, float]

# A line intersection shorter than this is treated as a tangency, not a pass.
_MIN_SEGMENT_M = 1e-6


# ---------------------------------------------------------------------------
# results
# ---------------------------------------------------------------------------
@dataclass
class CoveragePass:
    """One working leg: the sprayer is ON from ``points[0]`` to ``points[-1]``."""

    index: int
    points: list[LatLon]
    length_m: float
    row: int = 0            # which slice line this pass came from, 0 at the first

    @property
    def start(self) -> LatLon:
        return self.points[0]

    @property
    def end(self) -> LatLon:
        return self.points[-1]


@dataclass
class CoveragePlan:
    """Everything a mission builder needs about one field's coverage."""

    passes: list[CoveragePass]
    waypoints: list[LatLon]
    pass_of_waypoint: list[int]          # parallel to waypoints; -1 = not in a pass
    angle_deg: float
    swath_width_m: float
    spacing_m: float
    overlap_pct: float
    headland_m: float
    boundary: list[LatLon] = _dc_field(default_factory=list)

    @property
    def n_passes(self) -> int:
        return len(self.passes)

    @property
    def working_length_m(self) -> float:
        """Distance flown with the sprayer on."""
        return sum(p.length_m for p in self.passes)

    @property
    def total_length_m(self) -> float:
        """Working legs plus the turns between them."""
        return path_length_m(self.waypoints)

    @property
    def turn_length_m(self) -> float:
        return self.total_length_m - self.working_length_m

    @property
    def sprayed_area_m2(self) -> float:
        """Area the swaths cover, before any overlap is deducted."""
        return self.working_length_m * self.swath_width_m

    @property
    def field_area_m2(self) -> float:
        return geo.polygon_area_m2(self.boundary) if self.boundary else 0.0

    @property
    def field_area_acres(self) -> float:
        return geo.m2_to_acres(self.field_area_m2)


@dataclass
class Sortie:
    """One tankful of work, as a slice of a full coverage path.

    ``start_index``/``start_fraction`` locate the first point on the *original*
    path: it is ``frac`` of the way along the leg that begins at original
    waypoint ``start_index``.  ``start_fraction == 0.0`` means the sortie starts
    exactly on original waypoint ``start_index``.  ``end_index``/``end_fraction``
    do the same for the last point.

    Consecutive sorties share that cut position exactly -- sortie *k*'s end is
    sortie *k+1*'s start -- so the drone resumes spraying from the precise spot
    where the tank ran dry.  Because of that the ``path`` lists share one seam
    point; use :func:`concat_sorties` to rejoin them losslessly.
    """

    index: int
    path: list[LatLon]
    start_index: int
    start_fraction: float
    end_index: int
    end_fraction: float
    length_m: float
    area_acres: float

    @property
    def resume_point(self) -> LatLon:
        """Where the drone must fly to, to pick this sortie up."""
        return self.path[0]


# ---------------------------------------------------------------------------
# internals
# ---------------------------------------------------------------------------
def _rot(x: float, y: float, c: float, s: float) -> tuple[float, float]:
    return (x * c - y * s, x * s + y * c)


def _boundary_to_polygon(
    boundary: Sequence[Sequence[float]], origin: LatLon
) -> Polygon:
    ring = geo._ring(boundary)
    xy = [geo.to_local_xy(la, lo, origin[0], origin[1]) for la, lo in ring]
    poly = Polygon(xy)
    if not poly.is_valid:
        # self-touching rings from sloppy hand-drawn field boundaries
        poly = poly.buffer(0)
    if poly.is_empty:
        raise ValueError("field boundary encloses no area")
    return poly


def _parts(geom: BaseGeometry) -> list[Polygon]:
    if geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return [g for g in geom.geoms if isinstance(g, Polygon) and not g.is_empty]
    return [g for g in getattr(geom, "geoms", []) if isinstance(g, Polygon) and not g.is_empty]


def _row_positions(ymin: float, ymax: float, swath: float, spacing: float) -> list[float]:
    """Y offsets of the slice lines, so the swaths cover [ymin, ymax] fully.

    The first and last lines sit half a swath inside the extremes, and the gap
    between lines is shrunk evenly to fit a whole number of rows.  That is what
    a real planner does -- it spreads the leftover as extra overlap rather than
    leaving a thin uncovered strip at one edge.
    """
    span = ymax - ymin
    if span <= swath or span <= 0.0:
        return [0.5 * (ymin + ymax)]
    # The tolerance has to absorb the ~1e-7 m of float noise the lat/lon <-> XY
    # round trip leaves in the span.  Too tight and an exactly-fitting field
    # gains a spurious extra row: a whole redundant pass, double-dosing a strip
    # of crop and burning a tankful.  1e-6 of a row spacing is still far below
    # any real tolerance.
    n = int(math.ceil((span - swath) / spacing - 1e-6)) + 1
    n = max(2, n)
    step = (span - swath) / (n - 1)
    return [ymin + 0.5 * swath + i * step for i in range(n)]


def _slice_polygon(
    poly: Polygon, swath: float, spacing: float, overshoot: float
) -> list[tuple[int, list[tuple[tuple[float, float], tuple[float, float]]]]]:
    """Cut a rotated polygon into rows of horizontal segments.

    Returns ``[(row_index, [(p0, p1), ...]), ...]`` with each row's segments
    sorted left to right.  Rows that miss the polygon entirely are dropped.
    """
    xmin, ymin, xmax, ymax = poly.bounds
    out: list[tuple[int, list[tuple[tuple[float, float], tuple[float, float]]]]] = []
    pad = 1.0 + overshoot
    for row, y in enumerate(_row_positions(ymin, ymax, swath, spacing)):
        line = LineString([(xmin - pad, y), (xmax + pad, y)])
        inter = line.intersection(poly)
        if inter.is_empty:
            continue
        geoms = [inter] if inter.geom_type == "LineString" else list(getattr(inter, "geoms", []))
        segs: list[tuple[tuple[float, float], tuple[float, float]]] = []
        for g in geoms:
            if g.geom_type != "LineString" or g.length <= _MIN_SEGMENT_M:
                continue
            cs = list(g.coords)
            a, b = cs[0], cs[-1]
            if a[0] > b[0]:
                a, b = b, a
            if overshoot > 0.0:
                a = (a[0] - overshoot, a[1])
                b = (b[0] + overshoot, b[1])
            segs.append((a, b))
        if segs:
            segs.sort(key=lambda s: s[0][0])
            out.append((row, segs))
    return out


def _serpentine(
    rows: list[tuple[int, list[tuple[tuple[float, float], tuple[float, float]]]]],
    start_from: tuple[float, float] | None = None,
) -> list[tuple[int, tuple[float, float], tuple[float, float]]]:
    """Order row segments into a back-and-forth route.

    For each row we choose the travel direction greedily: whichever end of the
    row's segment set is nearer the previous pass's exit.  On a convex field
    that reduces to strict alternation; on a concave one it avoids pointless
    cross-field jumps.
    """
    ordered: list[tuple[int, tuple[float, float], tuple[float, float]]] = []
    cursor = start_from
    for row, segs in rows:
        if cursor is None:
            forward = True
        else:
            fwd_entry = segs[0][0]
            bwd_entry = segs[-1][1]
            d_fwd = math.hypot(fwd_entry[0] - cursor[0], fwd_entry[1] - cursor[1])
            d_bwd = math.hypot(bwd_entry[0] - cursor[0], bwd_entry[1] - cursor[1])
            forward = d_fwd <= d_bwd
        seq = segs if forward else [(b, a) for a, b in reversed(segs)]
        for a, b in seq:
            ordered.append((row, a, b))
        cursor = ordered[-1][2]
    return ordered


def _plan_one_polygon(
    poly: Polygon,
    origin: LatLon,
    angle_deg: float,
    swath: float,
    spacing: float,
    overshoot: float,
    start_from_xy: tuple[float, float] | None,
) -> tuple[list[tuple[list[LatLon], float, int]], tuple[float, float] | None]:
    """Plan one simple polygon.  Returns (passes, exit point in unrotated XY)."""
    # A row on compass bearing B points along (sin B, cos B) in local XY, which
    # is at angle 90 - B from +x.  Rotating the field by alpha = B - 90 puts the
    # rows along +x, so horizontal slice lines cut across them.
    alpha = math.radians(angle_deg - 90.0)
    c, s = math.cos(alpha), math.sin(alpha)          # forward
    ci, si = math.cos(-alpha), math.sin(-alpha)      # inverse

    rot = Polygon([_rot(x, y, c, s) for x, y in poly.exterior.coords])
    if poly.interiors:
        rot = Polygon(
            rot.exterior,
            [[_rot(x, y, c, s) for x, y in ring.coords] for ring in poly.interiors],
        )
    if not rot.is_valid:
        rot = rot.buffer(0)
        if not isinstance(rot, Polygon) or rot.is_empty:
            return [], start_from_xy

    cursor_rot = _rot(*start_from_xy, c, s) if start_from_xy is not None else None
    rows = _slice_polygon(rot, swath, spacing, overshoot)
    if not rows:
        return [], start_from_xy

    passes: list[tuple[list[LatLon], float, int]] = []
    exit_xy: tuple[float, float] | None = start_from_xy
    for row, a_rot, b_rot in _serpentine(rows, cursor_rot):
        a = _rot(a_rot[0], a_rot[1], ci, si)
        b = _rot(b_rot[0], b_rot[1], ci, si)
        pa = geo.from_local_xy(a[0], a[1], origin[0], origin[1])
        pb = geo.from_local_xy(b[0], b[1], origin[0], origin[1])
        length = math.hypot(b[0] - a[0], b[1] - a[1])
        passes.append(([pa, pb], length, row))
        exit_xy = b
    return passes, exit_xy


def _polygon_route(
    polys: list[Polygon],
    origin: LatLon,
    angle_deg: float,
    swath: float,
    spacing: float,
    overshoot: float,
) -> list[tuple[list[LatLon], float, int]]:
    """Plan every part of a (possibly multi-part) field, nearest part first."""
    remaining = list(polys)
    out: list[tuple[list[LatLon], float, int]] = []
    cursor: tuple[float, float] | None = None
    while remaining:
        if cursor is None:
            nxt = remaining.pop(0)
        else:
            here = Point(cursor)
            best_i = min(range(len(remaining)), key=lambda i: remaining[i].distance(here))
            nxt = remaining.pop(best_i)
        got, cursor = _plan_one_polygon(
            nxt, origin, angle_deg, swath, spacing, overshoot, cursor
        )
        out.extend(got)
    return out


def _route_cost(passes: list[tuple[list[LatLon], float, int]], origin: LatLon) -> float:
    """Working length + turn length, in metres, measured in the tangent plane."""
    if not passes:
        return math.inf
    total = sum(p[1] for p in passes)
    for prev, cur in zip(passes, passes[1:]):
        a = geo.to_local_xy(prev[0][-1][0], prev[0][-1][1], origin[0], origin[1])
        b = geo.to_local_xy(cur[0][0][0], cur[0][0][1], origin[0], origin[1])
        total += math.hypot(b[0] - a[0], b[1] - a[1])
    return total


# ---------------------------------------------------------------------------
# public API
# ---------------------------------------------------------------------------
def plan_coverage_detailed(
    boundary: Sequence[Sequence[float]],
    swath_width_m: float,
    overlap_pct: float = 0.0,
    angle_deg: float | None = None,
    headland_m: float = 0.0,
    overshoot_m: float = 0.0,
    angle_step_deg: float = 5.0,
) -> CoveragePlan:
    """Plan a boustrophedon spray path and return the full :class:`CoveragePlan`.

    ``boundary``      field ring as ``[(lat, lon), ...]``, open or closed.
    ``swath_width_m`` the sprayed band width under the drone.
    ``overlap_pct``   0..<100; row spacing is ``swath * (1 - overlap/100)``.
    ``angle_deg``     compass bearing of the rows, or None to optimise.
    ``headland_m``    shrink the field inward by this much first, so the drone
                      turns outside the crop.
    ``overshoot_m``   extend each pass past the boundary (0 by default: the
                      sprayer must not run over a neighbour's land).
    """
    if swath_width_m <= 0.0:
        raise ValueError(f"swath_width_m must be > 0, got {swath_width_m!r}")
    if not (0.0 <= overlap_pct < 100.0):
        raise ValueError(f"overlap_pct must be in [0, 100), got {overlap_pct!r}")
    if headland_m < 0.0:
        raise ValueError(f"headland_m must be >= 0, got {headland_m!r}")

    spacing = swath_width_m * (1.0 - overlap_pct / 100.0)
    ring = geo._ring(boundary)
    origin = geo.polygon_centroid(ring)
    poly = _boundary_to_polygon(ring, origin)

    work = poly
    if headland_m > 0.0:
        work = poly.buffer(-headland_m, join_style=2)
        if work.is_empty:
            return CoveragePlan(
                passes=[], waypoints=[], pass_of_waypoint=[],
                angle_deg=0.0 if angle_deg is None else float(angle_deg),
                swath_width_m=swath_width_m, spacing_m=spacing,
                overlap_pct=overlap_pct, headland_m=headland_m,
                boundary=list(ring),
            )
    polys = _parts(work)
    if not polys:
        raise ValueError("field boundary encloses no workable area")

    if angle_deg is None:
        best_angle = 0.0
        best: list[tuple[list[LatLon], float, int]] = []
        best_cost = math.inf
        a = 0.0
        while a < 180.0 - 1e-9:
            cand = _polygon_route(polys, origin, a, swath_width_m, spacing, overshoot_m)
            cost = _route_cost(cand, origin)
            # shortest path wins; equal-length ties go to the plan with fewer
            # passes (fewer turns = less battery and less time), then lower angle
            if cand and (
                cost < best_cost - 1e-6
                or (abs(cost - best_cost) <= 1e-6 and len(cand) < len(best))
            ):
                best_angle, best, best_cost = a, cand, cost
            a += angle_step_deg
        chosen_angle, raw = best_angle, best
    else:
        chosen_angle = float(angle_deg) % 180.0
        raw = _polygon_route(polys, origin, chosen_angle, swath_width_m, spacing, overshoot_m)

    passes = [
        CoveragePass(index=i, points=list(pts), length_m=length, row=row)
        for i, (pts, length, row) in enumerate(raw)
    ]

    waypoints: list[LatLon] = []
    pass_of_waypoint: list[int] = []
    for p in passes:
        for pt in p.points:
            waypoints.append(pt)
            pass_of_waypoint.append(p.index)

    return CoveragePlan(
        passes=passes,
        waypoints=waypoints,
        pass_of_waypoint=pass_of_waypoint,
        angle_deg=chosen_angle,
        swath_width_m=swath_width_m,
        spacing_m=spacing,
        overlap_pct=overlap_pct,
        headland_m=headland_m,
        boundary=list(ring),
    )


def plan_coverage(
    boundary: Sequence[Sequence[float]],
    swath_width_m: float,
    overlap_pct: float = 0.0,
    angle_deg: float | None = None,
    headland_m: float = 0.0,
    **kwargs,
) -> list[LatLon]:
    """Ordered ``(lat, lon)`` waypoints of the boustrophedon spray path.

    Thin wrapper over :func:`plan_coverage_detailed`; use that one when you need
    the per-pass structure (``build_spray_mission`` does, to bracket each pass
    with DO_SPRAYER).
    """
    return plan_coverage_detailed(
        boundary, swath_width_m, overlap_pct, angle_deg, headland_m, **kwargs
    ).waypoints


# ---------------------------------------------------------------------------
# tank capacity splitting -- the refill-and-resume loop
# ---------------------------------------------------------------------------
def split_path_by_capacity(
    path: Sequence[Sequence[float]],
    area_per_tank_acres: float,
    swath_width_m: float,
    spray_legs: Sequence[bool] | None = None,
    allow_mid_leg_split: bool = True,
) -> list[Sortie]:
    """Cut a coverage path into consecutive sorties of at most one tankful.

    ``area_per_tank_acres``  how much ground one full tank treats, e.g.
                             ``tank_litres / dose_litres_per_acre``.
    ``spray_legs``           optional ``len(path) - 1`` booleans marking which
                             legs actually spray.  Turn legs between passes
                             consume no chemical, so passing this (from
                             ``CoveragePlan.pass_of_waypoint``) gives a tighter,
                             more honest split.  Default: every leg sprays.
    ``allow_mid_leg_split``  if a single leg needs more than a tankful, break it
                             with an interpolated waypoint (what a real spray
                             drone does on a long pass).  With this off the leg
                             is kept whole and that sortie overruns capacity.

    Returns a list of :class:`Sortie`.  Sortie *k*'s end position equals sortie
    *k+1*'s start position exactly, so the drone resumes from the precise spot
    it ran dry; :func:`concat_sorties` rejoins them without duplicating the seam.
    """
    pts = [(float(p[0]), float(p[1])) for p in path]
    if len(pts) < 2:
        return (
            []
            if not pts
            else [Sortie(0, list(pts), 0, 0.0, 0, 0.0, 0.0, 0.0)]
        )
    if area_per_tank_acres <= 0.0:
        raise ValueError(f"area_per_tank_acres must be > 0, got {area_per_tank_acres!r}")
    if swath_width_m <= 0.0:
        raise ValueError(f"swath_width_m must be > 0, got {swath_width_m!r}")

    n_legs = len(pts) - 1
    if spray_legs is None:
        sprays = [True] * n_legs
    else:
        if len(spray_legs) != n_legs:
            raise ValueError(
                f"spray_legs has {len(spray_legs)} entries, path has {n_legs} legs"
            )
        sprays = [bool(b) for b in spray_legs]

    cap_m2 = geo.acres_to_m2(area_per_tank_acres)
    # metres of travel one tank covers, on a spraying leg
    cap_m = cap_m2 / swath_width_m

    leg_len = [geo.haversine_m(a[0], a[1], b[0], b[1]) for a, b in zip(pts, pts[1:])]

    # Walk the legs accumulating sprayed distance; cut when the tank is spent.
    # A cut is recorded as (leg_index, fraction_along_that_leg).
    cuts: list[tuple[int, float]] = [(0, 0.0)]
    used = 0.0
    i = 0
    while i < n_legs:
        length = leg_len[i]
        start_frac = cuts[-1][1] if cuts[-1][0] == i else 0.0
        remaining_leg = length * (1.0 - start_frac)
        cost = remaining_leg if sprays[i] else 0.0

        if cost <= 0.0 or used + cost <= cap_m + 1e-9:
            used += cost
            i += 1
            continue

        # this leg does not fit
        room = cap_m - used
        if allow_mid_leg_split and room > 1e-6 and length > 1e-9:
            frac = start_frac + room / length
            frac = min(1.0 - 1e-12, max(start_frac, frac))
            cuts.append((i, frac))
        else:
            if i == cuts[-1][0] and start_frac <= 0.0 and used <= 1e-9:
                # a whole leg bigger than a tank and we may not split it:
                # emit it alone rather than looping forever
                used = cost
                i += 1
                continue
            cuts.append((i, start_frac))
        used = 0.0

    cuts.append((n_legs - 1, 1.0))

    def point_at(leg: int, frac: float) -> LatLon:
        if frac <= 0.0:
            return pts[leg]
        if frac >= 1.0:
            return pts[leg + 1]
        return geo.interpolate(pts[leg], pts[leg + 1], frac)

    sorties: list[Sortie] = []
    for k in range(len(cuts) - 1):
        (s_leg, s_frac) = cuts[k]
        (e_leg, e_frac) = cuts[k + 1]

        sub: list[LatLon] = [point_at(s_leg, s_frac)]
        # original waypoints strictly inside this span
        first_full = s_leg + 1 if s_frac > 0.0 else s_leg + 1
        last_full = e_leg if e_frac > 0.0 else e_leg
        for idx in range(first_full, last_full + 1):
            p = pts[idx]
            if p != sub[-1]:
                sub.append(p)
        tail = point_at(e_leg, e_frac)
        if tail != sub[-1]:
            sub.append(tail)
        if len(sub) < 2:
            continue

        length = geo.polyline_length_m(sub)
        # only the spraying share of this sortie bills against the tank
        sprayed = 0.0
        for j in range(s_leg, e_leg + 1):
            lo = s_frac if j == s_leg else 0.0
            hi = e_frac if j == e_leg else 1.0
            if hi > lo and sprays[j]:
                sprayed += leg_len[j] * (hi - lo)

        sorties.append(
            Sortie(
                index=len(sorties),
                path=sub,
                start_index=s_leg,
                start_fraction=s_frac,
                end_index=e_leg,
                end_fraction=e_frac,
                length_m=length,
                area_acres=geo.m2_to_acres(sprayed * swath_width_m),
            )
        )
    return sorties


def concat_sorties(sorties: Sequence[Sortie]) -> list[LatLon]:
    """Rejoin sorties into one path, dropping the duplicated seam points.

    With ``allow_mid_leg_split=False`` this reproduces the input path to
    :func:`split_path_by_capacity` exactly.  With mid-leg splitting on, the
    result additionally contains the interpolated cut points, which lie on the
    original legs -- the geometry and total length are unchanged.
    """
    out: list[LatLon] = []
    for s in sorties:
        pts = s.path if not out else s.path[1:] if s.path and s.path[0] == out[-1] else s.path
        out.extend(pts)
    return out


# ---------------------------------------------------------------------------
# measurement helpers
# ---------------------------------------------------------------------------
def path_length_m(path: Iterable[Sequence[float]]) -> float:
    """Ground distance along a ``(lat, lon)`` path, in metres."""
    return geo.polyline_length_m(path)


def estimate_spray_time_s(
    path: Iterable[Sequence[float]], speed_mps: float, turn_s: float = 0.0
) -> float:
    """Seconds to fly ``path`` at ``speed_mps``, plus ``turn_s`` per vertex.

    ``turn_s`` lets a caller add the real decelerate/turn/accelerate penalty at
    each waypoint; leave it 0 for the pure cruise estimate.
    """
    if speed_mps <= 0.0:
        raise ValueError(f"speed_mps must be > 0, got {speed_mps!r}")
    pts = list(path)
    turns = max(0, len(pts) - 2)
    return path_length_m(pts) / speed_mps + turns * turn_s


def swath_polygon(
    passes: Sequence[CoveragePass] | Sequence[Sequence[Sequence[float]]],
    swath_width_m: float,
    origin: LatLon | None = None,
):
    """Union of the sprayed bands, as a shapely geometry in local XY metres.

    Flat end caps: the sprayer stops at the end of each pass, it does not spray
    a round blob past it.  ``origin`` defaults to the first point of the first
    pass; pass the field centroid to compare against a boundary projected the
    same way.
    """
    seqs: list[list[LatLon]] = []
    for p in passes:
        pts = p.points if isinstance(p, CoveragePass) else list(p)
        seqs.append([(float(q[0]), float(q[1])) for q in pts])
    if not seqs:
        return Polygon()
    if origin is None:
        origin = seqs[0][0]
    bands = []
    for pts in seqs:
        xy = [geo.to_local_xy(la, lo, origin[0], origin[1]) for la, lo in pts]
        if len(xy) < 2 or LineString(xy).length <= _MIN_SEGMENT_M:
            continue
        bands.append(LineString(xy).buffer(swath_width_m / 2.0, cap_style=2, join_style=2))
    if not bands:
        return Polygon()
    from shapely.ops import unary_union

    return unary_union(bands)


def coverage_fraction(plan: CoveragePlan) -> float:
    """Fraction of the (headland-adjusted) field the swaths actually cover."""
    origin = geo.polygon_centroid(plan.boundary)
    poly = _boundary_to_polygon(plan.boundary, origin)
    target = poly
    if plan.headland_m > 0.0:
        shrunk = poly.buffer(-plan.headland_m, join_style=2)
        if not shrunk.is_empty:
            target = shrunk
    if target.area <= 0.0:
        return 0.0
    band = swath_polygon(plan.passes, plan.swath_width_m, origin)
    if band.is_empty:
        return 0.0
    return band.intersection(target).area / target.area


if __name__ == "__main__":  # pragma: no cover - manual smoke test
    from .geo import destination_point as dp

    BASE = (30.7046, 76.2172)
    sw_corner = dp(BASE[0], BASE[1], 45.0, 600.0)
    e = dp(sw_corner[0], sw_corner[1], 90.0, 400.0)
    ne = dp(e[0], e[1], 0.0, 80.0)
    nw = dp(sw_corner[0], sw_corner[1], 0.0, 80.0)
    rect = [sw_corner, e, ne, nw]

    plan = plan_coverage_detailed(rect, swath_width_m=5.0, overlap_pct=10.0)
    print(f"400x80 m field, 5 m swath, 10% overlap")
    print(f"  area            {plan.field_area_acres:.3f} acres")
    print(f"  chosen bearing  {plan.angle_deg:.0f} deg")
    print(f"  passes          {plan.n_passes}")
    print(f"  working / turns {plan.working_length_m:.0f} / {plan.turn_length_m:.0f} m")
    print(f"  coverage        {coverage_fraction(plan) * 100:.2f} %")
    print(f"  spray time      {estimate_spray_time_s(plan.waypoints, 5.0) / 60:.1f} min")

    sorties = split_path_by_capacity(plan.waypoints, 2.0, 5.0)
    print(f"  sorties @2 ac   {len(sorties)}")
    for s in sorties:
        print(f"    #{s.index} resume@leg {s.start_index}+{s.start_fraction:.3f} "
              f"{s.area_acres:.3f} ac {s.length_m:.0f} m")
