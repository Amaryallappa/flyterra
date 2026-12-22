#!/usr/bin/env python3
"""Offscreen renderer for the spray-drone glTF/GLB model.

There is no GPU and no display on this machine, so this rasterises in software:
a z-buffered barycentric triangle rasteriser written against numpy, with flat
shading from the face normal, and labels/dimensions drawn with Pillow.

It reads the .glb that drone_model.py exports, which doubles as a validity check
on that file -- if the GLB were malformed the parser here would fail.

Needs only numpy + Pillow (no OpenCascade), so it runs in the project venv:
    source /home/user/agridrone/.venv/bin/activate
    python render.py --glb drone.glb --out views

Usage:
    python render.py --glb drone.glb --out views
    python render.py --glb drone_on_station.glb --out views --prefix station_ --no-labels
"""

from __future__ import annotations

import argparse
import json
import math
import struct
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

# glTF component types -> numpy dtypes
_CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16,
       5125: np.uint32, 5126: np.float32}
_NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

FONT_PATHS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def _font(size):
    for p in FONT_PATHS:
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            continue
    return ImageFont.load_default()


# --------------------------------------------------------------------------------------
# GLB parsing
# --------------------------------------------------------------------------------------

def load_glb(path: Path):
    """Return (gltf_json, list_of_buffers). Validates the container structure."""
    raw = path.read_bytes()
    magic, version, length = struct.unpack("<4sII", raw[:12])
    if magic != b"glTF":
        raise ValueError(f"{path}: not a GLB (magic {magic!r})")
    if version != 2:
        raise ValueError(f"{path}: glTF version {version}, expected 2")
    if length != len(raw):
        raise ValueError(f"{path}: header length {length} != file size {len(raw)}")
    gltf, bins, off = None, [], 12
    while off + 8 <= length:
        clen, ctype = struct.unpack("<II", raw[off:off + 8])
        body = raw[off + 8:off + 8 + clen]
        if ctype == 0x4E4F534A:          # 'JSON'
            gltf = json.loads(body.decode("utf-8"))
        elif ctype == 0x004E4942:        # 'BIN\0'
            bins.append(body)
        off += 8 + clen + (-clen) % 4    # chunks are 4-byte aligned
    if gltf is None:
        raise ValueError(f"{path}: no JSON chunk")
    buffers = []
    for i, b in enumerate(gltf.get("buffers", [])):
        if "uri" in b:
            raise ValueError(f"{path}: external buffer {b['uri']} not supported")
        if i >= len(bins):
            raise ValueError(f"{path}: buffer {i} has no BIN chunk")
        if len(bins[i]) < b.get("byteLength", 0):
            raise ValueError(f"{path}: BIN chunk {i} shorter than declared byteLength")
        buffers.append(bins[i])
    return gltf, buffers


def read_accessor(gltf, buffers, idx):
    acc = gltf["accessors"][idx]
    n = acc["count"]
    ncomp = _NCOMP[acc["type"]]
    dt = _CT[acc["componentType"]]
    if "bufferView" not in acc:
        return np.zeros((n, ncomp), dt)
    bv = gltf["bufferViews"][acc["bufferView"]]
    buf = buffers[bv.get("buffer", 0)]
    base = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = bv.get("byteStride") or (ncomp * np.dtype(dt).itemsize)
    itemsize = ncomp * np.dtype(dt).itemsize
    if stride == itemsize:
        a = np.frombuffer(buf, dtype=dt, count=n * ncomp, offset=base)
        return a.reshape(n, ncomp)
    out = np.empty((n, ncomp), dt)
    for i in range(n):
        out[i] = np.frombuffer(buf, dtype=dt, count=ncomp, offset=base + i * stride)
    return out


