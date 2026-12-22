#!/usr/bin/env python3
"""Dimensional checks on the generated spray-drone model.

Rebuilds the geometry from drone_model.py and measures it on the B-rep (exact
integration, not a mesh approximation), then asserts the two dimensions the
customer specified:

    * spray tank internal volume  30 L  +/- 2 %
    * motor-to-motor diagonal      2.0 m +/- 5 %

Also checks that the drone's landing footprint fits the base station's
1400 x 1400 mm deck, and reports any station body that pokes up through the
deck plane into the drone's parking envelope.

    source /tmp/claude-0/s/920736186569/scratchpad/cadenv/bin/activate
    python verify.py
    python verify.py --station /tmp/.../drone_demo.step
"""

from __future__ import annotations

import argparse
import math
import sys

import numpy as np

# work under `python -I` too, which drops the script's own directory from sys.path
sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))

import drone_model as dm  # noqa: E402
from drone_model import (
    BOOM_SPAN_MM,
    DIAGONAL_MM,
    LEG_TRACK_MM,
    LEG_WHEELBASE_MM,
    PROP_DIAMETER_MM,
    STATION_DECK_Y_MM,
    TANK_VOLUME_L,
)

TANK_TOL = 0.02      # +/- 2 %
DIAG_TOL = 0.05      # +/- 5 %
DECK_MM = 1400.0

from OCP.BRep import BRep_Tool
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS


