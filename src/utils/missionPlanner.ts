/**
 * Boustrophedon spray-coverage planner and QGC WPL 110 mission writer.
 *
 * A TypeScript port of `common/coverage.py`, `common/geo.py`,
 * `common/transit.py` and `common/waypoints.py` from the autonomous-bot server
 * specification. Parameter names are deliberately identical to the Python
 * (`swath_width_m`, `overlap_pct`, `headland_m`, `spray_alt_m`,
 * `spray_speed_mps`, `transit_speed_mps`, `cruise_alt_m`, `climb_alt_m`) so the
 * operator web app and the server agree leg for leg.
 *
 * Two faults in the missions already stored for this customer, which this
 * generator must NOT reproduce:
 *
 *   1. Their `polygon_spray_*.waypoints` fly the working legs at 100 m relative
 *      altitude while `base_to_field_*` transits at 2 m — exactly backwards. A
 *      spray pass belongs at `drone_rules.spray_altitude_m` (3 m) and the
 *      transit at `drone_rules.transit_altitude_m` (30 m).
 *   2. Not one stored mission contains a DO_SPRAYER (216) item, so the pump is
 *      never commanded on. `buildSprayMission` brackets every working leg with
 *      216 p1=1 / p1=0, so the sprayer runs on the legs and is off in the turns.
 *
 * `checkMissionText` re-tests any mission text for both faults, and the Field
 * Verification page shows the verdict before an operator saves anything.
 */

/* =======================================================================
 * geo — WGS84 local tangent plane (port of common/geo.py)
 * ===================================================================== */

export const M2_PER_ACRE = 4046.8564224          // exact, international acre
const WGS84_A = 6378137.0
const WGS84_E2 = 6.69437999014e-3

const rad = (d: number) => (d * Math.PI) / 180
const deg = (r: number) => (r * 180) / Math.PI

export type LatLon = [number, number]            // [lat, lon]
export type LatLonAlt = [number, number, number] // [lat, lon, alt]

function meridionalRadiusM(latDeg: number): number {
  const s = Math.sin(rad(latDeg))
  return (WGS84_A * (1 - WGS84_E2)) / Math.pow(1 - WGS84_E2 * s * s, 1.5)
}
function normalRadiusM(latDeg: number): number {
  const s = Math.sin(rad(latDeg))
  return WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s)
}

/** Project (lat, lon) to local metres about an origin. x = east, y = north. */
export function toLocalXY(lat: number, lon: number, oLat: number, oLon: number): [number, number] {
  const m = meridionalRadiusM(oLat)
  const n = normalRadiusM(oLat)
  return [n * Math.cos(rad(oLat)) * rad(lon - oLon), m * rad(lat - oLat)]
}

export function fromLocalXY(x: number, y: number, oLat: number, oLon: number): LatLon {
  const m = meridionalRadiusM(oLat)
  const n = normalRadiusM(oLat)
  const coslat = Math.cos(rad(oLat))
  const lat = oLat + deg(y / m)
  const lon = Math.abs(coslat) < 1e-12 ? oLon : oLon + deg(x / (n * coslat))
  return [lat, lon]
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = (meridionalRadiusM((lat1 + lat2) / 2) + normalRadiusM((lat1 + lat2) / 2)) / 2
  const dLat = rad(lat2 - lat1)
  const dLon = rad(lon2 - lon1)
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)))
}

export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLon = rad(lon2 - lon1)
  const y = Math.sin(dLon) * Math.cos(rad(lat2))
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) -
    Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(dLon)
  return (deg(Math.atan2(y, x)) + 360) % 360
}

export function destinationPoint(lat: number, lon: number, bearing: number, distM: number): LatLon {
  const [x, y] = [distM * Math.sin(rad(bearing)), distM * Math.cos(rad(bearing))]
  return fromLocalXY(x, y, lat, lon)
}

/** Normalise a ring: numbers only, closing vertex dropped. */
export function ring(coords: Array<LatLon | { lat: number; lng: number }>): LatLon[] {
  const pts: LatLon[] = coords.map((c) =>
    Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [Number(c.lat), Number(c.lng)])
  if (pts.length >= 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) {
    pts.pop()
  }
  return pts.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
}

export function polygonCentroid(pts: LatLon[]): LatLon {
  if (!pts.length) return [0, 0]
  const lat = pts.reduce((s, p) => s + p[0], 0) / pts.length
  const lon = pts.reduce((s, p) => s + p[1], 0) / pts.length
  return [lat, lon]
}