def _node_matrix(node):
    if "matrix" in node:
        return np.array(node["matrix"], np.float64).reshape(4, 4).T  # glTF is column-major
    m = np.eye(4)
    if "scale" in node:
        m = np.diag(list(node["scale"]) + [1.0]) @ m
    if "rotation" in node:
        x, y, z, w = node["rotation"]
        r = np.array([
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 0],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 0],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), 0],
            [0, 0, 0, 1]], np.float64)
        m = r @ m
    if "translation" in node:
        t = np.eye(4)
        t[:3, 3] = node["translation"]
        m = t @ m
    return m


def collect_triangles(gltf, buffers):
    """Flatten the scene graph. Returns (V (n,3,3), colour (n,3), names list per tri)."""
    tri_v, tri_c, tri_n = [], [], []
    mats = gltf.get("materials", [])
    nodes = gltf.get("nodes", [])
    scene = gltf.get("scenes", [{}])[gltf.get("scene", 0)]

    def walk(ni, parent):
        node = nodes[ni]
        world = parent @ _node_matrix(node)
        if "mesh" in node:
            mesh = gltf["meshes"][node["mesh"]]
            name = node.get("name") or mesh.get("name") or f"node{ni}"
            for prim in mesh.get("primitives", []):
                if prim.get("mode", 4) != 4:
                    continue
                pos = read_accessor(gltf, buffers, prim["attributes"]["POSITION"])
                pos = pos.astype(np.float64)
                if "indices" in prim:
                    idx = read_accessor(gltf, buffers, prim["indices"]).ravel().astype(np.int64)
                else:
                    idx = np.arange(len(pos), dtype=np.int64)
                idx = idx[: (len(idx) // 3) * 3].reshape(-1, 3)
                h = np.concatenate([pos, np.ones((len(pos), 1))], 1)
                wp = (world @ h.T).T[:, :3]
                col = (0.7, 0.7, 0.72)
                mi = prim.get("material")
                if mi is not None and mi < len(mats):
                    pbr = mats[mi].get("pbrMetallicRoughness", {})
                    bc = pbr.get("baseColorFactor")
                    if bc:
                        col = tuple(bc[:3])
                tri_v.append(wp[idx])
                tri_c.append(np.tile(np.array(col, np.float64), (len(idx), 1)))
                tri_n.append((name, len(idx)))
        for ch in node.get("children", []):
            walk(ch, world)

    for ni in scene.get("nodes", range(len(nodes))):
        walk(ni, np.eye(4))
    if not tri_v:
        raise ValueError("no triangles found in GLB")
    V = np.concatenate(tri_v, 0)
    C = np.concatenate(tri_c, 0)
    names = []
    for nm, k in tri_n:
        names.extend([nm] * k)
    return V, C, names


# --------------------------------------------------------------------------------------
# software rasteriser
# --------------------------------------------------------------------------------------

def camera(az_deg, el_deg=None):
    """World->camera rotation. Camera looks along -Z_cam; screen right=+X, up=+Y.

    az_deg may instead be a 3x3 array, used directly (rows = right, up, toward camera).
    """
    if el_deg is None:
        return np.asarray(az_deg, np.float64)
    az, el = math.radians(az_deg), math.radians(el_deg)
    d = np.array([math.sin(az) * math.cos(el), math.sin(el), math.cos(az) * math.cos(el)])
    d /= np.linalg.norm(d)
    up = np.array([0.0, 1.0, 0.0])
    if abs(d @ up) > 0.999:
        up = np.array([0.0, 0.0, 1.0])
    right = np.cross(up, d)
    right /= np.linalg.norm(right)
    camup = np.cross(d, right)
    return np.stack([right, camup, d])


def linear_to_srgb(c):
    """glTF colours are linear; displays are sRGB. IEC 61966-2-1 transfer function."""
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1.0 / 2.4) - 0.055)


LIGHT = np.array([-0.35, 0.68, 0.64])
LIGHT = LIGHT / np.linalg.norm(LIGHT)
LIGHT2 = np.array([0.6, 0.25, 0.4])
LIGHT2 = LIGHT2 / np.linalg.norm(LIGHT2)


