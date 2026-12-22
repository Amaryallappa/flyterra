"""Tests for the shared geometry + mission-file library (``common/``).

Run from the project root::

    source .venv/bin/activate && pytest tests/test_common.py -v

Test data uses a real location: the base station sits at 30.7046 N, 76.2172 E
(Punjab, India, near Kharar) and the fields are a few hundred metres away.
Field polygons are built in the local tangent plane and converted to lat/lon, so
the metric dimensions quoted in each test are exact rather than approximate.

``TestRealBucketFiles`` additionally round-trips the three genuine mission files
pulled from the customer's Supabase ``missions`` bucket (``db/samples/``).
"""

from __future__ import annotations

import glob
import math
import pathlib
import sys

import pytest
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from common import geo                                            # noqa: E402
from common.coverage import (                                     # noqa: E402
    concat_sorties,
    coverage_fraction,
    estimate_spray_time_s,
    path_length_m,
    plan_coverage,
    plan_coverage_detailed,
    split_path_by_capacity,
)
from common.transit import (                                      # noqa: E402
    estimate_transit_time_s,
    plan_transit,
    reverse_transit,
    transit_length_m,
)
from common.waypoints import (                                    # noqa: E402
    DO_CHANGE_SPEED,
    DO_SET_SERVO,
    DO_SPRAYER,
    FRAME_GLOBAL_RELATIVE_ALT,
    NAV_LAND,
    NAV_RETURN_TO_LAUNCH,
    NAV_TAKEOFF,
    NAV_WAYPOINT,
    MissionFile,
    MissionValidationError,
    Waypoint,
    build_return_mission,
    build_spray_mission,
    build_transit_mission,
    mission_filename,
)

BASE = (30.7046, 76.2172)            # base station landing pad
PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[1]
SAMPLE_DIR = PROJECT_ROOT / "db" / "samples"


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def field_at(origin, xy):
    """Turn exact local-XY metres (x=east, y=north) into a lat/lon ring."""
    return [geo.from_local_xy(x, y, origin[0], origin[1]) for x, y in xy]


def rect_xy(width_m, height_m, rotate_deg=0.0):
    """Corners of a width x height rectangle centred on (0, 0), rotated CCW."""
    hw, hh = width_m / 2.0, height_m / 2.0
    pts = [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)]
    a = math.radians(rotate_deg)
    c, s = math.cos(a), math.sin(a)
    return [(x * c - y * s, x * s + y * c) for x, y in pts]


def local_polygon(boundary):
    """Project a lat/lon ring to shapely, about its own centroid."""
    origin = geo.polygon_centroid(boundary)
    return origin, project(boundary, origin)


def project(boundary, origin):
    """Project a lat/lon ring to shapely about an explicit origin.

    Use this with the origin a field was *built* from, so that reference shapes
    written in the same construction coordinates line up with the passes.
    """
    return Polygon(
        [geo.to_local_xy(la, lo, origin[0], origin[1]) for la, lo in geo._ring(boundary)]
    )


def pass_line(p, origin):
    return LineString(
        [geo.to_local_xy(la, lo, origin[0], origin[1]) for la, lo in p.points]
    )


def field_origin(bearing, dist_m):
    """A point ``dist_m`` from the base on ``bearing`` -- a nearby field."""
    return geo.destination_point(BASE[0], BASE[1], bearing, dist_m)


def q8(p):
    """A coordinate as the writer stores it (8 decimal places)."""
    return (round(p[0], 8), round(p[1], 8))