export function polygonAreaM2(pts: LatLon[]): number {
  if (pts.length < 3) return 0
  const o = polygonCentroid(pts)
  const xy = pts.map((p) => toLocalXY(p[0], p[1], o[0], o[1]))
  let a = 0
  for (let i = 0; i < xy.length; i++) {
    const [x1, y1] = xy[i]
    const [x2, y2] = xy[(i + 1) % xy.length]
    a += x1 * y2 - x2 * y1
  }
  return Math.abs(a) / 2
}

export const m2ToAcres = (m2: number) => m2 / M2_PER_ACRE
export const acresToM2 = (ac: number) => ac * M2_PER_ACRE

/** Acres per circle of this radius, and back — the coverage-disc arithmetic. */
export const radiusForAcres = (acres: number) => Math.sqrt((acres * M2_PER_ACRE) / Math.PI)

/* =======================================================================
 * coverage — boustrophedon passes (port of common/coverage.py)
 * ===================================================================== */

export interface CoveragePass {
  index: number
  points: LatLon[]
  length_m: number
  row: number
}

export interface CoveragePlan {
  passes: CoveragePass[]
  waypoints: LatLon[]
  angle_deg: number
  swath_width_m: number
  spacing_m: number
  overlap_pct: number
  headland_m: number
  boundary: LatLon[]
  /** Boundary after the headland inset — what the passes were cut from. */
  worked_boundary: LatLon[]
  working_length_m: number
  total_length_m: number
  turn_length_m: number
  field_area_m2: number
  field_area_acres: number
  warnings: string[]
}

type XY = [number, number]

const rot = (x: number, y: number, c: number, s: number): XY => [x * c - y * s, x * s + y * c]

function signedArea(p: XY[]): number {
  let a = 0
  for (let i = 0; i < p.length; i++) {
    const [x1, y1] = p[i]
    const [x2, y2] = p[(i + 1) % p.length]
    a += x1 * y2 - x2 * y1
  }
  return a / 2
}

/** Miter inward offset — the TS stand-in for shapely `buffer(-d, join_style=2)`.
 *  Returns null when the inset eats the polygon (headland too large). */
function insetPolygon(poly: XY[], d: number): XY[] | null {
  if (d <= 0) return poly
  const ccw = signedArea(poly) > 0
  const p = ccw ? poly : poly.slice().reverse()
  const n = p.length
  if (n < 3) return null

  // Each edge becomes a line pushed inward by d; new vertices are the
  // intersections of consecutive pushed lines.
  const lines: Array<{ px: number; py: number; dx: number; dy: number }> = []
  for (let i = 0; i < n; i++) {
    const [x1, y1] = p[i]
    const [x2, y2] = p[(i + 1) % n]
    const ex = x2 - x1, ey = y2 - y1
    const len = Math.hypot(ex, ey)
    if (len < 1e-9) continue
    const ux = ex / len, uy = ey / len
    // interior is to the LEFT of travel for a CCW ring
    const nx = -uy, ny = ux
    lines.push({ px: x1 + nx * d, py: y1 + ny * d, dx: ux, dy: uy })
  }
  if (lines.length < 3) return null

  const out: XY[] = []
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i]
    const b = lines[(i + 1) % lines.length]
    const den = a.dx * b.dy - a.dy * b.dx
    if (Math.abs(den) < 1e-9) { out.push([b.px, b.py]); continue }  // collinear
    const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / den
    out.push([a.px + a.dx * t, a.py + a.dy * t])
  }

  const areaBefore = Math.abs(signedArea(p))
  const areaAfter = signedArea(out)
  if (areaAfter <= 0 || areaAfter > areaBefore) return null
  // A miter offset silently turns inside out once d exceeds half the narrow
  // dimension (the rectangle 160x90 inset by 100 comes back as a valid-looking
  // 40x110 rectangle outside the field). Every inset vertex must still sit
  // inside the original ring.
  if (!out.every((v) => pointInPolygon(v, p))) return null
  return ccw ? out : out.slice().reverse()
}

function pointInPolygon(pt: XY, poly: XY[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if ((yi > pt[1]) !== (yj > pt[1]) &&
        pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function distPointSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax, vy = by - ay
  const len2 = vx * vx + vy * vy
  const t = len2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2))
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy))
}

/** Shortest distance from a point to a closed ring's edges. */
function distToRing(pt: XY, poly: XY[]): number {
  let best = Infinity
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i]
    const [bx, by] = poly[(i + 1) % poly.length]
    const d = distPointSegment(pt[0], pt[1], ax, ay, bx, by)
    if (d < best) best = d
  }
  return best
}

/** Trim a row span so every remaining point is at least `d` metres from the
 *  field boundary — the exact erosion by a disc of radius d, which is what a
 *  headland means: the drone turns outside the crop. Returns null if no part of
 *  the span clears the headland. */