def rasterise(V, C, R, W, H, margin=0.88, bg=(247, 248, 250)):
    """Z-buffered flat-shaded render. Returns (image array, projector fn, scale)."""
    P = V.reshape(-1, 3) @ R.T
    mn, mx = P.min(0), P.max(0)
    span_x, span_y = max(mx[0] - mn[0], 1e-6), max(mx[1] - mn[1], 1e-6)
    scale = margin * min(W / span_x, H / span_y)
    cx, cy = (mn[0] + mx[0]) / 2.0, (mn[1] + mx[1]) / 2.0

    def project(pw):
        q = np.atleast_2d(np.asarray(pw, np.float64)) @ R.T
        sx = W / 2.0 + (q[:, 0] - cx) * scale
        sy = H / 2.0 - (q[:, 1] - cy) * scale
        return np.stack([sx, sy, q[:, 2]], 1)

    p = P.reshape(-1, 3, 3)
    sx = W / 2.0 + (p[:, :, 0] - cx) * scale
    sy = H / 2.0 - (p[:, :, 1] - cy) * scale
    sz = p[:, :, 2]

    e1 = p[:, 1] - p[:, 0]
    e2 = p[:, 2] - p[:, 0]
    nrm = np.cross(e1, e2)
    ln = np.linalg.norm(nrm, axis=1)
    keep = ln > 1e-12
    nrm[keep] /= ln[keep][:, None]
    # world-space normal for lighting (R is orthonormal so transpose is the inverse)
    nw = nrm @ R
    diff = np.abs(nw @ LIGHT)
    diff2 = np.abs(nw @ LIGHT2)
    shade = 0.30 + 0.56 * diff + 0.18 * diff2
    shade = np.clip(shade, 0.0, 1.25)
    # glTF baseColorFactor is LINEAR light (spec 3.9.2); shade in linear, then encode
    # to sRGB for display, otherwise every surface comes out roughly 2 stops too dark.
    rgb = linear_to_srgb(np.clip(C * shade[:, None], 0.0, 1.0)) * 255.0

    img = np.empty((H, W, 3), np.float32)
    img[:] = bg
    zbuf = np.full((H, W), -np.inf, np.float32)

    # back-to-front ordering is not needed (z-buffer), but near-first lets us skip
    # fully-occluded triangles cheaply on big models
    order = np.argsort(-sz.mean(1))
    xi = np.arange(W)
    yi = np.arange(H)

    for t in order:
        if not keep[t]:
            continue
        ax, bx, cxx = sx[t]
        ay, by, cyy = sy[t]
        x0 = int(max(0, math.floor(min(ax, bx, cxx))))
        x1 = int(min(W - 1, math.ceil(max(ax, bx, cxx))))
        y0 = int(max(0, math.floor(min(ay, by, cyy))))
        y1 = int(min(H - 1, math.ceil(max(ay, by, cyy))))
        if x1 < x0 or y1 < y0:
            continue
        area = (bx - ax) * (cyy - ay) - (cxx - ax) * (by - ay)
        if abs(area) < 1e-9:
            continue
        gx = xi[x0:x1 + 1][None, :] + 0.5
        gy = yi[y0:y1 + 1][:, None] + 0.5
        # u = weight of vertex B, v = weight of vertex C (vertex A gets 1-u-v)
        v = ((bx - ax) * (gy - ay) - (gx - ax) * (by - ay)) / area
        u = ((gx - ax) * (cyy - ay) - (cxx - ax) * (gy - ay)) / area
        inside = (u >= -1e-9) & (v >= -1e-9) & (u + v <= 1 + 1e-9)
        if not inside.any():
            continue
        z = sz[t, 0] + u * (sz[t, 1] - sz[t, 0]) + v * (sz[t, 2] - sz[t, 0])
        sub = zbuf[y0:y1 + 1, x0:x1 + 1]
        win = inside & (z > sub)
        if not win.any():
            continue
        sub[win] = z[win].astype(np.float32)
        img[y0:y1 + 1, x0:x1 + 1][win] = rgb[t]

    return img, project, scale