# ===========================================================================
# geo
# ===========================================================================
class TestGeo:
    def test_haversine_zero_and_symmetry(self):
        assert geo.haversine_m(*BASE, *BASE) == pytest.approx(0.0, abs=1e-9)
        a, b = BASE, field_at(BASE, [(300.0, 400.0)])[0]
        assert geo.haversine_m(*a, *b) == pytest.approx(geo.haversine_m(*b, *a), abs=1e-9)

    def test_destination_and_haversine_are_inverses(self):
        for brg in (0.0, 45.0, 90.0, 137.5, 180.0, 270.0, 359.0):
            for dist in (1.0, 50.0, 500.0, 5000.0):
                p = geo.destination_point(BASE[0], BASE[1], brg, dist)
                # 1 cm over 5 km: the residual of a single-radius approximation
                assert geo.haversine_m(*BASE, *p) == pytest.approx(dist, abs=0.01)
                assert geo.bearing_deg(*BASE, *p) == pytest.approx(brg, abs=1e-6)

    def test_haversine_matches_vincenty(self):
        """Cross-check the fast distance against the true ellipsoidal geodesic."""
        for brg in (0.0, 30.0, 45.0, 90.0, 120.0, 180.0, 225.0, 270.0):
            for dist in (10.0, 500.0, 5000.0):
                p = geo.destination_point(BASE[0], BASE[1], brg, dist)
                h = geo.haversine_m(*BASE, *p)
                v = geo.vincenty_m(*BASE, *p)
                assert h == pytest.approx(v, rel=2e-5), f"brg={brg} dist={dist}"
                assert v == pytest.approx(dist, abs=0.1)

    def test_haversine_agrees_with_the_tangent_plane_in_every_direction(self):
        """A fixed-radius haversine would be ~0.2 % out east-west; this must not be.

        East-west agrees to ~4e-10; north-south to ~7e-7, the residual being that
        the meridional radius itself varies along a 1 km meridian leg.
        """
        for x, y in [(1000.0, 0.0), (-1000.0, 0.0), (0.0, 1000.0), (0.0, -1000.0)]:
            p = geo.from_local_xy(x, y, BASE[0], BASE[1])
            assert geo.haversine_m(*BASE, *p) == pytest.approx(math.hypot(x, y), rel=1e-6)
        for x, y in [(1000.0, 0.0), (-1000.0, 0.0)]:
            p = geo.from_local_xy(x, y, BASE[0], BASE[1])
            assert geo.haversine_m(*BASE, *p) == pytest.approx(1000.0, rel=1e-8)

    def test_plain_sphere_radius_can_be_forced(self):
        """And that a fixed radius really is the worse answer, as documented."""
        p = geo.from_local_xy(1000.0, 0.0, BASE[0], BASE[1])
        sphere = geo.haversine_m(*BASE, *p, radius_m=geo.EARTH_RADIUS_MEAN_M)
        assert sphere == pytest.approx(998.0, abs=0.5)        # ~0.2 % short
        assert abs(sphere - 1000.0) > 1.0
        assert geo.haversine_m(*BASE, *p) == pytest.approx(1000.0, rel=1e-8)

    def test_local_xy_round_trip(self):
        for x, y in [(0.0, 0.0), (250.0, -400.0), (-1500.0, 2200.0), (12.5, 0.25)]:
            lat, lon = geo.from_local_xy(x, y, BASE[0], BASE[1])
            bx, by = geo.to_local_xy(lat, lon, BASE[0], BASE[1])
            assert bx == pytest.approx(x, abs=1e-6)
            assert by == pytest.approx(y, abs=1e-6)

    def test_local_xy_matches_haversine_over_a_few_km(self):
        """The tangent plane and the great circle must not disagree materially."""
        for x, y in [(1000.0, 0.0), (0.0, 1000.0), (2000.0, 2000.0), (-3000.0, 1000.0)]:
            p = geo.from_local_xy(x, y, BASE[0], BASE[1])
            assert geo.haversine_m(*BASE, *p) == pytest.approx(math.hypot(x, y), rel=1e-4)

    def test_area_of_known_polygon_within_1_percent(self):
        """300 m x 200 m rectangle = 60000 m2; 60000 / 4046.8564224 = 14.826332 acres."""
        rect = field_at(field_origin(90.0, 400.0), rect_xy(300.0, 200.0))
        assert geo.polygon_area_m2(rect) == pytest.approx(60000.0, rel=0.01)
        assert geo.polygon_area_acres(rect) == pytest.approx(14.826332, rel=0.01)
        # in practice it is far better than the 1 % the brief asks for
        assert geo.polygon_area_m2(rect) == pytest.approx(60000.0, rel=1e-6)

    def test_area_of_right_triangle(self):
        """A second hand-computed case: legs 400 m and 150 m -> 30000 m2."""
        tri = field_at(field_origin(10.0, 500.0), [(0, 0), (400, 0), (0, 150)])
        assert geo.polygon_area_m2(tri) == pytest.approx(30000.0, rel=0.01)
        assert geo.polygon_area_acres(tri) == pytest.approx(7.413166, rel=0.01)

    def test_perimeter_of_known_rectangle(self):
        rect = field_at(field_origin(90.0, 400.0), rect_xy(300.0, 200.0))
        assert geo.polygon_perimeter_m(rect) == pytest.approx(1000.0, rel=1e-4)

    def test_area_independent_of_winding_and_closure(self):
        rect = field_at(field_origin(0.0, 300.0), rect_xy(120.0, 80.0))
        a = geo.polygon_area_m2(rect)
        assert geo.polygon_area_m2(list(reversed(rect))) == pytest.approx(a, rel=1e-12)
        assert geo.polygon_area_m2(rect + [rect[0]]) == pytest.approx(a, rel=1e-12)

    def test_area_rejects_degenerate_ring(self):
        with pytest.raises(ValueError):
            geo.polygon_area_m2([BASE, BASE])

    def test_point_in_polygon(self):
        origin = field_origin(45.0, 500.0)
        sq = field_at(origin, rect_xy(200.0, 200.0))
        assert geo.point_in_polygon(*origin, sq) is True
        assert geo.point_in_polygon(*geo.from_local_xy(99.0, 99.0, *origin), sq) is True
        assert geo.point_in_polygon(*geo.from_local_xy(101.0, 0.0, *origin), sq) is False
        assert geo.point_in_polygon(*geo.from_local_xy(0.0, 5000.0, *origin), sq) is False
        assert geo.point_in_polygon(*BASE, sq) is False

    def test_point_in_polygon_concave_notch(self):
        """The notch of an L must read as outside."""
        origin = field_origin(45.0, 500.0)
        L = field_at(origin, [(0, 0), (200, 0), (200, 100), (100, 100), (100, 200), (0, 200)])
        assert geo.point_in_polygon(*geo.from_local_xy(50.0, 150.0, *origin), L) is True
        assert geo.point_in_polygon(*geo.from_local_xy(150.0, 150.0, *origin), L) is False

    def test_point_on_edge(self):
        origin = field_origin(45.0, 500.0)
        sq = field_at(origin, rect_xy(100.0, 100.0))
        edge = geo.from_local_xy(50.0, 0.0, *origin)
        assert geo.point_in_polygon(*edge, sq, on_edge_is_inside=True) is True
        assert geo.point_in_polygon(*edge, sq, on_edge_is_inside=False) is False

    def test_centroid_of_rectangle(self):
        origin = field_origin(120.0, 700.0)
        rect = field_at(origin, rect_xy(300.0, 150.0))
        assert geo.haversine_m(*geo.polygon_centroid(rect), *origin) < 0.01

    def test_interpolate(self):
        a = BASE
        b = geo.destination_point(BASE[0], BASE[1], 90.0, 1000.0)
        mid = geo.interpolate(a, b, 0.5)
        assert geo.haversine_m(*a, *mid) == pytest.approx(500.0, rel=1e-4)
        assert geo.interpolate(a, b, 0.0) == pytest.approx(a, abs=1e-12)
        assert geo.interpolate(a, b, 2.0) == pytest.approx(b, abs=1e-9)

    def test_latlon_range_checks(self):
        with pytest.raises(ValueError):
            geo.destination_point(95.0, 0.0, 0.0, 10.0)
        with pytest.raises(ValueError):
            geo.destination_point(0.0, 200.0, 0.0, 10.0)

    def test_acre_conversion(self):
        assert geo.m2_to_acres(geo.M2_PER_ACRE) == pytest.approx(1.0)
        assert geo.acres_to_m2(1.0) == pytest.approx(4046.8564224)

    def test_polyline_length_with_altitude(self):
        a = (BASE[0], BASE[1], 0.0)
        b = (BASE[0], BASE[1], 30.0)
        c = geo.destination_point(BASE[0], BASE[1], 90.0, 40.0)
        path = [a, b, (c[0], c[1], 30.0)]
        assert geo.polyline_length_m(path) == pytest.approx(40.0, rel=1e-4)
        assert geo.polyline_length_m(path, include_alt=True) == pytest.approx(70.0, rel=1e-4)


# ===========================================================================
# coverage -- square field
# ===========================================================================
class TestCoverageSquare:
    SWATH = 5.0
    SIZE = 200.0

    def square(self):
        return field_at(field_origin(60.0, 450.0), rect_xy(self.SIZE, self.SIZE))

    @pytest.fixture
    def plan(self):
        return plan_coverage_detailed(
            self.square(), swath_width_m=self.SWATH, overlap_pct=0.0, angle_deg=90.0
        )

    def test_passes_are_parallel(self, plan):
        """Every pass must run on the requested bearing (east-west here)."""
        assert plan.n_passes >= 10
        for p in plan.passes:
            brg = geo.bearing_deg(*p.start, *p.end) % 180.0
            assert brg == pytest.approx(90.0, abs=0.05), f"pass {p.index} bearing {brg}"

    def test_pass_spacing_matches_the_swath(self, plan):
        """Rows run east-west, so the perpendicular offset is the northing."""
        origin = geo.polygon_centroid(plan.boundary)
        ys = []
        for p in plan.passes:
            pts = [geo.to_local_xy(la, lo, origin[0], origin[1]) for la, lo in p.points]
            ys.append(sum(q[1] for q in pts) / len(pts))
        ys.sort()
        gaps = [b - a for a, b in zip(ys, ys[1:])]
        assert gaps, "need at least two passes to measure spacing"
        for g in gaps:
            # never wider than the swath -- that would leave a strip unsprayed
            assert g <= plan.spacing_m + 1e-3
            assert g == pytest.approx(plan.spacing_m, abs=0.01)
        assert max(gaps) - min(gaps) < 1e-3, "spacing is not uniform"
        # with 0 % overlap the spacing is the swath itself
        assert plan.spacing_m == pytest.approx(self.SWATH)

    def test_swath_union_covers_the_field(self, plan):
        """Union of the sprayed bands must cover >= 99 % of the polygon."""
        origin, poly = local_polygon(plan.boundary)
        union = unary_union(
            [
                pass_line(p, origin).buffer(self.SWATH / 2.0, cap_style=2, join_style=2)
                for p in plan.passes
            ]
        )
        covered = union.intersection(poly).area / poly.area
        assert covered >= 0.99, f"only {covered * 100:.2f} % covered"

    def test_coverage_fraction_helper_agrees(self, plan):
        assert coverage_fraction(plan) >= 0.99

    def test_passes_stay_inside_the_boundary(self, plan):
        origin, poly = local_polygon(plan.boundary)
        grown = poly.buffer(1e-6)
        for p in plan.passes:
            assert pass_line(p, origin).within(grown)

    def test_overlap_tightens_the_spacing(self):
        sq = self.square()
        wide = plan_coverage_detailed(sq, 5.0, overlap_pct=0.0, angle_deg=90.0)
        tight = plan_coverage_detailed(sq, 5.0, overlap_pct=20.0, angle_deg=90.0)
        assert tight.spacing_m == pytest.approx(4.0)
        assert tight.n_passes > wide.n_passes
        assert coverage_fraction(tight) >= 0.99

    def test_waypoints_are_two_per_pass_and_serpentine(self, plan):
        assert len(plan.waypoints) == 2 * plan.n_passes
        assert plan.pass_of_waypoint[:4] == [0, 0, 1, 1]
        origin = geo.polygon_centroid(plan.boundary)
        xs = [
            [geo.to_local_xy(la, lo, origin[0], origin[1])[0] for la, lo in p.points]
            for p in plan.passes
        ]
        dirs = [1 if x[-1] > x[0] else -1 for x in xs]
        for a, b in zip(dirs, dirs[1:]):
            assert a != b, f"passes do not alternate direction: {dirs}"

    def test_plan_coverage_returns_the_same_waypoints(self, plan):
        assert plan_coverage(self.square(), self.SWATH, 0.0, 90.0) == plan.waypoints

    def test_headland_keeps_turns_out_of_the_crop(self):
        sq = self.square()
        bare = plan_coverage_detailed(sq, self.SWATH, 0.0, 90.0)
        hl = plan_coverage_detailed(sq, self.SWATH, 0.0, 90.0, headland_m=10.0)
        assert hl.n_passes < bare.n_passes
        origin, poly = local_polygon(sq)
        inner = poly.buffer(-10.0 + 1e-6)
        for p in hl.passes:
            assert pass_line(p, origin).within(inner)
        assert coverage_fraction(hl) >= 0.99

    def test_headland_bigger_than_the_field_yields_no_passes(self):
        sq = field_at(field_origin(60.0, 450.0), rect_xy(40.0, 40.0))
        plan = plan_coverage_detailed(sq, 2.0, 0.0, 0.0, headland_m=30.0)
        assert plan.passes == []
        assert plan.waypoints == []

    def test_measurements(self, plan):
        expected = plan.field_area_m2 / plan.spacing_m
        assert plan.working_length_m == pytest.approx(expected, rel=0.02)
        assert plan.total_length_m > plan.working_length_m
        assert plan.turn_length_m > 0.0
        assert path_length_m(plan.waypoints) == pytest.approx(plan.total_length_m)
        assert plan.field_area_acres == pytest.approx(
            self.SIZE * self.SIZE / geo.M2_PER_ACRE, rel=1e-4
        )
        t = estimate_spray_time_s(plan.waypoints, 5.0)
        assert t == pytest.approx(plan.total_length_m / 5.0, rel=1e-9)
        assert estimate_spray_time_s(plan.waypoints, 5.0, turn_s=2.0) > t

    def test_bad_arguments(self):
        sq = field_at(field_origin(60.0, 450.0), rect_xy(100.0, 100.0))
        with pytest.raises(ValueError):
            plan_coverage(sq, 0.0)
        with pytest.raises(ValueError):
            plan_coverage(sq, 5.0, overlap_pct=100.0)
        with pytest.raises(ValueError):
            plan_coverage(sq, 5.0, headland_m=-1.0)
        with pytest.raises(ValueError):
            estimate_spray_time_s(plan_coverage(sq, 5.0), 0.0)