function trimSpanToHeadland(
  y: number, x0: number, x1: number, ringXY: XY[], d: number,
): [number, number] | null {
  if (d <= 0) return [x0, x1]
  const ok = (x: number) => distToRing([x, y], ringXY) >= d - 1e-9
  const mid = 0.5 * (x0 + x1)
  if (!ok(mid)) {
    // nothing in the middle clears it; a concave row could still clear near an
    // end, but on real field shapes that means the row is not workable.
    return null
  }
  const edge = (from: number, to: number): number => {
    // from fails, to passes → bisect for the crossing
    let lo = from, hi = to
    for (let i = 0; i < 40; i++) {
      const m = 0.5 * (lo + hi)
      if (ok(m)) hi = m; else lo = m
    }
    return hi
  }
  const a = ok(x0) ? x0 : edge(x0, mid)
  const b = ok(x1) ? x1 : edge(x1, mid)
  return b - a > 1e-6 ? [a, b] : null
}

/** Where the horizontal line y = yy enters and leaves a simple polygon.
 *  Even-odd scanline: crossings sorted, then paired. Handles concave rings,
 *  which is what a hand-drawn field boundary usually is. */
function rowSpans(poly: XY[], yy: number): Array<[number, number]> {
  const xs: number[] = []
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i]
    const [x2, y2] = poly[(i + 1) % poly.length]
    if ((y1 <= yy && y2 > yy) || (y2 <= yy && y1 > yy)) {
      xs.push(x1 + ((yy - y1) / (y2 - y1)) * (x2 - x1))
    }
  }
  xs.sort((a, b) => a - b)
  const spans: Array<[number, number]> = []
  for (let i = 0; i + 1 < xs.length; i += 2) {
    if (xs[i + 1] - xs[i] > 1e-6) spans.push([xs[i], xs[i + 1]])
  }
  return spans
}

/** Y offsets of the slice lines, spreading the leftover as extra overlap
 *  instead of leaving an uncovered strip at one edge. */
function rowPositions(ymin: number, ymax: number, swath: number, spacing: number): number[] {
  const span = ymax - ymin
  if (span <= swath || span <= 0) return [0.5 * (ymin + ymax)]
  let n = Math.ceil((span - swath) / spacing - 1e-6) + 1
  n = Math.max(2, n)
  const step = (span - swath) / (n - 1)
  return Array.from({ length: n }, (_, i) => ymin + 0.5 * swath + i * step)
}

function planAtAngle(
  poly: XY[], origin: LatLon, angleDeg: number,
  swath: number, spacing: number, overshoot: number,
  fieldRing: XY[] = poly, headland = 0,
): Array<{ points: LatLon[]; length_m: number; row: number }> {
  const alpha = rad(angleDeg - 90)
  const c = Math.cos(alpha), s = Math.sin(alpha)
  const ci = Math.cos(-alpha), si = Math.sin(-alpha)

  const rotated = poly.map(([x, y]) => rot(x, y, c, s))
  // Rotation is rigid, so the headland distance test can be done in this frame.
  const rotRing = headland > 0 ? fieldRing.map(([x, y]) => rot(x, y, c, s)) : rotated
  const ys = rotated.map((p) => p[1])
  const ymin = Math.min(...ys), ymax = Math.max(...ys)

  type Seg = { row: number; a: XY; b: XY }
  const rows: Array<{ row: number; segs: Seg[] }> = []
  rowPositions(ymin, ymax, swath, spacing).forEach((y, rowIdx) => {
    const spans = rowSpans(rotated, y)
    if (!spans.length) return
    const segs: Seg[] = spans
      .map(([x0, x1]) => headland > 0 ? trimSpanToHeadland(y, x0, x1, rotRing, headland) : [x0, x1])
      .filter((sp): sp is [number, number] => sp !== null)
      .map(([x0, x1]): Seg => ({
        row: rowIdx,
        a: [x0 - overshoot, y],
        b: [x1 + overshoot, y],
      }))
      .sort((p, q) => p.a[0] - q.a[0])
    if (!segs.length) return
    rows.push({ row: rowIdx, segs })
  })
  if (!rows.length) return []

  // serpentine: enter each row from whichever end is nearer the last exit
  const ordered: Seg[] = []
  let cursor: XY | null = null
  for (const { segs } of rows) {
    let forward = true
    if (cursor) {
      const fwd = segs[0].a, bwd = segs[segs.length - 1].b
      forward = Math.hypot(fwd[0] - cursor[0], fwd[1] - cursor[1]) <=
                Math.hypot(bwd[0] - cursor[0], bwd[1] - cursor[1])
    }
    const seq = forward
      ? segs
      : segs.slice().reverse().map((g): Seg => ({ row: g.row, a: g.b, b: g.a }))
    for (const g of seq) ordered.push(g)
    cursor = ordered[ordered.length - 1].b
  }

  return ordered.map((g) => {
    const a = rot(g.a[0], g.a[1], ci, si)
    const b = rot(g.b[0], g.b[1], ci, si)
    return {
      points: [fromLocalXY(a[0], a[1], origin[0], origin[1]),
               fromLocalXY(b[0], b[1], origin[0], origin[1])] as LatLon[],
      length_m: Math.hypot(b[0] - a[0], b[1] - a[1]),
      row: g.row,
    }
  })
}