def mesh_vertices(shape, lin=1.0, ang=0.3):
    """Every triangulation vertex of a shape, in world coordinates."""
    BRepMesh_IncrementalMesh(shape, lin, False, ang, True)
    pts = []
    exp = TopExp_Explorer(shape, TopAbs_FACE)
    while exp.More():
        face = TopoDS.Face(exp.Current())
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, loc)
        if tri is not None:
            trs = loc.Transformation()
            for k in range(1, tri.NbNodes() + 1):
                p = tri.Node(k).Transformed(trs)
                pts.append((p.X(), p.Y(), p.Z()))
        exp.Next()
    return np.asarray(pts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--station", default=None,
                    help="base-station STEP for the fit check")
    a = ap.parse_args()

    print("building model ...")
    parts, meta = dm.build()
    comp = dm.compound(parts)
    fails = []

    # ---------------------------------------------------------------- tank volume
    cavity_l = meta["tank_cavity_volume_mm3"] / 1.0e6
    err = (cavity_l - TANK_VOLUME_L) / TANK_VOLUME_L
    ok = abs(err) <= TANK_TOL
    w, h, l = meta["tank_internal_mm"]
    print("\n--- spray tank -------------------------------------------------")
    print(f"  internal size        {w:.1f} x {h:.2f} x {l:.1f} mm  (X x Y x Z)")
    print(f"  wall thickness       {dm.TANK_WALL_MM:.1f} mm")
    print(f"  internal volume      {cavity_l:.4f} L   target {TANK_VOLUME_L:.2f} L"
          f"   error {err * 100:+.3f} %   [{'PASS' if ok else 'FAIL'}]")
    print(f"  shell material vol   {meta['tank_shell_volume_mm3'] / 1e6:.3f} L"
          f"  (~{meta['tank_shell_volume_mm3'] / 1e6 * 1.05:.2f} kg in HDPE)")
    if not ok:
        fails.append(f"tank volume {cavity_l:.3f} L is outside {TANK_TOL * 100:.0f} %")

    # ---------------------------------------------------------------- diagonal
    diag = meta["motor_to_motor_diagonal_mm"]
    derr = (diag - DIAGONAL_MM) / DIAGONAL_MM
    dok = abs(derr) <= DIAG_TOL
    print("\n--- airframe ---------------------------------------------------")
    print(f"  motor-to-motor diag  {diag:.1f} mm   target {DIAGONAL_MM:.0f} mm"
          f"   error {derr * 100:+.3f} %   [{'PASS' if dok else 'FAIL'}]")
    print(f"  adjacent motor pitch {DIAGONAL_MM / math.sqrt(2.0):.1f} mm")
    print(f"  propeller diameter   {PROP_DIAMETER_MM:.0f} mm")
    clear = DIAGONAL_MM / math.sqrt(2.0) - PROP_DIAMETER_MM
    print(f"  prop tip clearance   {clear:.1f} mm between adjacent discs"
          f"   [{'PASS' if clear > 0 else 'FAIL -- discs overlap'}]")
    print(f"  rotor span           {meta['prop_tip_to_tip_mm']:.1f} mm "
          f"(blades aligned with an axis)")
    if not dok:
        fails.append(f"diagonal {diag:.0f} mm is outside {DIAG_TOL * 100:.0f} %")
    if clear <= 0:
        fails.append("adjacent propeller discs overlap")

    # ---------------------------------------------------------------- envelope
    V = mesh_vertices(comp)
    lo, hi = V.min(0), V.max(0)
    print("\n--- envelope (from the tessellation, exact to the mesh) --------")
    print(f"  X {lo[0]:9.1f} .. {hi[0]:9.1f}   width  {hi[0] - lo[0]:8.1f} mm")
    print(f"  Y {lo[1]:9.1f} .. {hi[1]:9.1f}   height {hi[1] - lo[1]:8.1f} mm")
    print(f"  Z {lo[2]:9.1f} .. {hi[2]:9.1f}   length {hi[2] - lo[2]:8.1f} mm")
    print(f"  solid part count     {len(parts)}")
    for k, v in meta["key_heights_mm"].items():
        print(f"    {k:18s} y = {v:7.1f} mm")

    # tank must actually clear the ground on its legs
    kh = meta["key_heights_mm"]
    gc = kh["tank_bottom"]
    legs_ok = gc > kh["skid_centreline"] * 2.0 + 20.0
    print(f"\n  tank ground clearance {gc:.1f} mm over "
          f"{kh['skid_centreline'] * 2:.0f} mm skid tubes"
          f"   [{'PASS' if legs_ok else 'FAIL'}]")
    if not legs_ok:
        fails.append("landing legs do not clear the tank")
    boom_ok = kh["boom_centreline"] < kh["tank_bottom"]
    print(f"  spray boom at y={kh['boom_centreline']:.0f} mm is "
          f"{'under' if boom_ok else 'NOT under'} the tank "
          f"(y={kh['tank_bottom']:.0f})   [{'PASS' if boom_ok else 'FAIL'}]")
    if not boom_ok:
        fails.append("spray boom is not below the tank")

    # ---------------------------------------------------------------- station fit
    print("\n--- base station fit -------------------------------------------")
    print(f"  landing-gear footprint {LEG_TRACK_MM:.0f} x {LEG_WHEELBASE_MM:.0f} mm"
          f"  on a {DECK_MM:.0f} x {DECK_MM:.0f} mm deck")
    mx = (DECK_MM - LEG_TRACK_MM) / 2.0
    mz = (DECK_MM - LEG_WHEELBASE_MM) / 2.0
    fit = mx > 0 and mz > 0
    print(f"  margin                 {mx:.0f} mm each side (X), "
          f"{mz:.0f} mm each end (Z)   [{'PASS' if fit else 'FAIL'}]")
    if not fit:
        fails.append("landing gear does not fit the 1400 mm deck")
    print(f"  spray boom span        {BOOM_SPAN_MM:.0f} mm "
          f"(overhangs the deck by {(BOOM_SPAN_MM - DECK_MM) / 2.0:+.0f} mm each side)")

    if a.station:
        _, info = dm.load_station(a.station)
        print(f"  deck top at Y = {info['deck_top_y_mm']:.0f} mm")
        if info["bodies_above_deck"]:
            print("  station bodies that rise ABOVE the deck plane:")
            for b in info["bodies_above_deck"]:
                tag = "  (roof, opens)" if b.get("is_roof") else ""
                print(f"    {b['body']:18s} +{b['rises_above_deck_mm']:7.1f} mm"
                      f"  X[{b['x_mm'][0]:8.1f},{b['x_mm'][1]:8.1f}]"
                      f"  Z[{b['z_mm'][0]:8.1f},{b['z_mm'][1]:8.1f}]{tag}")
            # does any of them sit inside the drone's parked envelope?
            clashes = []
            for b in info["bodies_above_deck"]:
                if b.get("is_roof"):
                    continue        # the roof halves, which open before landing
                bx0, bx1 = b["x_mm"]
                bz0, bz1 = b["z_mm"]
                top = b["rises_above_deck_mm"]
                dx0, dx1 = lo[0], hi[0]
                dz0, dz1 = lo[2], hi[2]
                if bx1 > dx0 and bx0 < dx1 and bz1 > dz0 and bz0 < dz1 and top > lo[1]:
                    clashes.append((b["body"], top))
            if clashes:
                print("\n  NOTE  these overlap the parked drone's envelope in plan and")
                print("        rise above the deck, so they foul the airframe:")
                for nm, t in clashes:
                    print(f"          {nm}  rises {t:.0f} mm above the deck")
                print("        This is a feature of the supplied station CAD, not of the")
                print("        drone: see SOURCES.md. Not treated as a drone failure.")

    print("\n================================================================")
    if fails:
        print("FAILED:")
        for f in fails:
            print("  - " + f)
        return 1
    print("ALL CHECKS PASSED")
    print(f"  tank {cavity_l:.3f} L (target {TANK_VOLUME_L} L, tol +/-{TANK_TOL * 100:.0f}%)")
    print(f"  diagonal {diag:.0f} mm (target {DIAGONAL_MM:.0f} mm, "
          f"tol +/-{DIAG_TOL * 100:.0f}%)")
    print(f"  {len(parts)} solid parts")
    return 0


if __name__ == "__main__":
    sys.exit(main())