# --------------------------------------------------------------------------------------
# annotation
# --------------------------------------------------------------------------------------

CALLOUTS = [
    ("prop_front_right_blade1", "propeller 700 mm dia"),
    ("motor_front_left", "brushless motor"),
    ("fold_joint_rear_right", "folding arm joint"),
    ("arm_rear_left", "carbon arm tube"),
    ("spray_tank_30L_shell", "30 L spray tank"),
    ("tank_filler_cap", "filler cap (station fills here)"),
    ("spray_boom", "spray boom 1200 mm"),
    ("nozzle_body_1", "nozzle"),
    ("camera_lens", "gimbal camera"),
    ("skid_right", "landing skid"),
    ("gnss_puck_right", "GNSS mast"),
    ("spray_pump", "spray pump"),
]


def part_index(names):
    """name -> array of triangle indices."""
    idx = {}
    for i, nm in enumerate(names):
        idx.setdefault(nm, []).append(i)
    return {k: np.asarray(v) for k, v in idx.items()}


def part_anchors(V, pidx, R):
    """For each part, the vertex nearest the camera -- almost always a visible point,
    unlike the centroid, which for a hollow tank sits inside the body."""
    out = {}
    for nm, tris in pidx.items():
        pts = V[tris].reshape(-1, 3)
        depth = pts @ R[2]
        out[nm] = pts[int(np.argmax(depth))]
    return out


def draw_annotations(d, project, W, H, cents, title, subtitle, scale, bb, labels=True):
    f_title = _font(30)
    f_sub = _font(19)
    f_lab = _font(17)
    f_small = _font(15)

    d.rectangle([0, 0, W - 1, 56], fill=(28, 32, 38))
    d.text((18, 12), title, fill=(255, 255, 255), font=f_title)
    tw = d.textlength(subtitle, font=f_sub)
    d.text((W - tw - 18, 20), subtitle, fill=(170, 200, 230), font=f_sub)

    if labels:
        # resolve each callout to an anchor point on screen
        anchors = []
        for key, text in CALLOUTS:
            match = (key if key in cents else
                     next((k for k in cents if k.endswith("_" + key) or key in k), None))
            if match is None:
                continue
            sp = project(cents[match])[0]
            x, y = float(sp[0]), float(sp[1])
            if 0 <= x < W and 0 <= y < H:
                anchors.append((x, y, text))

        # split into a left and a right column, then stack each without overlap
        mid = W / 2.0
        cols = {"L": [], "R": []}
        for x, y, text in anchors:
            cols["L" if x < mid else "R"].append((x, y, text))
        row_h, top_pad, bot_pad = 36, 80, 50
        for side, items in cols.items():
            items.sort(key=lambda t: t[1])
            n = len(items)
            if not n:
                continue
            avail = H - top_pad - bot_pad
            step = min(row_h, avail / max(n, 1))
            # centre the stack on the mean anchor height, then clamp into the frame
            want = sum(i[1] for i in items) / n
            y0 = min(max(want - step * (n - 1) / 2.0, top_pad), H - bot_pad - step * (n - 1))
            lx = 128 if side == "L" else W - 128
            for k, (x, y, text) in enumerate(items):
                ly = y0 + k * step
                tw = d.textlength(text, font=f_lab)
                bw = tw + 14
                bx0 = (lx - bw) if side == "L" else lx
                bx0 = min(max(bx0, 8), W - bw - 8)
                elbow = (bx0 + bw + 6) if side == "L" else (bx0 - 6)
                d.line([(x, y), (elbow, ly)], fill=(190, 55, 38), width=2)
                d.ellipse([x - 4, y - 4, x + 4, y + 4], fill=(190, 55, 38))
                d.rectangle([bx0, ly - 14, bx0 + bw, ly + 14],
                            fill=(255, 255, 255), outline=(190, 55, 38), width=2)
                d.text((bx0 + 7, ly - 10), text, fill=(20, 20, 24), font=f_lab)

    # scale bar
    bar_mm = 500.0
    L = bar_mm * scale
    bx, by = 24, H - 36
    d.line([(bx, by), (bx + L, by)], fill=(25, 25, 30), width=4)
    for xx in (bx, bx + L):
        d.line([(xx, by - 9), (xx, by + 9)], fill=(25, 25, 30), width=3)
    d.text((bx, by - 32), f"{bar_mm:.0f} mm", fill=(25, 25, 30), font=f_small)

    # bounding box readout
    txt = (f"bbox  X {bb[3] - bb[0]:.0f}   Y {bb[4] - bb[1]:.0f}   "
           f"Z {bb[5] - bb[2]:.0f}  mm")
    tw = d.textlength(txt, font=f_small)
    d.text((W - tw - 20, H - 32), txt, fill=(70, 74, 82), font=f_small)