function routeCost(
  passes: Array<{ points: LatLon[]; length_m: number }>, origin: LatLon,
): number {
  if (!passes.length) return Infinity
  let total = passes.reduce((s, p) => s + p.length_m, 0)
  for (let i = 1; i < passes.length; i++) {
    const prev = passes[i - 1].points[passes[i - 1].points.length - 1]
    const cur = passes[i].points[0]
    const a = toLocalXY(prev[0], prev[1], origin[0], origin[1])
    const b = toLocalXY(cur[0], cur[1], origin[0], origin[1])
    total += Math.hypot(b[0] - a[0], b[1] - a[1])
  }
  return total
}

export interface CoverageOptions {
  swath_width_m: number
  /** 0..<100; row spacing is swath * (1 - overlap/100). */
  overlap_pct?: number
  /** Compass bearing of the rows, or null/undefined to optimise 0..175 by 5°. */
  angle_deg?: number | null
  headland_m?: number
  overshoot_m?: number
  angle_step_deg?: number
}

export function planCoverage(
  boundary: Array<LatLon | { lat: number; lng: number }>,
  opts: CoverageOptions,
): CoveragePlan {
  const {
    swath_width_m, overlap_pct = 0, angle_deg = null,
    headland_m = 0, overshoot_m = 0, angle_step_deg = 5,
  } = opts
  const warnings: string[] = []
  if (!(swath_width_m > 0)) throw new Error(`swath_width_m must be > 0, got ${swath_width_m}`)
  if (!(overlap_pct >= 0 && overlap_pct < 100)) throw new Error(`overlap_pct must be in [0, 100), got ${overlap_pct}`)
  if (headland_m < 0) throw new Error(`headland_m must be >= 0, got ${headland_m}`)

  const spacing = swath_width_m * (1 - overlap_pct / 100)
  const r = ring(boundary)
  const empty = (angle: number): CoveragePlan => ({
    passes: [], waypoints: [], angle_deg: angle, swath_width_m, spacing_m: spacing,
    overlap_pct, headland_m, boundary: r, worked_boundary: [],
    working_length_m: 0, total_length_m: 0, turn_length_m: 0,
    field_area_m2: polygonAreaM2(r), field_area_acres: m2ToAcres(polygonAreaM2(r)), warnings,
  })

  if (r.length < 3) { warnings.push('The stored boundary has fewer than three points, so no path can be planned.'); return empty(0) }

  const origin = polygonCentroid(r)
  const polyXY: XY[] = r.map((p) => toLocalXY(p[0], p[1], origin[0], origin[1]))
  const fieldAreaM2 = polygonAreaM2(r)

  // The miter inset only sets the row positions and is drawn as the "worked
  // area" outline; the exact headland is enforced per span by distance, so a
  // reflex corner or an over-large headland cannot sneak a pass into the margin.
  const inset = headland_m > 0 ? insetPolygon(polyXY, headland_m) : polyXY
  const work: XY[] = inset ?? polyXY
  const workedBoundary = inset ? inset.map(([x, y]) => fromLocalXY(x, y, origin[0], origin[1])) : []

  let chosenAngle: number
  let raw: Array<{ points: LatLon[]; length_m: number; row: number }>
  if (angle_deg == null) {
    let bestAngle = 0, best: typeof raw = [], bestCost = Infinity
    for (let a = 0; a < 180 - 1e-9; a += angle_step_deg) {
      const cand = planAtAngle(work, origin, a, swath_width_m, spacing, overshoot_m, polyXY, headland_m)
      const cost = routeCost(cand, origin)
      if (cand.length && (cost < bestCost - 1e-6 ||
          (Math.abs(cost - bestCost) <= 1e-6 && cand.length < best.length))) {
        bestAngle = a; best = cand; bestCost = cost
      }
    }
    chosenAngle = bestAngle; raw = best
  } else {
    chosenAngle = ((angle_deg % 180) + 180) % 180
    raw = planAtAngle(work, origin, chosenAngle, swath_width_m, spacing, overshoot_m, polyXY, headland_m)
  }

  if (!raw.length) {
    warnings.push(headland_m > 0
      ? `No spray pass fits: a ${headland_m} m headland leaves nothing inside this boundary at a ${swath_width_m} m swath. Reduce the headland.`
      : `No spray pass fits inside this boundary at a ${swath_width_m} m swath.`)
    return empty(chosenAngle)
  }

  const passes: CoveragePass[] = raw.map((p, i) => ({ index: i, points: p.points, length_m: p.length_m, row: p.row }))
  const waypoints: LatLon[] = passes.flatMap((p) => p.points)
  const workingLength = passes.reduce((s, p) => s + p.length_m, 0)
  const totalLength = routeCost(raw, origin)

  return {
    passes, waypoints, angle_deg: chosenAngle, swath_width_m, spacing_m: spacing,
    overlap_pct, headland_m, boundary: r, worked_boundary: workedBoundary,
    working_length_m: workingLength,
    total_length_m: totalLength,
    turn_length_m: totalLength - workingLength,
    field_area_m2: fieldAreaM2,
    field_area_acres: m2ToAcres(fieldAreaM2),
    warnings,
  }
}