# ===========================================================================
# coverage -- concave fields
# ===========================================================================
class TestCoverageConcave:
    SWATH = 5.0

    # construction origin: reference shapes below are in these same metres
    ORIGIN = staticmethod(lambda: field_origin(30.0, 600.0))

    L_XY = [(0, 0), (200, 0), (200, 100), (100, 100), (100, 200), (0, 200)]
    U_XY = [(0, 0), (240, 0), (240, 200), (180, 200), (180, 60),
            (60, 60), (60, 200), (0, 200)]

    def l_shape(self):
        """200 x 200 m square with the north-east 100 x 100 m quadrant removed."""
        return field_at(self.ORIGIN(), self.L_XY)

    def u_shape(self):
        """240 x 200 m U: a 60 m solid base with two 60 m wide prongs."""
        return field_at(self.ORIGIN(), self.U_XY)

    def test_l_shape_area(self):
        assert geo.polygon_area_m2(self.l_shape()) == pytest.approx(30000.0, rel=1e-4)

    def test_u_shape_area(self):
        # 240*60 base + two 60*140 prongs = 14400 + 16800 = 31200
        assert geo.polygon_area_m2(self.u_shape()) == pytest.approx(31200.0, rel=1e-4)

    @pytest.mark.parametrize("angle", [0.0, 90.0, None])
    def test_l_shape_no_pass_leaves_the_boundary(self, angle):
        L = self.l_shape()
        origin = self.ORIGIN()
        plan = plan_coverage_detailed(L, self.SWATH, 0.0, angle)
        poly = project(L, origin)
        grown = poly.buffer(1e-6)
        for p in plan.passes:
            line = pass_line(p, origin)
            assert line.within(grown), (
                f"pass {p.index} strays {line.difference(grown).length:.4f} m outside"
            )
        # and nothing may enter the removed quadrant (same construction metres)
        notch = Polygon([(100, 100), (200, 100), (200, 200), (100, 200)]).buffer(-1e-6)
        assert not notch.intersects(poly.buffer(-1e-6)), "test shapes are misaligned"
        for p in plan.passes:
            assert not pass_line(p, origin).intersects(notch)

    @pytest.mark.parametrize("angle", [0.0, 90.0])
    def test_l_shape_is_covered(self, angle):
        L = self.l_shape()
        origin = self.ORIGIN()
        plan = plan_coverage_detailed(L, self.SWATH, 0.0, angle)
        poly = project(L, origin)
        union = unary_union(
            [
                pass_line(p, origin).buffer(self.SWATH / 2.0, cap_style=2, join_style=2)
                for p in plan.passes
            ]
        )
        covered = union.intersection(poly).area / poly.area
        assert covered >= 0.99, f"only {covered * 100:.2f} % covered at {angle} deg"

    def test_u_shape_splits_a_row_into_several_passes(self):
        """A line across a U hits two prongs: each must become its own pass."""
        U = self.u_shape()
        origin = self.ORIGIN()
        plan = plan_coverage_detailed(U, self.SWATH, 0.0, angle_deg=90.0)

        rows = [p.row for p in plan.passes]
        split = {r for r in rows if rows.count(r) > 1}
        assert split, "no row was split -- disjoint segments are not handled"
        assert plan.n_passes > len(set(rows))

        poly = project(U, origin)
        grown = poly.buffer(1e-6)
        for p in plan.passes:
            assert pass_line(p, origin).within(grown)

        # the courtyard between the prongs must be untouched
        yard = Polygon([(60, 60), (180, 60), (180, 200), (60, 200)]).buffer(-0.01)
        assert not yard.intersects(poly.buffer(-1e-6)), "test shapes are misaligned"
        for p in plan.passes:
            assert not pass_line(p, origin).intersects(yard)

        covered = unary_union(
            [pass_line(p, origin).buffer(self.SWATH / 2.0, cap_style=2, join_style=2)
             for p in plan.passes]
        ).intersection(poly).area / poly.area
        assert covered >= 0.98, f"only {covered * 100:.2f} % covered"

    def test_split_rows_are_contiguous_in_the_waypoint_list(self):
        """Each disjoint segment is its own pass, so the sprayer can go off between."""
        plan = plan_coverage_detailed(self.u_shape(), self.SWATH, 0.0, angle_deg=90.0)
        assert len(plan.waypoints) == 2 * plan.n_passes
        assert plan.pass_of_waypoint == [i for i in range(plan.n_passes) for _ in (0, 1)]

    def test_degenerate_boundary_is_rejected(self):
        with pytest.raises(ValueError):
            plan_coverage([BASE, BASE, BASE], 5.0)


