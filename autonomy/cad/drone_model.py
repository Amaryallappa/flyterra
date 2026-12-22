#!/usr/bin/env python3
"""Parametric 3D model of the HecTerra 30 L agricultural spray drone.

Generated from primitives with the OpenCascade kernel (python-OCP). Nothing here is
traced from a third-party mesh -- see SOURCES.md for the search that was done for a
free redistributable model and why it was not usable.

Coordinate system (matches the customer's base-station STEP and glTF both):

    +X = right (starboard)      +Y = up        -Z = forward (nose)
    units: millimetres          origin: centre of the landing-gear footprint,
                                at ground level (bottom of the skid tubes)

Run:
    source /tmp/claude-0/s/920736186569/scratchpad/cadenv/bin/activate
    python drone_model.py --out .
    python drone_model.py --out . --station /path/to/drone_demo.step

Writes drone.step (B-rep CAD), drone.stl (mesh), drone.glb (web viewer),
parts.json (measured dimensions), and with --station also drone_on_station.glb.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

# --------------------------------------------------------------------------------------
# PARAMETERS -- change these and re-run to re-export the whole drone
# --------------------------------------------------------------------------------------

# -- overall airframe -------------------------------------------------------------------
DIAGONAL_MM = 2000.0          # motor shaft to opposite motor shaft (X quad configuration)
ARM_ANGLES_DEG = (-45.0, 45.0, 135.0, 225.0)   # measured from +X toward +Z in the XZ plane
ARM_NAMES = ("front_right", "rear_right", "rear_left", "front_left")

# -- spray tank -------------------------------------------------------------------------
TANK_VOLUME_L = 30.0          # TARGET internal volume; the tank height is solved from it
TANK_WIDTH_MM = 380.0         # internal, lateral  (X)
TANK_LENGTH_MM = 540.0        # internal, fore-aft (Z)
TANK_CORNER_R_MM = 75.0       # internal radius of the four vertical corners
TANK_WALL_MM = 4.0            # moulded wall thickness
TANK_GROUND_CLEARANCE_MM = 300.0   # ground to the outside bottom of the tank

# -- centre body --------------------------------------------------------------------------
BODY_WIDTH_MM = 400.0         # X
BODY_LENGTH_MM = 460.0        # Z
BODY_HEIGHT_MM = 180.0        # Y
BODY_CORNER_R_MM = 55.0
CANOPY_HEIGHT_MM = 90.0       # battery / avionics hump on the roof

# -- arms and folding joints ----------------------------------------------------------
ARM_TUBE_OD_MM = 48.0
ARM_TUBE_ID_MM = 42.0         # carbon tube bore (arms are modelled hollow)
ARM_ROOT_RADIUS_MM = 170.0    # where the tube leaves the body
FOLD_JOINT_RADIUS_MM = 300.0  # distance along the arm to the folding hinge
FOLD_JOINT_OD_MM = 74.0
FOLD_JOINT_LEN_MM = 86.0
FOLD_PIN_OD_MM = 16.0

# -- motors and propellers -------------------------------------------------------------
MOTOR_OD_MM = 86.0
MOTOR_HEIGHT_MM = 62.0
MOTOR_BELL_HEIGHT_MM = 14.0
MOTOR_MOUNT_OD_MM = 104.0
MOTOR_MOUNT_THK_MM = 10.0
PROP_DIAMETER_MM = 700.0
PROP_BLADES = 2
PROP_HUB_OD_MM = 62.0
PROP_HUB_HEIGHT_MM = 22.0
# blade stations: (radius fraction, chord mm, thickness mm, twist deg)
PROP_STATIONS = (
    (0.085, 56.0, 15.0, 24.0),
    (0.34, 88.0, 11.0, 15.0),
    (0.66, 76.0, 7.5, 9.0),
    (0.93, 42.0, 4.5, 5.5),
    (1.00, 12.0, 2.5, 4.5),
)

# -- landing gear -------------------------------------------------------------------------
LEG_TRACK_MM = 900.0          # lateral distance between the two skids   (X)
LEG_WHEELBASE_MM = 1000.0     # length of each fore-aft skid tube        (Z)
LEG_STRUT_OD_MM = 34.0
SKID_TUBE_OD_MM = 56.0
LEG_TOP_SPREAD_MM = 170.0     # half-spacing where the struts meet the body

# -- spray boom ----------------------------------------------------------------------------
BOOM_SPAN_MM = 1200.0         # tip to tip, lateral
BOOM_TUBE_OD_MM = 32.0
BOOM_HEIGHT_MM = 212.0        # ground to boom centreline (sits under the tank)
NOZZLE_COUNT = 6
NOZZLE_BODY_OD_MM = 26.0
NOZZLE_DROP_MM = 52.0

# -- pump, camera, antennas ----------------------------------------------------------------
PUMP_OD_MM = 92.0
PUMP_HEIGHT_MM = 96.0
GIMBAL_YOKE_R_MM = 62.0
CAMERA_BALL_R_MM = 48.0
GPS_MAST_OD_MM = 18.0
GPS_MAST_HEIGHT_MM = 150.0
GPS_PUCK_OD_MM = 62.0

# -- base station (read only; used by --station) --------------------------------------------
STATION_DECK_Y_MM = 1524.0    # top of 'Boss-Extrude3', the landing platform frame

# --------------------------------------------------------------------------------------
# colours, sRGB 0..1
# --------------------------------------------------------------------------------------
C_BODY = (0.30, 0.32, 0.36)
C_CANOPY = (0.20, 0.21, 0.24)
C_CARBON = (0.23, 0.23, 0.26)
C_ALU = (0.74, 0.76, 0.79)
C_MOTOR = (0.44, 0.46, 0.49)
C_BELL = (0.85, 0.58, 0.14)
C_PROP = (0.17, 0.17, 0.19)
C_TANK = (0.80, 0.86, 0.84)
C_CAP = (0.92, 0.45, 0.09)
C_SKID = (0.33, 0.34, 0.37)
C_BOOM = (0.70, 0.72, 0.75)
C_NOZZLE = (0.12, 0.45, 0.82)
C_PUMP = (0.50, 0.52, 0.55)
C_LENS = (0.10, 0.11, 0.16)
C_GPS = (0.93, 0.93, 0.95)
C_STATION = (0.58, 0.60, 0.64)

# --------------------------------------------------------------------------------------

try:
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepBuilderAPI import (
        BRepBuilderAPI_MakeEdge,
        BRepBuilderAPI_MakeWire,
        BRepBuilderAPI_Transform,
    )
    from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
    from OCP.BRepGProp import BRepGProp
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepOffsetAPI import BRepOffsetAPI_ThruSections
    from OCP.BRepPrimAPI import (
        BRepPrimAPI_MakeBox,
        BRepPrimAPI_MakeCylinder,
        BRepPrimAPI_MakeSphere,
        BRepPrimAPI_MakeTorus,
    )
    from OCP.Bnd import Bnd_Box
    from OCP.GProp import GProp_GProps
    from OCP.GeomAbs import GeomAbs_Line
    from OCP.gp import gp_Ax2, gp_Dir, gp_Elips, gp_Pnt, gp_Trsf, gp_Vec
    from OCP.Message import Message_ProgressRange
    from OCP.Quantity import Quantity_Color, Quantity_TOC_sRGB
    from OCP.RWGltf import RWGltf_CafWriter
    from OCP.STEPCAFControl import STEPCAFControl_Writer
    from OCP.STEPControl import STEPControl_Reader
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.StlAPI import StlAPI_Writer
    from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
    from OCP.TDataStd import TDataStd_Name
    from OCP.TDocStd import TDocStd_Document
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS, TopoDS_Compound
    from OCP.BRep import BRep_Builder
    from OCP.XCAFApp import XCAFApp_Application
    from OCP.XCAFDoc import XCAFDoc_ColorGen, XCAFDoc_DocumentTool
    from OCP.collections import (
        IndexedDataMap_TCollection_AsciiString_TCollection_AsciiString as _StrMap,
    )
except ImportError as exc:  # pragma: no cover
    sys.stderr.write(
        f"OpenCascade (python-OCP) is required to build the model: {exc}\n"
        "Activate the CAD venv first:\n"
        "  source /tmp/claude-0/s/920736186569/scratchpad/cadenv/bin/activate\n"
        "The exported drone.step / drone.stl / drone.glb do not need it; only\n"
        "re-generating the geometry does. render.py needs numpy+Pillow only.\n"
    )
    raise SystemExit(2)


# --------------------------------------------------------------------------------------
# geometry helpers
# --------------------------------------------------------------------------------------

def _pnt(p):
    return gp_Pnt(float(p[0]), float(p[1]), float(p[2]))


def translate(shape, dx, dy, dz):
    t = gp_Trsf()
    t.SetTranslation(gp_Vec(float(dx), float(dy), float(dz)))
    return BRepBuilderAPI_Transform(shape, t, True).Shape()


def rotate(shape, origin, axis, angle_deg):
    t = gp_Trsf()
    t.SetRotation(gp_Ax2(_pnt(origin), gp_Dir(*axis)).Axis(), math.radians(angle_deg))
    return BRepBuilderAPI_Transform(shape, t, True).Shape()


def box_centred(dx, dy, dz, centre=(0.0, 0.0, 0.0)):
    """Axis-aligned box, centred in X and Z, sitting with its base at centre[1]."""
    b = BRepPrimAPI_MakeBox(
        gp_Pnt(centre[0] - dx / 2.0, centre[1], centre[2] - dz / 2.0), dx, dy, dz
    ).Shape()
    return b


def rounded_box(dx, dy, dz, radius, centre=(0.0, 0.0, 0.0)):
    """Box with the four edges parallel to +Y filleted. Base sits at centre[1]."""
    shape = box_centred(dx, dy, dz, centre)
    if radius <= 0.0:
        return shape
    fil = BRepFilletAPI_MakeFillet(shape)
    n = 0
    exp = TopExp_Explorer(shape, TopAbs_EDGE)
    while exp.More():
        edge = TopoDS.Edge(exp.Current())
        ad = BRepAdaptor_Curve(edge)
        if ad.GetType() == GeomAbs_Line and abs(abs(ad.Line().Direction().Y()) - 1.0) < 1e-6:
            fil.Add(float(radius), edge)
            n += 1
        exp.Next()
    if n == 0:
        return shape
    fil.Build()
    if not fil.IsDone():
        raise RuntimeError(f"fillet r={radius} failed on {dx}x{dy}x{dz} box")
    return fil.Shape()


def tube(p0, p1, od, idia=0.0):
    """Cylinder (optionally hollow) running from p0 to p1."""
    v = gp_Vec(_pnt(p0), _pnt(p1))
    length = v.Magnitude()
    if length < 1e-9:
        raise ValueError("degenerate tube")
    ax = gp_Ax2(_pnt(p0), gp_Dir(v))
    solid = BRepPrimAPI_MakeCylinder(ax, od / 2.0, length).Shape()
    if idia > 0.0:
        bore = BRepPrimAPI_MakeCylinder(ax, idia / 2.0, length).Shape()
        solid = BRepAlgoAPI_Cut(solid, bore).Shape()
    return solid


def cylinder_y(centre_xz, y0, od, height):
    ax = gp_Ax2(gp_Pnt(centre_xz[0], y0, centre_xz[1]), gp_Dir(0, 1, 0))
    return BRepPrimAPI_MakeCylinder(ax, od / 2.0, height).Shape()


def volume_mm3(shape):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props)
    return props.Mass()


def centre_of_mass(shape):
    props = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, props)
    c = props.CentreOfMass()
    return (c.X(), c.Y(), c.Z())


def bbox(shape, use_triangulation=False):
    b = Bnd_Box()
    BRepBndLib.Add_s(shape, b, use_triangulation)
    lo, hi = b.CornerMin(), b.CornerMax()
    return (lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z())


# --------------------------------------------------------------------------------------
# tank sizing -- the internal height is SOLVED so the cavity is exactly TANK_VOLUME_L
# --------------------------------------------------------------------------------------

def tank_internal_height_mm() -> float:
    """Height that makes the filleted internal prism hold exactly TANK_VOLUME_L.

    Cross-section area of a w x l rectangle with four corners rounded to radius r:
        A = w*l - (4 - pi) * r**2
    (each corner loses a square r**2 minus a quarter disc pi*r**2/4).
    """
    area = TANK_WIDTH_MM * TANK_LENGTH_MM - (4.0 - math.pi) * TANK_CORNER_R_MM ** 2
    if area <= 0.0:
        raise ValueError("tank corner radius too large for the given width/length")
    return (TANK_VOLUME_L * 1.0e6) / area


# --------------------------------------------------------------------------------------
# sub-assemblies
# --------------------------------------------------------------------------------------

class Part:
    __slots__ = ("name", "shape", "colour")

    def __init__(self, name, shape, colour):
        self.name = name
        self.shape = shape
        self.colour = colour


def arm_unit_vector(angle_deg):
    a = math.radians(angle_deg)
    return (math.cos(a), 0.0, math.sin(a))


def build_propeller(centre, spin_deg, cw):
    """One propeller: hub + PROP_BLADES lofted, tapered, twisted blades.

    Built at the origin pointing +X then rotated into place about +Y.
    """
    out = []
    tip_r = PROP_DIAMETER_MM / 2.0
    hub = cylinder_y((0.0, 0.0), 0.0, PROP_HUB_OD_MM, PROP_HUB_HEIGHT_MM)
    out.append(("hub", hub))

    for b in range(PROP_BLADES):
        loft = BRepOffsetAPI_ThruSections(True, False, 1.0e-6)
        for frac, chord, thick, twist in PROP_STATIONS:
            r = frac * tip_r
            tw = math.radians(twist if cw else -twist)
            # ellipse in the plane normal to +X, major axis = chord, rotated by twist
            major = gp_Dir(0.0, -math.sin(tw), math.cos(tw))
            ax = gp_Ax2(gp_Pnt(r, PROP_HUB_HEIGHT_MM * 0.55, 0.0), gp_Dir(1, 0, 0), major)
            el = gp_Elips(ax, max(chord, thick) / 2.0, max(min(chord, thick) / 2.0, 0.6))
            edge = BRepBuilderAPI_MakeEdge(el).Edge()
            loft.AddWire(BRepBuilderAPI_MakeWire(edge).Wire())
        loft.Build()
        blade = loft.Shape()
        blade = rotate(blade, (0, 0, 0), (0, 1, 0), b * (360.0 / PROP_BLADES))
        out.append((f"blade{b + 1}", blade))

    parts = []
    for nm, shp in out:
        shp = rotate(shp, (0, 0, 0), (0, 1, 0), spin_deg)
        parts.append((nm, translate(shp, centre[0], centre[1], centre[2])))
    return parts


def build() -> tuple[list[Part], dict]:
    """Build every solid. Returns (parts, measurement dict)."""
    parts: list[Part] = []
    meta: dict = {}

    arm_r = DIAGONAL_MM / 2.0
    tank_h_in = tank_internal_height_mm()
    tank_h_out = tank_h_in + 2.0 * TANK_WALL_MM
    tank_w_out = TANK_WIDTH_MM + 2.0 * TANK_WALL_MM
    tank_l_out = TANK_LENGTH_MM + 2.0 * TANK_WALL_MM
    tank_y0 = TANK_GROUND_CLEARANCE_MM
    tank_top = tank_y0 + tank_h_out

    body_y0 = tank_top - 8.0                 # body straddles the tank top
    body_top = body_y0 + BODY_HEIGHT_MM
    arm_y = body_y0 + BODY_HEIGHT_MM * 0.52  # arm centreline
    motor_y0 = arm_y + ARM_TUBE_OD_MM / 2.0 + MOTOR_MOUNT_THK_MM
    prop_y = motor_y0 + MOTOR_HEIGHT_MM + MOTOR_BELL_HEIGHT_MM

    # ---------------- spray tank (real hollow shell) ----------------
    cavity = rounded_box(
        TANK_WIDTH_MM, tank_h_in, TANK_LENGTH_MM, TANK_CORNER_R_MM,
        (0.0, tank_y0 + TANK_WALL_MM, 0.0),
    )
    outer = rounded_box(
        tank_w_out, tank_h_out, tank_l_out, TANK_CORNER_R_MM + TANK_WALL_MM,
        (0.0, tank_y0, 0.0),
    )
    shell = BRepAlgoAPI_Cut(outer, cavity).Shape()
    parts.append(Part("spray_tank_30L_shell", shell, C_TANK))
    meta["tank_cavity_volume_mm3"] = volume_mm3(cavity)
    meta["tank_shell_volume_mm3"] = volume_mm3(shell)
    meta["tank_internal_mm"] = [TANK_WIDTH_MM, round(tank_h_in, 3), TANK_LENGTH_MM]
    meta["tank_external_mm"] = [tank_w_out, round(tank_h_out, 3), tank_l_out]

    # Fill port. The base station dispenses from ABOVE, so the port has to break the
    # top surface of the airframe: a pipe rises from the tank roof, through the body,
    # and ends in a capped port on the canopy where the station's spout can reach it.
    fill_xz = (0.0, -150.0)
    canopy_top = body_y0 + BODY_HEIGHT_MM + CANOPY_HEIGHT_MM - 6.0
    parts.append(Part(
        "tank_fill_pipe",
        cylinder_y(fill_xz, tank_top - 12.0, 90.0, canopy_top - tank_top + 12.0),
        C_TANK,
    ))
    parts.append(Part(
        "tank_filler_port", cylinder_y(fill_xz, canopy_top, 124.0, 20.0), C_ALU))
    parts.append(Part(
        "tank_filler_cap", cylinder_y(fill_xz, canopy_top + 20.0, 138.0, 24.0), C_CAP))
    # drain / pump pickup at the lowest point
    parts.append(Part(
        "tank_drain_sump",
        cylinder_y((0.0, 90.0), tank_y0 - 26.0, 74.0, 30.0),
        C_CAP,
    ))

    # ---------------- centre body ----------------
    body = rounded_box(BODY_WIDTH_MM, BODY_HEIGHT_MM, BODY_LENGTH_MM,
                       BODY_CORNER_R_MM, (0.0, body_y0, 0.0))
    parts.append(Part("centre_body", body, C_BODY))
    canopy = rounded_box(BODY_WIDTH_MM - 70.0, CANOPY_HEIGHT_MM, BODY_LENGTH_MM - 90.0,
                         BODY_CORNER_R_MM - 15.0, (0.0, body_top - 6.0, 0.0))
    parts.append(Part("avionics_canopy", canopy, C_CANOPY))
    # battery tray hanging off the rear of the body
    parts.append(Part(
        "battery_pack",
        rounded_box(260.0, 110.0, 150.0, 18.0,
                    (0.0, body_top - 4.0, BODY_LENGTH_MM / 2.0 - 10.0)),
        C_CANOPY,
    ))

    # ---------------- arms, folding joints, motors, props ----------------
    for name, ang in zip(ARM_NAMES, ARM_ANGLES_DEG):
        u = arm_unit_vector(ang)
        root = (u[0] * ARM_ROOT_RADIUS_MM, arm_y, u[2] * ARM_ROOT_RADIUS_MM)
        tip = (u[0] * arm_r, arm_y, u[2] * arm_r)
        parts.append(Part(f"arm_{name}", tube(root, tip, ARM_TUBE_OD_MM, ARM_TUBE_ID_MM),
                          C_CARBON))

        # folding hinge: a clevis sleeve around the tube plus its pivot pin
        jc = (u[0] * FOLD_JOINT_RADIUS_MM, arm_y, u[2] * FOLD_JOINT_RADIUS_MM)
        j0 = (jc[0] - u[0] * FOLD_JOINT_LEN_MM / 2.0, arm_y,
              jc[2] - u[2] * FOLD_JOINT_LEN_MM / 2.0)
        j1 = (jc[0] + u[0] * FOLD_JOINT_LEN_MM / 2.0, arm_y,
              jc[2] + u[2] * FOLD_JOINT_LEN_MM / 2.0)
        parts.append(Part(f"fold_joint_{name}",
                          tube(j0, j1, FOLD_JOINT_OD_MM, ARM_TUBE_OD_MM), C_ALU))
        parts.append(Part(f"fold_pin_{name}",
                          tube((jc[0], arm_y - FOLD_JOINT_OD_MM * 0.8, jc[2]),
                               (jc[0], arm_y + FOLD_JOINT_OD_MM * 0.8, jc[2]),
                               FOLD_PIN_OD_MM), C_ALU))

        # motor mount plate, motor can, bell
        mxz = (tip[0], tip[2])
        parts.append(Part(f"motor_mount_{name}",
                          cylinder_y(mxz, arm_y - MOTOR_MOUNT_THK_MM / 2.0,
                                     MOTOR_MOUNT_OD_MM, MOTOR_MOUNT_THK_MM + 22.0),
                          C_ALU))
        parts.append(Part(f"motor_{name}",
                          cylinder_y(mxz, motor_y0, MOTOR_OD_MM, MOTOR_HEIGHT_MM),
                          C_MOTOR))
        parts.append(Part(f"motor_bell_{name}",
                          cylinder_y(mxz, motor_y0 + MOTOR_HEIGHT_MM,
                                     MOTOR_OD_MM + 6.0, MOTOR_BELL_HEIGHT_MM),
                          C_BELL))

        cw = name in ("front_right", "rear_left")
        spin = ang + (18.0 if cw else -18.0)
        for sub, shp in build_propeller((tip[0], prop_y, tip[2]), spin, cw):
            parts.append(Part(f"prop_{name}_{sub}", shp, C_PROP))

    # ---------------- landing gear ----------------
    half_track = LEG_TRACK_MM / 2.0
    half_base = LEG_WHEELBASE_MM / 2.0
    skid_y = SKID_TUBE_OD_MM / 2.0
    for side, sx in (("right", 1.0), ("left", -1.0)):
        parts.append(Part(
            f"skid_{side}",
            tube((sx * half_track, skid_y, -half_base),
                 (sx * half_track, skid_y, half_base), SKID_TUBE_OD_MM, 44.0),
            C_SKID,
        ))
        for end, sz in (("fwd", -1.0), ("aft", 1.0)):
            parts.append(Part(
                f"leg_strut_{side}_{end}",
                tube((sx * half_track, skid_y + 10.0, sz * half_base * 0.78),
                     (sx * LEG_TOP_SPREAD_MM, body_y0 + 30.0, sz * BODY_LENGTH_MM * 0.33),
                     LEG_STRUT_OD_MM, 26.0),
                C_CARBON,
            ))
        # skid end caps, turned up so the drone does not snag on stubble
        for end, sz in (("fwd", -1.0), ("aft", 1.0)):
            parts.append(Part(
                f"skid_cap_{side}_{end}",
                BRepPrimAPI_MakeSphere(
                    gp_Pnt(sx * half_track, skid_y, sz * half_base), SKID_TUBE_OD_MM / 2.0
                ).Shape(),
                C_SKID,
            ))

    # ---------------- spray boom and nozzles ----------------
    boom_half = BOOM_SPAN_MM / 2.0
    parts.append(Part(
        "spray_boom",
        tube((-boom_half, BOOM_HEIGHT_MM, 60.0), (boom_half, BOOM_HEIGHT_MM, 60.0),
             BOOM_TUBE_OD_MM, 24.0),
        C_BOOM,
    ))
    # feed line from the pump down to the boom centre
    parts.append(Part(
        "boom_feed_line",
        tube((0.0, BOOM_HEIGHT_MM, 60.0), (0.0, tank_y0 + 20.0, 60.0), 20.0),
        C_BOOM,
    ))
    if NOZZLE_COUNT > 1:
        for i in range(NOZZLE_COUNT):
            # evenly spaced, skipping the exact centre where the feed line drops
            f = -1.0 + 2.0 * i / (NOZZLE_COUNT - 1)
            x = f * (boom_half - 60.0)
            parts.append(Part(
                f"nozzle_body_{i + 1}",
                cylinder_y((x, 60.0), BOOM_HEIGHT_MM - NOZZLE_DROP_MM,
                           NOZZLE_BODY_OD_MM, NOZZLE_DROP_MM + 6.0),
                C_NOZZLE,
            ))
            parts.append(Part(
                f"nozzle_tip_{i + 1}",
                cylinder_y((x, 60.0), BOOM_HEIGHT_MM - NOZZLE_DROP_MM - 16.0, 15.0, 18.0),
                C_CAP,
            ))

    # ---------------- pump module ----------------
    # Side-mounted pods: the body sits straight on the tank roof, so there is no room
    # between them. Outboard of both (|X| > 200) keeps them serviceable and visible.
    pod_x = max(tank_w_out, BODY_WIDTH_MM) / 2.0 + PUMP_OD_MM / 2.0
    pod_y = tank_y0 + tank_h_out * 0.45
    parts.append(Part(
        "spray_pump",
        tube((pod_x, pod_y, -PUMP_HEIGHT_MM / 2.0), (pod_x, pod_y, PUMP_HEIGHT_MM / 2.0),
             PUMP_OD_MM),
        C_PUMP,
    ))
    parts.append(Part(
        "spray_pump_outlet",   # pump down to the boom
        tube((pod_x, pod_y - PUMP_OD_MM / 2.0, 60.0), (pod_x, BOOM_HEIGHT_MM, 60.0), 22.0),
        C_BOOM,
    ))
    parts.append(Part(
        "flow_meter",
        tube((-pod_x, pod_y, -35.0), (-pod_x, pod_y, 35.0), 62.0),
        C_PUMP,
    ))
    parts.append(Part(
        "flow_meter_riser",    # flow meter up to the tank roof
        tube((-pod_x, pod_y + 26.0, 0.0), (-pod_x, tank_top, 0.0), 20.0),
        C_BOOM,
    ))

    # ---------------- gimbal camera at the nose ----------------
    # far enough forward to clear the tank, which is longer than the body
    nose_z = -max(BODY_LENGTH_MM, tank_l_out) / 2.0 - CAMERA_BALL_R_MM - 28.0
    gim_y = body_y0 + 26.0
    parts.append(Part(
        "gimbal_mast",
        tube((0.0, body_y0 + 60.0, -BODY_LENGTH_MM / 2.0 + 20.0),
             (0.0, gim_y, nose_z), 34.0),
        C_BODY,
    ))
    yoke = BRepPrimAPI_MakeTorus(
        gp_Ax2(gp_Pnt(0.0, gim_y - GIMBAL_YOKE_R_MM, nose_z), gp_Dir(0, 0, 1)),
        GIMBAL_YOKE_R_MM, 9.0,
    ).Shape()
    parts.append(Part("gimbal_yoke", yoke, C_ALU))
    parts.append(Part(
        "camera_body",
        BRepPrimAPI_MakeSphere(
            gp_Pnt(0.0, gim_y - GIMBAL_YOKE_R_MM, nose_z), CAMERA_BALL_R_MM
        ).Shape(),
        C_BODY,
    ))
    parts.append(Part(
        "camera_lens",
        tube((0.0, gim_y - GIMBAL_YOKE_R_MM, nose_z - CAMERA_BALL_R_MM * 0.6),
             (0.0, gim_y - GIMBAL_YOKE_R_MM, nose_z - CAMERA_BALL_R_MM - 24.0), 44.0),
        C_LENS,
    ))

    # ---------------- GNSS masts / radar ----------------
    for side, sx in (("right", 1.0), ("left", -1.0)):
        mx = sx * (BODY_WIDTH_MM / 2.0 - 60.0)
        parts.append(Part(
            f"gnss_mast_{side}",
            cylinder_y((mx, BODY_LENGTH_MM / 2.0 - 70.0), body_top + CANOPY_HEIGHT_MM - 10.0,
                       GPS_MAST_OD_MM, GPS_MAST_HEIGHT_MM),
            C_CARBON,
        ))
        parts.append(Part(
            f"gnss_puck_{side}",
            cylinder_y((mx, BODY_LENGTH_MM / 2.0 - 70.0),
                       body_top + CANOPY_HEIGHT_MM - 10.0 + GPS_MAST_HEIGHT_MM,
                       GPS_PUCK_OD_MM, 20.0),
            C_GPS,
        ))
    parts.append(Part(
        "obstacle_radar",
        rounded_box(150.0, 44.0, 40.0, 12.0,
                    (0.0, body_y0 + 100.0, -BODY_LENGTH_MM / 2.0 - 12.0)),
        C_CANOPY,
    ))

    # ---------------- measurements ----------------
    motors = [(p.name, centre_of_mass(p.shape)) for p in parts
              if p.name.startswith("motor_") and not p.name.startswith("motor_mount")
              and not p.name.startswith("motor_bell")]
    diag = 0.0
    for i in range(len(motors)):
        for j in range(i + 1, len(motors)):
            a, b = motors[i][1], motors[j][1]
            diag = max(diag, math.hypot(a[0] - b[0], a[2] - b[2]))
    meta["motor_to_motor_diagonal_mm"] = diag
    meta["prop_tip_to_tip_mm"] = DIAGONAL_MM / math.sqrt(2.0) + PROP_DIAMETER_MM
    meta["part_count"] = len(parts)
    meta["key_heights_mm"] = {
        "ground": 0.0,
        "skid_centreline": skid_y,
        "boom_centreline": BOOM_HEIGHT_MM,
        "tank_bottom": tank_y0,
        "tank_top": tank_top,
        "body_bottom": body_y0,
        "arm_centreline": arm_y,
        "prop_disc": prop_y,
    }
    return parts, meta


# --------------------------------------------------------------------------------------
# export
# --------------------------------------------------------------------------------------

def _new_doc():
    app = XCAFApp_Application.GetApplication_s()
    doc = TDocStd_Document(TCollection_ExtendedString("XmlOcaf"))
    app.InitDocument(doc)
    return doc


def _add_parts(doc, parts, prefix=""):
    st = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    ct = XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
    for p in parts:
        lab = st.AddShape(p.shape, False)
        TDataStd_Name.Set_s(lab, TCollection_ExtendedString(prefix + p.name))
        ct.SetColor(lab, Quantity_Color(*p.colour, Quantity_TOC_sRGB), XCAFDoc_ColorGen)


def compound(parts):
    comp = TopoDS_Compound()
    b = BRep_Builder()
    b.MakeCompound(comp)
    for p in parts:
        b.Add(comp, p.shape)
    return comp


def export(parts, meta, out: Path, station_step: str | None = None,
           lin_defl=2.0, ang_defl=0.35, station_roof="hide"):
    out.mkdir(parents=True, exist_ok=True)
    comp = compound(parts)

    # STEP with per-solid names and colours
    doc = _new_doc()
    _add_parts(doc, parts)
    sw = STEPCAFControl_Writer()
    sw.Transfer(doc)
    step_path = out / "drone.step"
    assert sw.Write(str(step_path)), "STEP write failed"

    # tessellate once for the mesh exports
    BRepMesh_IncrementalMesh(comp, lin_defl, False, ang_defl, True)

    stl_path = out / "drone.stl"
    w = StlAPI_Writer()
    w.ASCIIMode = False
    assert w.Write(comp, str(stl_path)), "STL write failed"

    glb_path = out / "drone.glb"
    gw = RWGltf_CafWriter(TCollection_AsciiString(str(glb_path)), True)
    gw.SetMergeFaces(True)
    assert gw.Perform(doc, _StrMap(), Message_ProgressRange()), "GLB write failed"

    meta["exports"] = {
        "drone.step": step_path.stat().st_size,
        "drone.stl": stl_path.stat().st_size,
        "drone.glb": glb_path.stat().st_size,
    }
    # bbox from the tessellation: Bnd_Box on raw B-rep inflates around B-spline
    # poles (the lofted prop blades), which would overstate the rotor span
    meta["bbox_mm"] = [round(v, 2) for v in bbox(comp, use_triangulation=True)]
    meta["bbox_brep_conservative_mm"] = [round(v, 2) for v in bbox(comp)]

    # combined drone-on-station GLB
    if station_step:
        st_parts, clear = load_station(station_step, roof=station_roof)
        lo = bbox(comp)
        lift = STATION_DECK_Y_MM - lo[1]
        drone_on = [Part("drone_" + p.name, translate(p.shape, 0.0, lift, 0.0), p.colour)
                    for p in parts]
        allp = st_parts + drone_on
        cdoc = _new_doc()
        _add_parts(cdoc, allp)
        acomp = compound(allp)
        BRepMesh_IncrementalMesh(acomp, 5.0, False, 0.5, True)
        cpath = out / "drone_on_station.glb"
        cw = RWGltf_CafWriter(TCollection_AsciiString(str(cpath)), True)
        cw.SetMergeFaces(True)
        assert cw.Perform(cdoc, _StrMap(), Message_ProgressRange()), "station GLB failed"
        meta["exports"]["drone_on_station.glb"] = cpath.stat().st_size
        meta["station"] = clear
        meta["station"]["drone_lifted_to_deck_mm"] = round(lift, 2)
        meta["station"]["drone_footprint_mm"] = [LEG_TRACK_MM, LEG_WHEELBASE_MM]
        meta["station"]["roof"] = station_roof

    (out / "parts.json").write_text(json.dumps(
        {"parameters": {k: v for k, v in sorted(globals().items())
                        if k.isupper() and isinstance(v, (int, float, str, tuple, list))},
         "measured": meta,
         "parts": [p.name for p in parts]},
        indent=2, default=str))
    return meta


ROOF_BODIES = ("Cut-Extrude1",)   # the two clamshell roof halves
ROOF_HINGE_X_MM = 1050.0
ROOF_HINGE_Y_MM = 1488.9
ROOF_OPEN_DEG = 108.0


def load_station(path, roof="hide"):
    """Read the customer's base-station STEP and report landing clearances.

    roof: 'keep' leaves the clamshell shut (it then hides everything inside),
          'hide' drops the two halves, 'open' swings them out on their hinge lines.
          The drone can only land with the roof open, so 'hide' is the default for
          renders -- it keeps the frame tight on the deck.
    """
    r = STEPControl_Reader()
    if r.ReadFile(path) != IFSelect_RetDone:
        raise RuntimeError(f"cannot read {path}")
    r.TransferRoots()
    shp = r.OneShape()
    tr = r.WS().TransferReader()
    parts, above = [], []
    exp = TopExp_Explorer(shp, TopAbs_SOLID)
    i = 0
    while exp.More():
        s = TopoDS.Solid(exp.Current())
        ent = tr.EntityFromShapeResult(s, 1)
        nm = ent.Name().ToCString() if ent is not None and hasattr(ent, "Name") else f"s{i}"
        nm = "".join(c if c.isalnum() or c in "_-" else "_" for c in nm) or f"s{i}"
        b = bbox(s)
        is_roof = any(k in nm for k in ROOF_BODIES)
        # recorded from the as-supplied geometry, before any roof move
        if b[4] > STATION_DECK_Y_MM + 1.0:   # pokes above the landing deck
            above.append({"body": nm, "x_mm": [round(b[0], 1), round(b[3], 1)],
                          "z_mm": [round(b[2], 1), round(b[5], 1)],
                          "rises_above_deck_mm": round(b[4] - STATION_DECK_Y_MM, 1),
                          "is_roof": is_roof})
        if is_roof and roof != "keep":
            if roof == "hide":
                i += 1
                exp.Next()
                continue
            # swing the half outward about the hinge line at its outboard bottom edge
            side = 1.0 if (b[0] + b[3]) / 2.0 > 0.0 else -1.0
            s = rotate(s, (side * ROOF_HINGE_X_MM, ROOF_HINGE_Y_MM, 0.0),
                       (0, 0, 1), -side * ROOF_OPEN_DEG)
        parts.append(Part(f"station_{i:02d}_{nm}", s, C_STATION))
        i += 1
        exp.Next()
    return parts, {"deck_top_y_mm": STATION_DECK_Y_MM,
                   "deck_size_mm": [1400.0, 1400.0],
                   "bodies_above_deck": above}


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=".", help="output directory")
    ap.add_argument("--station", default=None, help="base-station STEP to combine with")
    ap.add_argument("--station-roof", choices=("keep", "hide", "open"), default="hide",
                    help="clamshell roof state in the combined scene (default hide)")
    ap.add_argument("--linear-deflection", type=float, default=2.0)
    a = ap.parse_args()

    print(f"tank target {TANK_VOLUME_L:.2f} L  ->  internal "
          f"{TANK_WIDTH_MM:.0f} x {tank_internal_height_mm():.2f} x {TANK_LENGTH_MM:.0f} mm")
    parts, meta = build()
    print(f"built {len(parts)} solids")
    meta = export(parts, meta, Path(a.out), a.station, a.linear_deflection,
                  station_roof=a.station_roof)
    v = meta["tank_cavity_volume_mm3"] / 1.0e6
    print(f"tank internal volume (measured on the B-rep): {v:.4f} L "
          f"({100.0 * (v - TANK_VOLUME_L) / TANK_VOLUME_L:+.3f} %)")
    print(f"motor-to-motor diagonal: {meta['motor_to_motor_diagonal_mm']:.1f} mm")
    bb = meta["bbox_mm"]
    print(f"bbox mm  X {bb[3] - bb[0]:.0f}  Y {bb[4] - bb[1]:.0f}  Z {bb[5] - bb[2]:.0f}")
    for k, s in meta["exports"].items():
        print(f"  wrote {k:24s} {s / 1024.0:9.1f} kB")


if __name__ == "__main__":
    main()