/* =======================================================================
 * transit — base ↔ field route (port of common/transit.py)
 * ===================================================================== */

export function planTransit(
  base_lat: number, base_lon: number,
  field_entry_lat: number, field_entry_lon: number,
  cruise_alt_m: number, climb_alt_m: number, max_leg_m: number | null = null,
): LatLonAlt[] {
  if (!(climb_alt_m > 0)) throw new Error(`climb_alt_m must be > 0, got ${climb_alt_m}`)
  if (cruise_alt_m < climb_alt_m) {
    throw new Error(`cruise_alt_m (${cruise_alt_m}) must be >= climb_alt_m (${climb_alt_m})`)
  }
  const path: LatLonAlt[] = [
    [base_lat, base_lon, climb_alt_m],
    [base_lat, base_lon, cruise_alt_m],
  ]
  const dist = haversineM(base_lat, base_lon, field_entry_lat, field_entry_lon)
  if (max_leg_m != null && max_leg_m > 0 && dist > max_leg_m) {
    const brg = bearingDeg(base_lat, base_lon, field_entry_lat, field_entry_lon)
    const n = Math.ceil(dist / max_leg_m)
    for (let i = 1; i < n; i++) {
      const [la, lo] = destinationPoint(base_lat, base_lon, brg, (dist * i) / n)
      path.push([la, lo, cruise_alt_m])
    }
  }
  path.push([field_entry_lat, field_entry_lon, cruise_alt_m])
  if (cruise_alt_m !== climb_alt_m) path.push([field_entry_lat, field_entry_lon, climb_alt_m])
  return path
}

export function reverseTransit(path: LatLonAlt[]): LatLonAlt[] {
  return path.slice().reverse()
}

export function pathLengthM(points: Array<LatLon | LatLonAlt>): number {
  let d = 0
  for (let i = 1; i < points.length; i++) {
    d += haversineM(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1])
  }
  return d
}

/* =======================================================================
 * waypoints — QGC WPL 110 (port of common/waypoints.py)
 * ===================================================================== */

export const WPL_HEADER = 'QGC WPL 110'

export const NAV_WAYPOINT = 16
export const NAV_RETURN_TO_LAUNCH = 20
export const NAV_LAND = 21
export const NAV_TAKEOFF = 22
export const DO_CHANGE_SPEED = 178
export const DO_SET_SERVO = 183
/** 216 is MAV_CMD_DO_SPRAYER in the ArduPilot dialect specifically. */
export const DO_SPRAYER = 216

export const FRAME_GLOBAL = 0
export const FRAME_GLOBAL_RELATIVE_ALT = 3

export const SPEED_TYPE_GROUNDSPEED = 1

export interface Waypoint {
  seq: number
  current: number
  frame: number
  command: number
  p1: number; p2: number; p3: number; p4: number
  lat: number; lon: number; alt: number
  autocontinue: number
}

const DP_PARAM = 8
const DP_COORD = 8
const DP_ALT = 6
const DP_HOME_COORD = 7

function wp(partial: Partial<Waypoint> & { command: number }): Waypoint {
  return {
    seq: 0, current: 0, frame: FRAME_GLOBAL_RELATIVE_ALT,
    p1: 0, p2: 0, p3: 0, p4: 0, lat: 0, lon: 0, alt: 0, autocontinue: 1,
    ...partial,
  }
}