# ===========================================================================
# coverage -- angle optimisation
# ===========================================================================
class TestAngleOptimisation:
    SWATH = 5.0

    def test_rows_follow_the_long_axis_of_a_400x80_rectangle(self):
        """A 400 m x 80 m field must be flown in long rows, not 80 short ones."""
        rect = field_at(field_origin(75.0, 800.0), rect_xy(400.0, 80.0))
        plan = plan_coverage_detailed(rect, self.SWATH, overlap_pct=0.0, angle_deg=None)

        # rows along the long axis = compass bearing 90 (east-west)
        err = min(abs(plan.angle_deg - 90.0), abs(plan.angle_deg - 270.0))
        assert err <= 5.0, f"picked {plan.angle_deg} deg, expected ~90"

        # ~80/5 = 16 passes, not ~400/5 = 80
        assert plan.n_passes <= 20
        for p in plan.passes:
            assert p.length_m > 300.0

        # and it must genuinely beat the across-the-field alternative
        across = plan_coverage_detailed(rect, self.SWATH, 0.0, angle_deg=0.0)
        assert plan.total_length_m < across.total_length_m
        assert plan.n_passes < across.n_passes
        assert across.n_passes >= 70

    @pytest.mark.parametrize("rot", [0.0, 30.0, 55.0, 120.0])
    def test_rows_follow_a_rotated_long_axis(self, rot):
        """Rotating the field must rotate the chosen row bearing with it."""
        rect = field_at(field_origin(75.0, 800.0), rect_xy(400.0, 80.0, rotate_deg=rot))
        plan = plan_coverage_detailed(rect, self.SWATH, 0.0, angle_deg=None)
        want = (90.0 - rot) % 180.0          # +rot CCW from east == bearing 90 - rot
        diff = abs(plan.angle_deg - want) % 180.0
        err = min(diff, 180.0 - diff)
        assert err <= 5.0, f"rot={rot}: picked {plan.angle_deg} deg, expected ~{want}"
        assert plan.n_passes <= 20

    def test_optimised_angle_is_never_worse_than_a_fixed_one(self):
        rect = field_at(field_origin(75.0, 800.0), rect_xy(400.0, 80.0, rotate_deg=35.0))
        best = plan_coverage_detailed(rect, self.SWATH, 0.0, None)
        for a in range(0, 180, 5):
            assert best.total_length_m <= plan_coverage_detailed(
                rect, self.SWATH, 0.0, float(a)
            ).total_length_m + 1e-6

    def test_explicit_angle_is_honoured(self):
        rect = field_at(field_origin(75.0, 800.0), rect_xy(400.0, 80.0))
        plan = plan_coverage_detailed(rect, self.SWATH, 0.0, angle_deg=0.0)
        assert plan.angle_deg == 0.0
        for p in plan.passes:
            brg = geo.bearing_deg(*p.start, *p.end) % 180.0
            assert min(brg, 180.0 - brg) == pytest.approx(0.0, abs=0.05)

    def test_angle_is_reduced_modulo_180(self):
        rect = field_at(field_origin(75.0, 800.0), rect_xy(200.0, 100.0))
        assert plan_coverage_detailed(rect, 5.0, 0.0, 270.0).angle_deg == 90.0


# ===========================================================================
# tank capacity splitting -- refill and resume
# ===========================================================================
class TestCapacitySplit:
    SWATH = 5.0

    @pytest.fixture
    def plan(self):
        rect = field_at(field_origin(20.0, 700.0), rect_xy(300.0, 160.0))
        return plan_coverage_detailed(rect, self.SWATH, overlap_pct=10.0, angle_deg=90.0)

    def test_resume_indices_are_contiguous(self, plan):
        sorties = split_path_by_capacity(plan.waypoints, 1.5, self.SWATH)
        assert len(sorties) > 2
        assert sorties[0].start_index == 0
        assert sorties[0].start_fraction == 0.0
        assert sorties[-1].end_index == len(plan.waypoints) - 2
        assert sorties[-1].end_fraction == pytest.approx(1.0)
        for a, b in zip(sorties, sorties[1:]):
            assert b.start_index == a.end_index, "resume index is not contiguous"
            assert b.start_fraction == pytest.approx(a.end_fraction)
            assert b.resume_point == pytest.approx(a.path[-1], abs=1e-12)
        assert [s.index for s in sorties] == list(range(len(sorties)))

    def test_splits_are_lossless_without_mid_leg_cuts(self, plan):
        """With leg-aligned cuts, rejoining reproduces the path exactly."""
        sorties = split_path_by_capacity(
            plan.waypoints, 1.5, self.SWATH, allow_mid_leg_split=False
        )
        assert concat_sorties(sorties) == plan.waypoints
        for s in sorties:
            assert s.start_fraction == 0.0
            assert s.end_fraction in (0.0, 1.0)

    def test_splits_are_lossless_with_mid_leg_cuts(self, plan):
        """Mid-leg cuts add points on the original legs and nothing else."""
        full = plan.waypoints
        sorties = split_path_by_capacity(full, 1.5, self.SWATH)
        joined = concat_sorties(sorties)

        # every original waypoint still appears, in order
        it = iter(joined)
        for wp in full:
            assert any(q == wp for q in it), f"original waypoint {wp} was dropped"

        # no detours: the rejoined path is exactly as long as the original
        assert path_length_m(joined) == pytest.approx(path_length_m(full), rel=1e-9)
        assert joined[0] == full[0] and joined[-1] == full[-1]

        # and the extra points lie on the original polyline
        origin, _ = local_polygon(plan.boundary)
        track = LineString(
            [geo.to_local_xy(la, lo, origin[0], origin[1]) for la, lo in full]
        )
        extra = 0
        for q in joined:
            if q in full:
                continue
            extra += 1
            x, y = geo.to_local_xy(q[0], q[1], origin[0], origin[1])
            assert track.distance(Point(x, y)) < 0.01
        assert extra == len(sorties) - 1          # one cut point per seam

    def test_no_sortie_exceeds_the_tank(self, plan):
        cap = 1.5
        sorties = split_path_by_capacity(plan.waypoints, cap, self.SWATH)
        for s in sorties:
            assert s.area_acres <= cap + 1e-6, f"sortie {s.index} over tank"
        for s in sorties[:-1]:
            assert s.area_acres == pytest.approx(cap, rel=1e-6), "tank not filled"
        total = sum(s.area_acres for s in sorties)
        swept = path_length_m(plan.waypoints) * self.SWATH
        assert total == pytest.approx(geo.m2_to_acres(swept), rel=1e-6)

    def test_turn_legs_can_be_excluded_from_the_dose(self, plan):
        """Turns spray nothing, so marking them cuts the chemical accounted for."""
        n_legs = len(plan.waypoints) - 1
        spray_legs = [
            plan.pass_of_waypoint[i] == plan.pass_of_waypoint[i + 1]
            for i in range(n_legs)
        ]
        assert any(spray_legs) and not all(spray_legs)
        with_turns = split_path_by_capacity(plan.waypoints, 1.5, self.SWATH)
        without = split_path_by_capacity(
            plan.waypoints, 1.5, self.SWATH, spray_legs=spray_legs
        )
        assert sum(s.area_acres for s in without) < sum(s.area_acres for s in with_turns)
        joined = concat_sorties(without)
        assert joined[0] == plan.waypoints[0]
        assert joined[-1] == plan.waypoints[-1]

    def test_single_tank_field_is_one_sortie(self, plan):
        sorties = split_path_by_capacity(plan.waypoints, 10_000.0, self.SWATH)
        assert len(sorties) == 1
        assert sorties[0].path == plan.waypoints

    def test_tiny_tank_splits_inside_a_pass(self):
        """A tank good for 50 m of a 300 m pass must break mid-pass."""
        rect = field_at(field_origin(20.0, 700.0), rect_xy(300.0, 20.0))
        plan = plan_coverage_detailed(rect, 5.0, 0.0, 90.0)
        acres = geo.m2_to_acres(50.0 * 5.0)
        sorties = split_path_by_capacity(plan.waypoints, acres, 5.0)
        assert len(sorties) >= 6
        assert any(s.start_fraction > 0.0 for s in sorties), "no mid-pass cut was made"
        for s in sorties[:-1]:
            assert s.length_m == pytest.approx(50.0, rel=0.02)
        assert path_length_m(concat_sorties(sorties)) == pytest.approx(
            path_length_m(plan.waypoints), rel=1e-9
        )

    def test_30l_tank_at_10l_per_acre(self, plan):
        """The real case from SPEC section 2: a 30 L tank at 10 L/acre = 3 acres."""
        sorties = split_path_by_capacity(plan.waypoints, 30.0 / 10.0, self.SWATH)
        assert sum(s.area_acres for s in sorties) == pytest.approx(
            geo.m2_to_acres(path_length_m(plan.waypoints) * self.SWATH), rel=1e-6
        )
        assert all(s.area_acres <= 3.0 + 1e-6 for s in sorties)
        assert concat_sorties(sorties)[-1] == plan.waypoints[-1]

    def test_bad_arguments(self, plan):
        with pytest.raises(ValueError):
            split_path_by_capacity(plan.waypoints, 0.0, 5.0)
        with pytest.raises(ValueError):
            split_path_by_capacity(plan.waypoints, 1.0, 0.0)
        with pytest.raises(ValueError):
            split_path_by_capacity(plan.waypoints, 1.0, 5.0, spray_legs=[True])

    def test_degenerate_paths(self):
        assert split_path_by_capacity([], 1.0, 5.0) == []
        one = split_path_by_capacity([BASE], 1.0, 5.0)
        assert len(one) == 1 and one[0].path == [BASE]