# plan view fixed explicitly: screen right = +X (starboard), screen up = -Z (nose up),
# camera directly overhead. az/el would hit the gimbal-lock branch and mirror it.
_TOP = np.array([[1.0, 0.0, 0.0],
                 [0.0, 0.0, -1.0],
                 [0.0, 1.0, 0.0]])

VIEWS = {
    "front":    ((180.0, 0.0),  "FRONT  (looking at the nose, -Z)"),
    "side":     ((90.0, 0.0),   "RIGHT SIDE  (+X, nose to the right)"),
    "top":      ((_TOP, None),  "TOP  (plan, nose up, starboard right)"),
    "iso":      ((138.0, 26.0), "ISOMETRIC  front-right-above"),
    "iso_rear": ((320.0, 22.0), "ISOMETRIC  rear-left-above"),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--glb", required=True)
    ap.add_argument("--out", default="views")
    ap.add_argument("--prefix", default="")
    ap.add_argument("--title", default="HecTerra 30 L spray drone")
    ap.add_argument("--width", type=int, default=1600)
    ap.add_argument("--height", type=int, default=1100)
    ap.add_argument("--views", default="front,side,top,iso,iso_rear")
    ap.add_argument("--no-labels", action="store_true")
    a = ap.parse_args()

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    gltf, buffers = load_glb(Path(a.glb))
    V, C, names = collect_triangles(gltf, buffers)
    print(f"{a.glb}: glTF 2.0 OK, {len(gltf.get('meshes', []))} meshes, "
          f"{len(gltf.get('materials', []))} materials, {len(V)} triangles")
    flat = V.reshape(-1, 3)
    bb = list(flat.min(0)) + list(flat.max(0))
    print(f"  bbox mm  X {bb[3] - bb[0]:.1f}  Y {bb[4] - bb[1]:.1f}  Z {bb[5] - bb[2]:.1f}")
    pidx = part_index(names)

    for vn in a.views.split(","):
        vn = vn.strip()
        if vn not in VIEWS:
            print(f"  (unknown view {vn}, skipped)")
            continue
        (az, el), caption = VIEWS[vn]
        R = camera(az, el)
        cents = part_anchors(V, pidx, R)
        img, project, scale = rasterise(V, C, R, a.width, a.height)
        im = Image.fromarray(img.astype(np.uint8), "RGB")
        d = ImageDraw.Draw(im)
        draw_annotations(d, project, a.width, a.height, cents, a.title, caption,
                         scale, bb, labels=not a.no_labels)
        p = out / f"{a.prefix}{vn}.png"
        im.save(p)
        print(f"  wrote {p}  ({p.stat().st_size / 1024:.0f} kB)")


if __name__ == "__main__":
    main()