function homeItem(home: LatLon, homeAltM = 0): Waypoint {
  // Mission Planner writes the home row with frame 0, current 1 and bare
  // integer params — match it byte for byte.
  return wp({ command: NAV_WAYPOINT, current: 1, frame: FRAME_GLOBAL, lat: home[0], lon: home[1], alt: homeAltM })
}

function speedItem(speedMps: number, frame: number): Waypoint {
  return wp({ command: DO_CHANGE_SPEED, frame, p1: SPEED_TYPE_GROUNDSPEED, p2: speedMps })
}

function sprayerItem(on: boolean, frame: number): Waypoint {
  return wp({ command: DO_SPRAYER, frame, p1: on ? 1 : 0 })
}

function servoItem(channel: number, pwm: number, frame: number): Waypoint {
  return wp({ command: DO_SET_SERVO, frame, p1: channel, p2: pwm })
}

function navItem(lat: number, lon: number, alt: number, frame: number, acceptRadiusM: number): Waypoint {
  return wp({ command: NAV_WAYPOINT, frame, p2: acceptRadiusM, lat, lon, alt })
}

function finalItem(final: 'rtl' | 'land' | null, home: LatLon, frame: number, landAltM: number): Waypoint | null {
  if (final === 'rtl') return wp({ command: NAV_RETURN_TO_LAUNCH, frame })
  if (final === 'land') return wp({ command: NAV_LAND, frame, lat: home[0], lon: home[1], alt: landAltM })
  return null
}

export class MissionFile {
  items: Waypoint[] = []

  add(w: Waypoint): this { this.items.push(w); return this }

  renumber(): this { this.items.forEach((w, i) => { w.seq = i }); return this }

  get length(): number { return this.items.length }

  /** Number of DO_SPRAYER on/off pairs — a spray mission with 0 is broken. */
  spraySegments(): number {
    let open = 0, pairs = 0
    for (const w of this.items) {
      if (w.command !== DO_SPRAYER) continue
      if (w.p1 >= 1) open += 1
      else if (open > 0) { open -= 1; pairs += 1 }
    }
    return pairs
  }

  toText(): string {
    const fmt = (v: number, dp: number) => {
      const s = v.toFixed(dp)
      return s === '-0.' + '0'.repeat(dp) ? (0).toFixed(dp) : s
    }
    const lines = [WPL_HEADER]
    for (const w of this.items) {
      const isHome = w.seq === 0 && w.current === 1 && w.frame === FRAME_GLOBAL
      const cols = isHome
        ? [w.seq, w.current, w.frame, w.command,
           String(Math.round(w.p1)), String(Math.round(w.p2)), String(Math.round(w.p3)), String(Math.round(w.p4)),
           fmt(w.lat, DP_HOME_COORD), fmt(w.lon, DP_HOME_COORD), fmt(w.alt, DP_ALT), w.autocontinue]
        : [w.seq, w.current, w.frame, w.command,
           fmt(w.p1, DP_PARAM), fmt(w.p2, DP_PARAM), fmt(w.p3, DP_PARAM), fmt(w.p4, DP_PARAM),
           fmt(w.lat, DP_COORD), fmt(w.lon, DP_COORD), fmt(w.alt, DP_ALT), w.autocontinue]
      lines.push(cols.join('\t'))
    }
    return lines.join('\n') + '\n'
  }
}

export interface TransitMissionOptions {
  takeoff_alt_m?: number | null
  speed_mps?: number | null
  home_alt_m?: number
  frame?: number
  accept_radius_m?: number
  final?: 'rtl' | 'land' | null
  land_alt_m?: number
}

export function buildTransitMission(
  home: LatLon, transit_path: LatLonAlt[], o: TransitMissionOptions = {},
): MissionFile {
  const {
    speed_mps = null, home_alt_m = 0, frame = FRAME_GLOBAL_RELATIVE_ALT,
    accept_radius_m = 2, final = null, land_alt_m = 0,
  } = o
  if (!transit_path.length) throw new Error('transit_path is empty')
  const takeoff = o.takeoff_alt_m ?? transit_path[0][2]
  if (!(takeoff > 0)) throw new Error(`takeoff_alt_m must be > 0, got ${takeoff}`)

  const m = new MissionFile()
  m.add(homeItem(home, home_alt_m))
  m.add(wp({ command: NAV_TAKEOFF, frame, alt: takeoff }))
  if (speed_mps != null) m.add(speedItem(speed_mps, frame))
  for (const p of transit_path) m.add(navItem(p[0], p[1], p[2] ?? takeoff, frame, accept_radius_m))
  const tail = finalItem(final, home, frame, land_alt_m)
  if (tail) m.add(tail)
  return m.renumber()
}