# ===========================================================================
# transit
# ===========================================================================
class TestTransit:
    def test_profile(self):
        field = field_origin(45.0, 600.0)
        p = plan_transit(BASE[0], BASE[1], field[0], field[1], cruise_alt_m=30.0, climb_alt_m=10.0)
        assert len(p) == 4
        assert p[0] == (BASE[0], BASE[1], 10.0)
        assert p[1] == (BASE[0], BASE[1], 30.0)
        assert p[2] == (field[0], field[1], 30.0)
        assert p[3] == (field[0], field[1], 10.0)
        assert transit_length_m(p) == pytest.approx(600.0, rel=1e-4)

    def test_reverse_is_exact(self):
        field = field_origin(45.0, 600.0)
        out = plan_transit(BASE[0], BASE[1], field[0], field[1], 30.0, 10.0)
        back = reverse_transit(out)
        assert back == list(reversed(out))
        assert reverse_transit(back) == out
        assert back[0] == out[-1] and back[-1] == out[0]
        assert transit_length_m(back) == pytest.approx(transit_length_m(out))

    def test_reverse_handles_plain_latlon(self):
        pts = [BASE, field_origin(10.0, 100.0), field_origin(20.0, 200.0)]
        assert reverse_transit(pts) == list(reversed([tuple(p) for p in pts]))
        assert reverse_transit([]) == []

    def test_reverse_rejects_ragged_input(self):
        with pytest.raises(ValueError):
            reverse_transit([(1.0, 2.0, 3.0), (1.0, 2.0)])
        with pytest.raises(ValueError):
            reverse_transit([(1.0,), (2.0,)])

    def test_max_leg_breaks_up_a_long_cruise(self):
        field = field_origin(45.0, 2000.0)
        p = plan_transit(BASE[0], BASE[1], field[0], field[1], 40.0, 10.0, max_leg_m=500.0)
        assert len(p) > 4
        cruise = [q for q in p if q[2] == 40.0]
        for a, b in zip(cruise, cruise[1:]):
            assert geo.haversine_m(a[0], a[1], b[0], b[1]) <= 500.0 + 1e-6
        assert transit_length_m(p) == pytest.approx(2000.0, rel=1e-4)
        assert reverse_transit(p) == list(reversed(p))

    def test_equal_altitudes_skip_the_descent_point(self):
        field = field_origin(45.0, 300.0)
        assert len(plan_transit(BASE[0], BASE[1], field[0], field[1], 15.0, 15.0)) == 3

    def test_time_estimate_counts_the_climb(self):
        field = field_origin(45.0, 600.0)
        p = plan_transit(BASE[0], BASE[1], field[0], field[1], 30.0, 10.0)
        t = estimate_transit_time_s(p, cruise_speed_mps=8.0)
        # The route starts at the 10 m climb altitude (getting there is
        # NAV_TAKEOFF, not a route leg), so: 10->30 m up at 2.5, 600 m at 8,
        # 30->10 m down at 1.5.
        assert t == pytest.approx(20 / 2.5 + 600 / 8 + 20 / 1.5, rel=1e-6)
        assert estimate_transit_time_s(p, 4.0) > t          # slower cruise, longer

    def test_bad_arguments(self):
        field = field_origin(45.0, 600.0)
        with pytest.raises(ValueError):
            plan_transit(BASE[0], BASE[1], field[0], field[1], 30.0, 0.0)
        with pytest.raises(ValueError):
            plan_transit(BASE[0], BASE[1], field[0], field[1], 5.0, 10.0)
        with pytest.raises(ValueError):
            plan_transit(95.0, 0.0, field[0], field[1], 30.0, 10.0)
        with pytest.raises(ValueError):
            plan_transit(BASE[0], BASE[1], field[0], field[1], 30.0, 10.0, max_leg_m=0.0)


# ===========================================================================
# .waypoints files
# ===========================================================================
def sample_missions():
    field = field_at(field_origin(50.0, 650.0), rect_xy(220.0, 140.0))
    plan = plan_coverage_detailed(field, 5.0, overlap_pct=10.0, headland_m=4.0)
    out = plan_transit(
        BASE[0], BASE[1], *plan.passes[0].start, cruise_alt_m=30.0, climb_alt_m=10.0
    )
    return {
        "base_to_field": build_transit_mission(BASE, out, speed_mps=8.0, home_alt_m=185.68),
        "polygon_spray": build_spray_mission(
            BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0,
            takeoff_alt_m=10.0, home_alt_m=185.68,
        ),
        "field_to_base": build_return_mission(
            BASE, reverse_transit(out), speed_mps=8.0, home_alt_m=185.68
        ),
    }


class TestWaypointFile:
    @pytest.mark.parametrize("kind", ["base_to_field", "polygon_spray", "field_to_base"])
    def test_round_trip_is_identical(self, kind):
        m = sample_missions()[kind]
        text = m.to_text()
        back = MissionFile.from_text(text)
        assert back.header == m.header
        assert len(back) == len(m)
        assert back.items == m.items                 # exact float equality
        assert back.to_text() == text                # and stable on re-write

    def test_round_trip_through_a_file(self, tmp_path):
        m = sample_missions()["polygon_spray"]
        p = tmp_path / "field_7" / "polygon_spray_1.waypoints"
        m.save(str(p))
        assert MissionFile.load(str(p)).items == m.items

    def test_text_shape(self):
        m = sample_missions()["base_to_field"]
        lines = m.to_text().rstrip("\n").split("\n")
        assert lines[0] == "QGC WPL 110"
        for line in lines[1:]:
            assert len(line.split("\t")) == 12
        assert m.to_text().endswith("\n")

    def test_column_widths_match_the_bucket_convention(self):
        """Home row: bare integer params, 7-place coords.  Rest: 8 and 8."""
        m = sample_missions()["polygon_spray"]
        rows = [ln.split("\t") for ln in m.to_text().rstrip("\n").split("\n")[1:]]
        home = rows[0]
        assert home[1] == "1" and home[2] == "0" and home[3] == "16"
        assert home[4:8] == ["0", "0", "0", "0"]
        assert len(home[8].split(".")[1]) == 7
        assert len(home[10].split(".")[1]) == 6
        for r in rows[1:]:
            assert r[1] == "0" and r[2] == "3" and r[11] == "1"
            for i in (4, 5, 6, 7):
                assert len(r[i].split(".")[1]) >= 8
            assert len(r[8].split(".")[1]) >= 8
            assert len(r[9].split(".")[1]) >= 8
            assert len(r[10].split(".")[1]) == 6

    def test_parses_a_hand_written_mission_planner_file(self):
        text = (
            "QGC WPL 110\n"
            "0\t1\t0\t16\t0\t0\t0\t0\t30.7046000\t76.2172000\t185.680000\t1\n"
            "1\t0\t3\t22\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t10.000000\t1\n"
            "2\t0\t3\t16\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t30.70800000\t76.22100000\t30.000000\t1\n"
            "3\t0\t3\t20\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.00000000\t0.000000\t1\n"
        )
        m = MissionFile.from_text(text)
        assert len(m) == 4
        assert m[0].command == NAV_WAYPOINT and m[0].current == 1 and m[0].alt == 185.68
        assert m[1].command == NAV_TAKEOFF and m[1].alt == 10.0
        assert m[2].latlon == (30.708, 76.221)
        assert m[3].command == NAV_RETURN_TO_LAUNCH
        assert m.validate(strict=False) == []
        assert m.to_text() == text                     # byte-identical
        assert MissionFile.from_text(m.to_text()).items == m.items

    def test_tolerates_crlf_blank_lines_and_comments(self):
        text = (
            "QGC WPL 110\r\n"
            "# written by hand\r\n"
            "\r\n"
            "0\t1\t0\t16\t0\t0\t0\t0\t30.7046\t76.2172\t0\t1\r\n"
        )
        m = MissionFile.from_text(text)
        assert len(m) == 1 and m[0].latlon == (30.7046, 76.2172)

    def test_tolerates_space_separated_rows(self):
        text = "QGC WPL 110\n0 1 0 16 0 0 0 0 30.7046 76.2172 0 1\n"
        assert MissionFile.from_text(text)[0].latlon == (30.7046, 76.2172)

    def test_rejects_junk(self):
        with pytest.raises(ValueError):
            MissionFile.from_text("")
        with pytest.raises(ValueError):
            MissionFile.from_text("not a mission\n0\t1\t0\t16\n")
        with pytest.raises(ValueError):
            MissionFile.from_text("QGC WPL 110\n0\t1\t0\n")

    def test_filenames_match_the_bucket_layout(self):
        assert mission_filename(7, "polygon_spray", 1700000000) == (
            "field_7/polygon_spray_1700000000.waypoints"
        )
        assert mission_filename("abc", "base_to_field", 1).startswith("field_abc/")
        with pytest.raises(ValueError):
            mission_filename(1, "not_a_kind")


# ===========================================================================
# the customer's real files from the Supabase missions bucket
# ===========================================================================
class TestRealBucketFiles:
    """The strongest compatibility guarantee: parse and rewrite the real files.

    These three came out of the live ``missions`` bucket, CRLF line endings and
    all.  If we can reproduce them we can open in Mission Planner.
    """

    @staticmethod
    def paths():
        return sorted(glob.glob(str(SAMPLE_DIR / "*.waypoints")))

    @pytest.fixture(params=["base_to_field", "field_to_base", "polygon_spray"])
    def sample(self, request):
        hits = sorted(glob.glob(str(SAMPLE_DIR / f"{request.param}_*.waypoints")))
        if not hits:
            pytest.skip(f"no {request.param} sample in {SAMPLE_DIR}")
        return pathlib.Path(hits[0])

    def test_all_three_samples_are_present(self):
        if not SAMPLE_DIR.exists():
            pytest.skip(f"{SAMPLE_DIR} not present")
        assert len(self.paths()) == 3

    def test_parses(self, sample):
        m = MissionFile.from_text(sample.read_text(encoding="utf-8"))
        assert len(m) >= 4
        assert m.header == "QGC WPL 110"
        assert m[0].current == 1 and m[0].frame == 0 and m[0].command == NAV_WAYPOINT
        for wp in m.items[1:]:
            assert wp.current == 0 and wp.frame == 3 and wp.autocontinue == 1
        assert m.validate(strict=False) == [], m.validate(strict=False)

    def test_rewrites_byte_identically(self, sample):
        """to_text must reproduce the file, line endings aside."""
        raw = sample.read_text(encoding="utf-8")
        expected = raw.replace("\r\n", "\n").replace("\r", "\n")
        if not expected.endswith("\n"):
            expected += "\n"
        m = MissionFile.from_text(raw)
        assert m.to_text() == expected

    def test_reparses_to_the_same_waypoints(self, sample):
        m = MissionFile.from_text(sample.read_text(encoding="utf-8"))
        assert MissionFile.from_text(m.to_text()).items == m.items

    def test_our_output_has_the_same_row_shape(self, sample):
        """Our generated rows must look like the customer's rows, column for column."""
        theirs = MissionFile.from_text(sample.read_text(encoding="utf-8"))
        ours = sample_missions()["polygon_spray"]
        t_rows = [ln.split("\t") for ln in theirs.to_text().rstrip("\n").split("\n")[1:]]
        o_rows = [ln.split("\t") for ln in ours.to_text().rstrip("\n").split("\n")[1:]]
        # home row shape
        assert [len(c.split(".")[-1]) if "." in c else 0 for c in t_rows[0]] == \
               [len(c.split(".")[-1]) if "." in c else 0 for c in o_rows[0]]
        # a later NAV row
        t_nav = next(r for r in t_rows[1:] if r[3] == "16")
        o_nav = next(r for r in o_rows[1:] if r[3] == "16")
        assert [len(c.split(".")[-1]) if "." in c else 0 for c in t_nav] == \
               [len(c.split(".")[-1]) if "." in c else 0 for c in o_nav]

    def test_the_two_defects_we_fix_are_really_in_their_files(self):
        """Documents the bugs in the customer's planner that ours must not copy."""
        spray = sorted(glob.glob(str(SAMPLE_DIR / "polygon_spray_*.waypoints")))
        transit = sorted(glob.glob(str(SAMPLE_DIR / "base_to_field_*.waypoints")))
        if not spray or not transit:
            pytest.skip("samples not present")
        s = MissionFile.from_text(pathlib.Path(spray[0]).read_text(encoding="utf-8"))
        t = MissionFile.from_text(pathlib.Path(transit[0]).read_text(encoding="utf-8"))

        # defect 1: spray high, transit low -- backwards
        spray_alts = {wp.alt for wp in s.items[1:] if wp.command == NAV_WAYPOINT}
        transit_alts = {wp.alt for wp in t.items[1:] if wp.command == NAV_WAYPOINT}
        assert spray_alts == {100.0}
        assert transit_alts == {2.0}

        # defect 2: no sprayer commands at all
        assert [wp for wp in s if wp.command == DO_SPRAYER] == []
        assert s.spray_segments() == []

        # ours gets both right
        ours = sample_missions()["polygon_spray"]
        assert {wp.alt for wp in ours if wp.command == NAV_WAYPOINT and wp.seq > 0} == {3.0}
        assert len(ours.spray_segments()) > 0