export interface SprayMissionOptions {
  approach_path?: LatLonAlt[] | null
  takeoff_alt_m?: number | null
  transit_speed_mps?: number | null
  home_alt_m?: number
  frame?: number
  accept_radius_m?: number
  sprayer_servo?: number | null
  servo_on_pwm?: number
  servo_off_pwm?: number
  final?: 'rtl' | 'land' | null
  land_alt_m?: number
}

/** Coverage spray mission: DO_CHANGE_SPEED first, then every working leg
 *  bracketed by DO_SPRAYER on / off, so the pump runs on the legs and is off
 *  through every turn. */
export function buildSprayMission(
  home: LatLon,
  passes: CoveragePass[] | LatLon[][],
  spray_alt_m: number,
  spray_speed_mps: number,
  o: SprayMissionOptions = {},
): MissionFile {
  const {
    approach_path = null, takeoff_alt_m = null, transit_speed_mps = null,
    home_alt_m = 0, frame = FRAME_GLOBAL_RELATIVE_ALT, accept_radius_m = 1,
    sprayer_servo = null, servo_on_pwm = 1900, servo_off_pwm = 1100,
    final = null, land_alt_m = 0,
  } = o
  if (!(spray_alt_m > 0)) throw new Error(`spray_alt_m must be > 0, got ${spray_alt_m}`)
  if (!(spray_speed_mps > 0)) throw new Error(`spray_speed_mps must be > 0, got ${spray_speed_mps}`)

  const legs: LatLon[][] = (passes as Array<CoveragePass | LatLon[]>).map((p) =>
    Array.isArray(p) ? p : p.points)
  if (!legs.length) throw new Error('a spray mission needs at least one working leg')

  const m = new MissionFile()
  m.add(homeItem(home, home_alt_m))
  if (takeoff_alt_m != null) {
    if (!(takeoff_alt_m > 0)) throw new Error(`takeoff_alt_m must be > 0, got ${takeoff_alt_m}`)
    m.add(wp({ command: NAV_TAKEOFF, frame, alt: takeoff_alt_m }))
  }
  m.add(speedItem(transit_speed_mps ?? spray_speed_mps, frame))

  if (approach_path && approach_path.length) {
    for (const p of approach_path) {
      m.add(navItem(p[0], p[1], p[2] ?? spray_alt_m, frame, Math.max(accept_radius_m, 2)))
    }
    if (transit_speed_mps != null) m.add(speedItem(spray_speed_mps, frame))
  }

  for (const leg of legs) {
    const first = leg[0]
    m.add(navItem(first[0], first[1], spray_alt_m, frame, accept_radius_m))   // arrive, sprayer still off
    if (sprayer_servo != null) m.add(servoItem(sprayer_servo, servo_on_pwm, frame))
    m.add(sprayerItem(true, frame))
    for (const q of leg.slice(1)) m.add(navItem(q[0], q[1], spray_alt_m, frame, accept_radius_m))
    m.add(sprayerItem(false, frame))                                          // off before the turn
    if (sprayer_servo != null) m.add(servoItem(sprayer_servo, servo_off_pwm, frame))
  }

  const tail = finalItem(final, home, frame, land_alt_m)
  if (tail) m.add(tail)
  return m.renumber()
}

export interface ReturnMissionOptions {
  speed_mps?: number | null
  cruise_alt_m?: number | null
  home_alt_m?: number
  frame?: number
  accept_radius_m?: number
  final?: 'rtl' | 'land' | null
  land_alt_m?: number
}

export function buildReturnMission(
  home: LatLon, return_path: LatLonAlt[], o: ReturnMissionOptions = {},
): MissionFile {
  const {
    speed_mps = null, home_alt_m = 0, frame = FRAME_GLOBAL_RELATIVE_ALT,
    accept_radius_m = 2, final = 'rtl', land_alt_m = 0,
  } = o
  if (!return_path.length) throw new Error('return_path is empty')
  const cruise = o.cruise_alt_m ?? return_path[0][2]
  if (cruise == null) throw new Error('return_path carries no altitude, so cruise_alt_m must be given')

  const m = new MissionFile()
  m.add(homeItem(home, home_alt_m))
  if (speed_mps != null) m.add(speedItem(speed_mps, frame))
  for (const p of return_path) m.add(navItem(p[0], p[1], p[2] ?? cruise, frame, accept_radius_m))
  const tail = finalItem(final, home, frame, land_alt_m)
  if (tail) m.add(tail)
  return m.renumber()
}

export type MissionKind = 'base_to_field' | 'field_to_base' | 'polygon_spray'
export const MISSION_KINDS: MissionKind[] = ['base_to_field', 'field_to_base', 'polygon_spray']

/** Object path inside the Supabase `missions` bucket:
 *  `field_<id>/<kind>_<unix_ts>.waypoints` — the naming already in the bucket. */
export function missionFilename(fieldId: number | string, kind: MissionKind, ts?: number): string {
  if (!MISSION_KINDS.includes(kind)) throw new Error(`kind must be one of ${MISSION_KINDS.join(', ')}`)
  return `field_${fieldId}/${kind}_${Math.floor(ts ?? Date.now() / 1000)}.waypoints`
}

/* =======================================================================
 * mission self-check — the two real defects, re-tested on the output
 * ===================================================================== */

export interface MissionCheck {
  ok: boolean
  sprayer_items: number
  spray_segments: number
  spray_alt_min: number | null
  spray_alt_max: number | null
  problems: string[]
  notes: string[]
}

/** Re-read a generated mission and prove it does not repeat the two faults
 *  found in the customer's stored files. */
export function checkSprayMission(
  m: MissionFile, expectedSprayAltM: number, transitAltM: number,
): MissionCheck {
  const problems: string[] = []
  const notes: string[] = []
  const sprayerItems = m.items.filter((w) => w.command === DO_SPRAYER)
  const segs = m.spraySegments()

  if (!sprayerItems.length) {
    problems.push('No DO_SPRAYER (216) command — the sprayer would never switch on. This is the fault in every stored mission.')
  } else {
    notes.push(`${sprayerItems.length} DO_SPRAYER (216) items forming ${segs} on/off bracket${segs === 1 ? '' : 's'}.`)
  }

  // Altitudes on the working legs — those between a sprayer-on and sprayer-off.
  const alts: number[] = []
  let spraying = false
  for (const w of m.items) {
    if (w.command === DO_SPRAYER) { spraying = w.p1 >= 1; continue }
    if (spraying && w.command === NAV_WAYPOINT) alts.push(w.alt)
  }
  const lo = alts.length ? Math.min(...alts) : null
  const hi = alts.length ? Math.max(...alts) : null

  if (hi != null && hi > transitAltM) {
    problems.push(`A spray leg is at ${hi.toFixed(1)} m, above the ${transitAltM.toFixed(0)} m transit altitude — spray must be the LOW altitude. The stored missions get this backwards (100 m spray, 2 m transit).`)
  }
  if (hi != null && Math.abs(hi - expectedSprayAltM) > 0.5) {
    problems.push(`Spray legs are at ${hi.toFixed(1)} m, not the ${expectedSprayAltM.toFixed(1)} m in drone_rules.spray_altitude_m.`)
  } else if (hi != null) {
    notes.push(`All ${alts.length} spray-leg waypoints at ${expectedSprayAltM.toFixed(1)} m relative (frame 3), below the ${transitAltM.toFixed(0)} m transit altitude.`)
  }

  return { ok: problems.length === 0, sprayer_items: sprayerItems.length, spray_segments: segs, spray_alt_min: lo, spray_alt_max: hi, problems, notes }
}

/* =======================================================================
 * job estimate
 * ===================================================================== */

export interface MissionEstimate {
  legs: number
  working_length_m: number
  turn_length_m: number
  transit_length_m: number
  spray_minutes: number
  transit_minutes: number
  total_minutes: number
  litres: number
  sorties: number
  area_acres: number
}

export function estimateMission(args: {
  plan: CoveragePlan
  transitOut: LatLonAlt[]
  spray_speed_mps: number
  transit_speed_mps: number
  spray_rate_l_per_acre: number
  tank_capacity_l: number
  area_acres: number
}): MissionEstimate {
  const { plan, transitOut, spray_speed_mps, transit_speed_mps, spray_rate_l_per_acre, tank_capacity_l, area_acres } = args
  const transitLen = pathLengthM(transitOut) * 2            // out and back
  const sprayMin = spray_speed_mps > 0 ? plan.total_length_m / spray_speed_mps / 60 : 0
  const transitMin = transit_speed_mps > 0 ? transitLen / transit_speed_mps / 60 : 0
  const litres = area_acres * spray_rate_l_per_acre
  const sorties = tank_capacity_l > 0 ? Math.max(1, Math.ceil(litres / tank_capacity_l)) : 1
  return {
    legs: plan.passes.length,
    working_length_m: plan.working_length_m,
    turn_length_m: plan.turn_length_m,
    transit_length_m: transitLen,
    spray_minutes: sprayMin,
    transit_minutes: transitMin * sorties,
    total_minutes: sprayMin + transitMin * sorties,
    litres,
    sorties,
    area_acres,
  }
}