# ===========================================================================
# mission builders
# ===========================================================================
class TestMissionBuilders:
    @pytest.fixture
    def plan(self):
        field = field_at(field_origin(50.0, 650.0), rect_xy(220.0, 140.0))
        return plan_coverage_detailed(field, 5.0, overlap_pct=10.0, angle_deg=90.0)

    @pytest.fixture
    def outbound(self, plan):
        return plan_transit(
            BASE[0], BASE[1], *plan.passes[0].start, cruise_alt_m=30.0, climb_alt_m=10.0
        )

    def test_transit_mission_structure(self, outbound):
        m = build_transit_mission(BASE, outbound, speed_mps=8.0, home_alt_m=185.68)
        assert m[0].command == NAV_WAYPOINT and m[0].frame == 0 and m[0].current == 1
        assert m[0].latlon == pytest.approx(BASE)
        assert m[0].alt == 185.68                      # home altitude is MSL
        assert m[1].command == NAV_TAKEOFF and m[1].alt == 10.0
        assert m[2].command == DO_CHANGE_SPEED and m[2].p1 == 1.0 and m[2].p2 == 8.0
        assert [wp.command for wp in m[3:]] == [NAV_WAYPOINT] * (len(m) - 3)
        assert [wp.latlon for wp in m[3:]] == [pytest.approx(q8(p)) for p in outbound]
        assert [wp.alt for wp in m[3:]] == [p[2] for p in outbound]
        assert m.validate(strict=False) == []

    def test_transit_altitudes_come_from_the_caller(self):
        """SPEC: altitudes come from drone_rules -- 30 m transit, never hardcoded."""
        field = field_origin(45.0, 600.0)
        out = plan_transit(BASE[0], BASE[1], field[0], field[1], cruise_alt_m=30.0, climb_alt_m=10.0)
        m = build_transit_mission(BASE, out)
        assert {wp.alt for wp in m if wp.command == NAV_WAYPOINT and wp.seq > 0} == {10.0, 30.0}
        out2 = plan_transit(BASE[0], BASE[1], field[0], field[1], cruise_alt_m=45.0, climb_alt_m=12.0)
        m2 = build_transit_mission(BASE, out2)
        assert {wp.alt for wp in m2 if wp.command == NAV_WAYPOINT and wp.seq > 0} == {12.0, 45.0}

    def test_altitude_free_path_must_be_given_one(self):
        """A bare (lat, lon) route has no altitude to borrow, so it must be refused."""
        flat = [BASE, field_origin(45.0, 300.0)]
        with pytest.raises(ValueError, match="takeoff_alt_m"):
            build_transit_mission(BASE, flat)
        with pytest.raises(ValueError, match="cruise_alt_m"):
            build_return_mission(BASE, flat)
        ok = build_return_mission(BASE, flat, cruise_alt_m=30.0)
        assert {wp.alt for wp in ok if wp.command == NAV_WAYPOINT and wp.seq > 0} == {30.0}

    def test_transit_mission_without_speed(self, outbound):
        m = build_transit_mission(BASE, outbound)
        assert not [wp for wp in m if wp.command == DO_CHANGE_SPEED]
        assert m[1].alt == 10.0            # takeoff alt defaults to the first climb alt

    def test_spray_mission_brackets_every_pass(self, plan):
        m = build_spray_mission(BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0)

        # DO_CHANGE_SPEED at the start, before any navigation
        speeds = [wp for wp in m if wp.command == DO_CHANGE_SPEED]
        assert len(speeds) == 1
        assert speeds[0].seq == 1 and speeds[0].p1 == 1.0 and speeds[0].p2 == 4.0
        assert speeds[0].lat == 0.0 and speeds[0].lon == 0.0 and speeds[0].alt == 0.0
        first_nav = next(wp.seq for wp in m.items[1:] if wp.command == NAV_WAYPOINT)
        assert speeds[0].seq < first_nav

        # one on/off bracket per pass
        brackets = m.spray_segments()
        assert len(brackets) == plan.n_passes
        for (on, off), p in zip(brackets, plan.passes):
            assert m[on].command == DO_SPRAYER and m[on].p1 == 1.0
            assert m[off].command == DO_SPRAYER and m[off].p1 == 0.0
            # the sprayer comes on *after* arriving at the pass start ...
            before = m[on - 1]
            assert before.command == NAV_WAYPOINT
            assert before.latlon == pytest.approx(q8(p.start), abs=1e-9)
            # ... and goes off *at* the pass end
            end = m[off - 1]
            assert end.command == NAV_WAYPOINT
            assert end.latlon == pytest.approx(q8(p.end), abs=1e-9)
            # only navigation between on and off: no turns while spraying
            assert all(m[s].command == NAV_WAYPOINT for s in range(on + 1, off))

        # the turns between passes are outside every bracket
        inside = set()
        for on, off in brackets:
            inside.update(range(on, off + 1))
        turn_navs = [
            wp for wp in m
            if wp.command == NAV_WAYPOINT and wp.seq > 0 and wp.seq not in inside
        ]
        assert len(turn_navs) == plan.n_passes      # one entry waypoint per pass
        assert m.validate(strict=False) == []

    def test_spray_mission_altitude_and_frame(self, plan):
        m = build_spray_mission(BASE, plan, spray_alt_m=2.5, spray_speed_mps=3.5)
        for wp in m:
            if wp.command == NAV_WAYPOINT and wp.seq > 0:
                assert wp.alt == 2.5
                assert wp.frame == FRAME_GLOBAL_RELATIVE_ALT

    def test_spray_mission_with_approach_and_two_speeds(self, plan, outbound):
        m = build_spray_mission(
            BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0,
            approach_path=outbound, takeoff_alt_m=10.0, transit_speed_mps=9.0,
            final="rtl",
        )
        speeds = [wp for wp in m if wp.command == DO_CHANGE_SPEED]
        assert [s.p2 for s in speeds] == [9.0, 4.0]
        assert speeds[0].seq < speeds[1].seq
        assert m[-1].command == NAV_RETURN_TO_LAUNCH
        assert len(m.spray_segments()) == plan.n_passes
        # the approach legs keep their transit altitudes, not the spray altitude
        assert 30.0 in {wp.alt for wp in m if wp.command == NAV_WAYPOINT}

    def test_spray_mission_accepts_raw_point_lists(self, plan):
        raw = [list(p.points) for p in plan.passes]
        a = build_spray_mission(BASE, raw, spray_alt_m=3.0, spray_speed_mps=4.0)
        b = build_spray_mission(BASE, plan.passes, spray_alt_m=3.0, spray_speed_mps=4.0)
        c = build_spray_mission(BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0)
        assert a.items == b.items == c.items

    def test_spray_mission_handles_multi_point_passes(self):
        """A pass with intermediate points keeps the sprayer on throughout."""
        a = field_origin(50.0, 650.0)
        leg = [a, geo.destination_point(*a, 90.0, 50.0), geo.destination_point(*a, 90.0, 100.0)]
        m = build_spray_mission(BASE, [leg], spray_alt_m=3.0, spray_speed_mps=4.0)
        (on, off), = m.spray_segments()
        assert off - on == 3                         # two more NAVs, then off
        assert all(m[s].command == NAV_WAYPOINT for s in range(on + 1, off))

    def test_spray_mission_optional_servo(self, plan):
        m = build_spray_mission(
            BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0, sprayer_servo=9
        )
        servos = [wp for wp in m if wp.command == DO_SET_SERVO]
        assert len(servos) == 2 * plan.n_passes
        assert {s.p1 for s in servos} == {9.0}
        assert {s.p2 for s in servos} == {1900.0, 1100.0}

    def test_return_mission_retraces_the_outbound_path(self, outbound):
        back = reverse_transit(outbound)
        m = build_return_mission(BASE, back, speed_mps=8.0)
        assert m[0].latlon == pytest.approx(BASE)
        assert not [wp for wp in m if wp.command == NAV_TAKEOFF]
        assert m[-1].command == NAV_RETURN_TO_LAUNCH
        navs = [wp.latlon for wp in m.items[1:] if wp.command == NAV_WAYPOINT]
        assert navs == [pytest.approx(q8(p)) for p in back]

        # the return route is the outbound route, point for point, reversed
        # (item 0 is the home record in both files, so compare from item 1)
        out_m = build_transit_mission(BASE, outbound, speed_mps=8.0)
        out_navs = [wp.latlon for wp in out_m.items[1:] if wp.command == NAV_WAYPOINT]
        assert navs == list(reversed(out_navs))
        assert geo.polyline_length_m(navs) == pytest.approx(
            geo.polyline_length_m(out_navs), rel=1e-9
        )

    def test_return_mission_can_land_instead(self, outbound):
        m = build_return_mission(BASE, reverse_transit(outbound), final="land")
        assert m[-1].command == NAV_LAND
        assert m[-1].latlon == pytest.approx(BASE)
        m2 = build_return_mission(BASE, reverse_transit(outbound), final=None)
        assert m2[-1].command == NAV_WAYPOINT

    def test_builders_reject_nonsense(self, plan, outbound):
        with pytest.raises(ValueError):
            build_transit_mission(BASE, [])
        with pytest.raises(ValueError):
            build_transit_mission(BASE, outbound, takeoff_alt_m=0.0)
        with pytest.raises(ValueError):
            build_spray_mission(BASE, plan, spray_alt_m=0.0, spray_speed_mps=4.0)
        with pytest.raises(ValueError):
            build_spray_mission(BASE, plan, spray_alt_m=3.0, spray_speed_mps=0.0)
        with pytest.raises(ValueError):
            build_spray_mission(BASE, [], spray_alt_m=3.0, spray_speed_mps=4.0)
        with pytest.raises(ValueError):
            build_spray_mission(BASE, [[BASE]], spray_alt_m=3.0, spray_speed_mps=4.0)
        with pytest.raises(ValueError):
            build_return_mission(BASE, [])
        with pytest.raises(ValueError):
            build_return_mission(BASE, reverse_transit(outbound), final="hover")
        with pytest.raises(ValueError):
            build_transit_mission((95.0, 0.0), outbound)


# ===========================================================================
# validation
# ===========================================================================
class TestValidation:
    @staticmethod
    def minimal():
        m = MissionFile()
        m.add(Waypoint(0, 1, 0, NAV_WAYPOINT, 0, 0, 0, 0, BASE[0], BASE[1], 185.68, 1))
        m.add(Waypoint.command_item(NAV_TAKEOFF, alt=10.0))
        m.add(Waypoint.nav(30.708, 76.221, 30.0))
        return m

    def test_minimal_mission_is_valid(self):
        assert self.minimal().validate(strict=False) == []

    def test_empty_mission_is_rejected(self):
        with pytest.raises(MissionValidationError):
            MissionFile().validate()
        assert MissionFile().validate(strict=False) == ["mission is empty"]

    def test_non_contiguous_sequence_is_caught(self):
        m = self.minimal()
        m.items[2].seq = 9
        assert any("contiguous" in p for p in m.validate(strict=False))
        with pytest.raises(MissionValidationError):
            m.to_text()

    def test_first_item_must_be_home_or_takeoff(self):
        m = self.minimal()
        m.items[0] = Waypoint.command_item(DO_CHANGE_SPEED, p2=5.0, seq=0, current=1)
        assert any("first item" in p for p in m.validate(strict=False))

    def test_home_must_be_current(self):
        m = self.minimal()
        m.items[0].current = 0
        assert any("current = 1" in p for p in m.validate(strict=False))

    def test_only_item_zero_may_be_current(self):
        m = self.minimal()
        m.items[2].current = 1
        assert any("only item 0" in p for p in m.validate(strict=False))

    def test_out_of_range_coordinates_are_caught(self):
        m = self.minimal()
        m.items[2].lat = 91.0
        assert any("latitude" in p for p in m.validate(strict=False))
        m.items[2].lat, m.items[2].lon = 30.7, 181.0
        assert any("longitude" in p for p in m.validate(strict=False))

    def test_insane_altitude_is_caught(self):
        m = self.minimal()
        m.items[2].alt = 99999.0
        assert any("altitude" in p for p in m.validate(strict=False))

    def test_zero_position_waypoint_is_caught(self):
        m = self.minimal()
        m.items[2].lat, m.items[2].lon = 0.0, 0.0
        assert any("(0, 0)" in p for p in m.validate(strict=False))

    def test_relative_waypoint_below_home_is_caught(self):
        m = self.minimal()
        m.items[2].alt = -5.0
        assert any("into the ground" in p for p in m.validate(strict=False))

    def test_unterminated_sprayer_is_caught(self):
        m = self.minimal()
        m.add(Waypoint.command_item(DO_SPRAYER, p1=1.0))
        assert m.spray_segments() == [(3, -1)]
        assert any("never turned off" in p for p in m.validate(strict=False))

    def test_bad_sprayer_parameter_is_caught(self):
        m = self.minimal()
        m.add(Waypoint.command_item(DO_SPRAYER, p1=0.5))
        m.add(Waypoint.command_item(DO_SPRAYER, p1=0.0))
        assert any("DO_SPRAYER p1" in p for p in m.validate(strict=False))

    def test_non_finite_values_are_caught(self):
        m = self.minimal()
        m.items[2].alt = float("nan")
        assert any("not finite" in p for p in m.validate(strict=False))
        with pytest.raises(ValueError):
            m.to_text(validate=False)

    def test_unknown_frame_is_caught(self):
        m = self.minimal()
        m.items[2].frame = 99
        assert any("MAV_FRAME" in p for p in m.validate(strict=False))

    def test_bad_header_is_caught(self):
        m = self.minimal()
        m.header = "QGC WPL 120"
        assert any("header" in p for p in m.validate(strict=False))

    def test_error_lists_every_problem(self):
        m = self.minimal()
        m.items[2].lat = 91.0
        m.items[2].seq = 7
        with pytest.raises(MissionValidationError) as exc:
            m.validate()
        assert len(exc.value.problems) >= 2


# ===========================================================================
# end-to-end: one booking, flown as SPEC section 3 describes
# ===========================================================================
def test_full_job_round_trip():
    field = field_at(field_origin(35.0, 750.0), rect_xy(360.0, 180.0))
    assert geo.polygon_area_acres(field) == pytest.approx(
        360 * 180 / geo.M2_PER_ACRE, rel=1e-4
    )

    plan = plan_coverage_detailed(field, swath_width_m=5.0, overlap_pct=10.0, headland_m=5.0)
    assert plan.angle_deg == pytest.approx(90.0, abs=5.0)    # along the long axis
    assert coverage_fraction(plan) >= 0.99

    # 30 L tank at 10 L/acre treats 3 acres per fill
    sorties = split_path_by_capacity(plan.waypoints, 3.0, 5.0)
    assert len(sorties) >= 4
    joined = concat_sorties(sorties)
    assert joined[0] == plan.waypoints[0]
    assert joined[-1] == plan.waypoints[-1]

    out = plan_transit(
        BASE[0], BASE[1], *plan.passes[0].start, cruise_alt_m=30.0, climb_alt_m=10.0
    )
    back = reverse_transit(out)

    missions = {
        "base_to_field": build_transit_mission(
            BASE, out, speed_mps=10.0, home_alt_m=185.68
        ),
        "polygon_spray": build_spray_mission(
            BASE, plan, spray_alt_m=3.0, spray_speed_mps=4.0,
            takeoff_alt_m=10.0, home_alt_m=185.68,
        ),
        "field_to_base": build_return_mission(
            BASE, back, speed_mps=10.0, home_alt_m=185.68
        ),
    }
    for kind, m in missions.items():
        assert m.validate(strict=False) == [], f"{kind}: {m.validate(strict=False)}"
        assert MissionFile.from_text(m.to_text()).items == m.items
        assert mission_filename(1, kind, 1700000000).endswith(".waypoints")

    # spray altitude 3 m, transit 30 m -- the right way round
    spray_alts = {
        wp.alt for wp in missions["polygon_spray"]
        if wp.command == NAV_WAYPOINT and wp.seq > 0
    }
    transit_alts = {
        wp.alt for wp in missions["base_to_field"]
        if wp.command == NAV_WAYPOINT and wp.seq > 0
    }
    assert spray_alts == {3.0}
    assert max(transit_alts) == 30.0
    assert max(spray_alts) < min(transit_alts)

    # every refill sortie is its own resumable spray mission
    for s in sorties:
        legs = [[s.path[i], s.path[i + 1]] for i in range(0, len(s.path) - 1, 2)]
        if not legs:
            continue
        sm = build_spray_mission(BASE, legs, spray_alt_m=3.0, spray_speed_mps=4.0)
        assert len(sm.spray_segments()) == len(legs)
        assert sm.validate(strict=False) == []

    total_s = (
        estimate_transit_time_s(out, 10.0)
        + estimate_spray_time_s(plan.waypoints, 4.0)
        + estimate_transit_time_s(back, 10.0)
    )
    assert 1800 < total_s < 7200           # a plausible job length, not nonsense
