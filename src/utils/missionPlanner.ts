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
  /** Every sprayed leg in flying order: the edge loop pieces first (when
   *  `edge_pass`), then the rows. This is what the spray mission flies. */
  legs: LatLon[][]
  /** hops[i]: the move from legs[i] to legs[i+1] crosses a no-spray zone, so
   *  it is flown at the clearance height, not at spray height. */
  hops: boolean[]
  /** How many of `legs` are the edge loop. */
  edge_leg_count: number
  /** Metres sprayed on the edge loop. */
  edge_length_m: number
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

/* ------------------------------------------------- no-spray zones */

/** A no-spray zone in the local metric frame, with its safety buffer. */
interface ZoneXY { ring: XY[]; buffer: number }

/** A spray leg shorter than this is not worth switching the pump on for. */
const MIN_LEG_M = 1.0

/** The x-interval where the line y = yy passes within r of segment a-b
 *  (a capsule: convex, so one interval), or null. */
function capsuleSpan(a: XY, b: XY, r: number, yy: number): [number, number] | null {
  let lo = Infinity, hi = -Infinity
  for (const p of [a, b]) {
    const dy = yy - p[1]
    if (Math.abs(dy) <= r) {
      const h = Math.sqrt(r * r - dy * dy)
      lo = Math.min(lo, p[0] - h); hi = Math.max(hi, p[0] + h)
    }
  }
  const ex = b[0] - a[0], ey = b[1] - a[1]
  const len = Math.hypot(ex, ey)
  if (len > 1e-9) {
    const nx = -ey / len * r, ny = ex / len * r
    const rect: XY[] = [[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny]]
    for (const [x0, x1] of rowSpans(rect, yy)) { lo = Math.min(lo, x0); hi = Math.max(hi, x1) }
  }
  return hi > lo ? [lo, hi] : null
}

function mergeIntervals(iv: Array<[number, number]>): Array<[number, number]> {
  const s = iv.slice().sort((p, q) => p[0] - q[0])
  const out: Array<[number, number]> = []
  for (const [a, b] of s) {
    const last = out[out.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/** Where the line y = yy is inside any zone or within its buffer. */
function zoneIntervals(zones: ZoneXY[], yy: number): Array<[number, number]> {
  const iv: Array<[number, number]> = []
  for (const z of zones) {
    for (const sp of rowSpans(z.ring, yy)) iv.push(sp)
    if (z.buffer > 0) {
      for (let i = 0; i < z.ring.length; i++) {
        const c = capsuleSpan(z.ring[i], z.ring[(i + 1) % z.ring.length], z.buffer, yy)
        if (c) iv.push(c)
      }
    }
  }
  return mergeIntervals(iv)
}

function subtractIntervals(span: [number, number], cut: Array<[number, number]>): Array<[number, number]> {
  let pieces: Array<[number, number]> = [span]
  for (const [c0, c1] of cut) {
    const next: Array<[number, number]> = []
    for (const [a, b] of pieces) {
      if (c1 <= a || c0 >= b) { next.push([a, b]); continue }
      if (c0 > a) next.push([a, c0])
      if (c1 < b) next.push([c1, b])
    }
    pieces = next
  }
  return pieces
}

function inZone(pt: XY, zones: ZoneXY[]): boolean {
  return zones.some((z) => pointInPolygon(pt, z.ring) || (z.buffer > 0 && distToRing(pt, z.ring) <= z.buffer))
}

/** Does the straight move a -> b pass over a zone (or its buffer)? */
function crossesZone(a: XY, b: XY, zones: ZoneXY[]): boolean {
  if (!zones.length) return false
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5))
  for (let i = 0; i <= n; i++) {
    const t = i / n
    if (inZone([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], zones)) return true
  }
  return false
}

/** The edge loop: the field boundary pushed in by `offset`, sprayed once
 *  round, cut wherever it meets a no-spray zone. Starts at the corner nearest
 *  `start` (the base station), so the loop begins where the drone arrives. */
function edgeLoop(polyXY: XY[], offset: number, zones: ZoneXY[], start: XY | null): XY[][] {
  const ring0 = insetPolygon(polyXY, offset)
  if (!ring0 || ring0.length < 3) return []
  let k = 0
  if (start) {
    let best = Infinity
    ring0.forEach((p, i) => { const d = Math.hypot(p[0] - start[0], p[1] - start[1]); if (d < best) { best = d; k = i } })
  }
  const ring = [...ring0.slice(k), ...ring0.slice(0, k)]
  // Walk the loop in 0.5 m steps, marking corners, and split it wherever it
  // runs into a zone. Each piece keeps only its corners and its two ends.
  const samples: Array<{ p: XY; corner: boolean }> = []
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length]
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5))
    for (let j = 0; j < n; j++) {
      const t = j / n
      samples.push({ p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], corner: j === 0 })
    }
  }
  samples.push({ p: ring[0], corner: true })          // close the loop
  const legs: XY[][] = []
  let run: Array<{ p: XY; corner: boolean }> = []
  const flush = () => {
    if (run.length >= 2) {
      const kept = run.filter((e, i) => e.corner || i === 0 || i === run.length - 1).map((e) => e.p)
      let len = 0
      for (let i = 1; i < kept.length; i++) len += Math.hypot(kept[i][0] - kept[i - 1][0], kept[i][1] - kept[i - 1][1])
      if (len >= MIN_LEG_M) legs.push(kept)
    }
    run = []
  }
  let cutAtStart = false, cut = false
  samples.forEach((e, i) => {
    if (inZone(e.p, zones)) { cut = true; if (i === 0) cutAtStart = true; flush() }
    else run.push(e)
  })
  const endsAtClose = run.length > 0
  flush()
  // A loop cut somewhere in the middle: its last piece runs on into its first
  // piece through the start corner, so join them into one.
  if (cut && !cutAtStart && endsAtClose && legs.length >= 2) {
    const first = legs.shift()!
    const last = legs.pop()!
    legs.push([...last, ...first.slice(1)])
  }
  return legs
}

/** Miter OUTWARD offset (the inverse of insetPolygon): a zone's buffer
 *  outline, for drawing. */
function outsetPolygon(poly: XY[], d: number): XY[] {
  if (d <= 0 || poly.length < 3) return poly
  const ccw = signedArea(poly) > 0
  const p = ccw ? poly : poly.slice().reverse()
  const lines = p.map((p1, i) => {
    const p2 = p[(i + 1) % p.length]
    const ex = p2[0] - p1[0], ey = p2[1] - p1[1]
    const len = Math.hypot(ex, ey) || 1
    const ux = ex / len, uy = ey / len
    return { px: p1[0] + uy * d, py: p1[1] - ux * d, dx: ux, dy: uy }
  })
  return lines.map((a, i) => {
    const b = lines[(i + 1) % lines.length]
    const den = a.dx * b.dy - a.dy * b.dx
    if (Math.abs(den) < 1e-9) return [b.px, b.py] as XY
    const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / den
    return [a.px + a.dx * t, a.py + a.dy * t] as XY
  })
}

/** A zone's outline grown by its buffer, in lat/lon (for the map). */
export function zoneBufferOutline(points: LatLon[], buffer_m: number): LatLon[] {
  if (points.length < 3) return points
  const o = polygonCentroid(points)
  const xy = points.map((p) => toLocalXY(p[0], p[1], o[0], o[1]))
  return outsetPolygon(xy, buffer_m).map(([x, y]) => fromLocalXY(x, y, o[0], o[1]))
}

function planAtAngle(
  poly: XY[], origin: LatLon, angleDeg: number,
  swath: number, spacing: number, overshoot: number,
  fieldRing: XY[] = poly, headland = 0, zones: ZoneXY[] = [],
): Array<{ points: LatLon[]; length_m: number; row: number }> {
  const alpha = rad(angleDeg - 90)
  const c = Math.cos(alpha), s = Math.sin(alpha)
  const ci = Math.cos(-alpha), si = Math.sin(-alpha)

  const rotated = poly.map(([x, y]) => rot(x, y, c, s))
  // Rotation is rigid, so the headland distance test can be done in this frame.
  const rotRing = headland > 0 ? fieldRing.map(([x, y]) => rot(x, y, c, s)) : rotated
  const rotZones: ZoneXY[] = zones.map((z) => ({ ring: z.ring.map(([x, y]) => rot(x, y, c, s)), buffer: z.buffer }))
  const ys = rotated.map((p) => p[1])
  const ymin = Math.min(...ys), ymax = Math.max(...ys)

  type Seg = { row: number; a: XY; b: XY }
  const rows: Array<{ row: number; segs: Seg[] }> = []
  rowPositions(ymin, ymax, swath, spacing).forEach((y, rowIdx) => {
    const spans = rowSpans(rotated, y)
    if (!spans.length) return
    const blocked = rotZones.length ? zoneIntervals(rotZones, y) : []
    const segs: Seg[] = spans
      .map(([x0, x1]) => headland > 0 ? trimSpanToHeadland(y, x0, x1, rotRing, headland) : [x0, x1])
      .filter((sp): sp is [number, number] => sp !== null)
      // a no-spray zone (plus its safety buffer) cuts the row into pieces;
      // overshoot only past the field's own ends, never into a zone
      .flatMap(([x0, x1]) => subtractIntervals([x0, x1], blocked)
        .filter(([a, b]) => b - a >= MIN_LEG_M)
        .map(([a, b]): Seg => ({
          row: rowIdx,
          a: [a === x0 ? a - overshoot : a, y],
          b: [b === x1 ? b + overshoot : b, y],
        })))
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
  /** Areas not to spray (trees, houses, water, a neighbour's crop), each
   *  with a safety buffer in metres. Rows are cut around them and the
   *  drone climbs to the clearance height to cross them. */
  no_spray?: NoSprayZone[]
  /** Spray one loop round the field edge before the rows. */
  edge_pass?: boolean
  /** The base station: the route starts at the end nearest it. */
  start_near?: LatLon | null
}

/** An area inside (or touching) the field that must not be sprayed. */
export interface NoSprayZone {
  name: string
  points: LatLon[]
  /** Extra distance kept from the zone, in metres (drift, tree crowns). */
  buffer_m: number
}

export function planCoverage(
  boundary: Array<LatLon | { lat: number; lng: number }>,
  opts: CoverageOptions,
): CoveragePlan {
  const {
    swath_width_m, overlap_pct = 0, angle_deg = null,
    headland_m = 0, overshoot_m = 0, angle_step_deg = 5,
    no_spray = [], edge_pass = false, start_near = null,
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
    legs: [], hops: [], edge_leg_count: 0, edge_length_m: 0,
    working_length_m: 0, total_length_m: 0, turn_length_m: 0,
    field_area_m2: polygonAreaM2(r), field_area_acres: m2ToAcres(polygonAreaM2(r)), warnings,
  })

  if (r.length < 3) { warnings.push('The stored boundary has fewer than three points, so no path can be planned.'); return empty(0) }

  const origin = polygonCentroid(r)
  const polyXY: XY[] = r.map((p) => toLocalXY(p[0], p[1], origin[0], origin[1]))
  const fieldAreaM2 = polygonAreaM2(r)
  const zones: ZoneXY[] = no_spray
    .filter((z) => z.points.length >= 3)
    .map((z) => ({
      ring: z.points.map((p) => toLocalXY(p[0], p[1], origin[0], origin[1])),
      buffer: Math.max(0, Number(z.buffer_m) || 0),
    }))
  const startXY: XY | null = start_near ? toLocalXY(start_near[0], start_near[1], origin[0], origin[1]) : null

  // With an edge loop, the loop runs at max(margin, half a swath) from the
  // boundary (so it never sprays over the edge), and the rows stop where the
  // loop's own band ends, half a row spacing further in.
  const edgeOffset = Math.max(headland_m, swath_width_m / 2)
  const rowHeadland = edge_pass ? edgeOffset + spacing / 2 : headland_m

  // The miter inset only sets the row positions and is drawn as the "worked
  // area" outline; the exact headland is enforced per span by distance, so a
  // reflex corner or an over-large headland cannot sneak a pass into the margin.
  const inset = rowHeadland > 0 ? insetPolygon(polyXY, rowHeadland) : polyXY
  const work: XY[] = inset ?? polyXY
  const workedBoundary = inset ? inset.map(([x, y]) => fromLocalXY(x, y, origin[0], origin[1])) : []

  let chosenAngle: number
  let raw: Array<{ points: LatLon[]; length_m: number; row: number }>
  if (angle_deg == null) {
    let bestAngle = 0, best: typeof raw = [], bestCost = Infinity
    for (let a = 0; a < 180 - 1e-9; a += angle_step_deg) {
      const cand = planAtAngle(work, origin, a, swath_width_m, spacing, overshoot_m, polyXY, rowHeadland, zones)
      const cost = routeCost(cand, origin)
      if (cand.length && (cost < bestCost - 1e-6 ||
          (Math.abs(cost - bestCost) <= 1e-6 && cand.length < best.length))) {
        bestAngle = a; best = cand; bestCost = cost
      }
    }
    chosenAngle = bestAngle; raw = best
  } else {
    chosenAngle = ((angle_deg % 180) + 180) % 180
    raw = planAtAngle(work, origin, chosenAngle, swath_width_m, spacing, overshoot_m, polyXY, rowHeadland, zones)
  }

  if (!raw.length) {
    warnings.push(headland_m > 0
      ? `No spray pass fits: a ${headland_m} m headland leaves nothing inside this boundary at a ${swath_width_m} m swath. Reduce the headland.`
      : `No spray pass fits inside this boundary at a ${swath_width_m} m swath.`)
    return empty(chosenAngle)
  }

  // Start from the end nearest the base station: a shorter flight in, and
  // the drone arrives where the work begins.
  if (startXY && raw.length > 1) {
    const first = raw[0].points[0]
    const lastPass = raw[raw.length - 1]
    const last = lastPass.points[lastPass.points.length - 1]
    const d = (p: LatLon) => {
      const [x, y] = toLocalXY(p[0], p[1], origin[0], origin[1])
      return Math.hypot(x - startXY[0], y - startXY[1])
    }
    if (d(last) < d(first) - 1e-6) {
      raw = raw.slice().reverse().map((p) => ({ ...p, points: p.points.slice().reverse() }))
    }
  }

  const passes: CoveragePass[] = raw.map((p, i) => ({ index: i, points: p.points, length_m: p.length_m, row: p.row }))

  // The edge loop goes first, starting at the corner nearest the base; the
  // rows then start from the end nearest where the loop finished.
  const toLL = (p: XY): LatLon => fromLocalXY(p[0], p[1], origin[0], origin[1])
  const edgeXY = edge_pass ? edgeLoop(polyXY, edgeOffset, zones, startXY) : []
  if (edge_pass && !edgeXY.length) warnings.push('The edge loop does not fit inside this field at this margin, so it was left out.')
  const edgeLegs: LatLon[][] = edgeXY.map((leg) => leg.map(toLL))
  let edgeLen = 0
  for (const leg of edgeXY) for (let i = 1; i < leg.length; i++) edgeLen += Math.hypot(leg[i][0] - leg[i - 1][0], leg[i][1] - leg[i - 1][1])
  const legs: LatLon[][] = [...edgeLegs, ...passes.map((p) => p.points)]

  // Moves between legs that pass over a no-spray zone are flown high.
  const hops: boolean[] = []
  for (let i = 0; i + 1 < legs.length; i++) {
    const a = legs[i][legs[i].length - 1], b = legs[i + 1][0]
    hops.push(crossesZone(toLocalXY(a[0], a[1], origin[0], origin[1]), toLocalXY(b[0], b[1], origin[0], origin[1]), zones))
  }

  const waypoints: LatLon[] = legs.flat()
  const workingLength = passes.reduce((s, p) => s + p.length_m, 0) + edgeLen
  let totalLength = 0
  for (let i = 1; i < waypoints.length; i++) totalLength += haversineM(waypoints[i - 1][0], waypoints[i - 1][1], waypoints[i][0], waypoints[i][1])
  const zoneArea = no_spray.reduce((s, z) => s + (z.points.length >= 3 ? polygonAreaM2(z.points) : 0), 0)
  if (zones.length) warnings.push(`${zones.length} no-spray zone${zones.length === 1 ? '' : 's'} cut out (${m2ToAcres(zoneArea).toFixed(2)} acres plus buffers).`)

  return {
    passes, waypoints, angle_deg: chosenAngle, swath_width_m, spacing_m: spacing,
    overlap_pct, headland_m, boundary: r, worked_boundary: workedBoundary,
    legs, hops, edge_leg_count: edgeLegs.length, edge_length_m: edgeLen,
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
  /** hops[i]: the move from leg i to leg i+1 crosses a no-spray zone. */
  hops?: boolean[] | null
  /** Height for those moves: up at the end of the leg, across, down. */
  hop_alt_m?: number | null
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
    final = null, land_alt_m = 0, hops = null, hop_alt_m = null,
  } = o
  if (!(spray_alt_m > 0)) throw new Error(`spray_alt_m must be > 0, got ${spray_alt_m}`)
  if (hops?.some(Boolean) && !(hop_alt_m != null && hop_alt_m > spray_alt_m)) {
    throw new Error('The height for crossing no-spray zones must be above the spray height.')
  }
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
  }
  // Spraying always runs at the spray speed. (Before 30 Dec 2026 the switch
  // was only made after an approach path, which the page never passes, so
  // every field planned here was sprayed at the transit speed.)
  if (transit_speed_mps != null && transit_speed_mps !== spray_speed_mps) m.add(speedItem(spray_speed_mps, frame))

  legs.forEach((leg, li) => {
    const first = leg[0]
    m.add(navItem(first[0], first[1], spray_alt_m, frame, accept_radius_m))   // arrive, sprayer still off
    if (sprayer_servo != null) m.add(servoItem(sprayer_servo, servo_on_pwm, frame))
    m.add(sprayerItem(true, frame))
    for (const q of leg.slice(1)) m.add(navItem(q[0], q[1], spray_alt_m, frame, accept_radius_m))
    if (hops?.[li] && li + 1 < legs.length) {
      // before climbing over a no-spray zone, stop dead at the row end (1 s
      // hold) so the drone does not coast on towards the trees at crop height
      m.items[m.items.length - 1].p1 = 1
    }
    m.add(sprayerItem(false, frame))                                          // off before the turn
    if (sprayer_servo != null) m.add(servoItem(sprayer_servo, servo_off_pwm, frame))
    if (hops?.[li] && li + 1 < legs.length && hop_alt_m != null) {
      // over a no-spray zone: straight up, across high, then down onto the
      // next leg (the next leg's first item brings it back to spray height)
      const end = leg[leg.length - 1], next = legs[li + 1][0]
      m.add(navItem(end[0], end[1], hop_alt_m, frame, Math.max(accept_radius_m, 1.5)))
      m.add(navItem(next[0], next[1], hop_alt_m, frame, Math.max(accept_radius_m, 1.5)))
    }
  })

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

/* =======================================================================
 * base <-> field route: the operator's pins, each with its own height and
 * speed. The way home is the same pins in reverse.
 * ===================================================================== */

/** One pin of the base -> field route. Pin 0 is the base station, the last
 *  pin is the field entry (where spraying starts). */
export interface RoutePin {
  lat: number
  lng: number
  /** Height above the base (take-off point), in metres. */
  alt_m: number
  /** Speed on the leg INTO this pin, m/s; null = the default transit speed. */
  speed_mps: number | null
}

/** Legal ceiling for drones in India's green zone: 400 ft. */
export const MAX_ALT_M = 120
export const MIN_TRANSIT_SPEED = 1
export const MAX_TRANSIT_SPEED = 15

/** The default route: straight from the base to the field entry. */
export function autoRoute(base: LatLon, entry: LatLon, alt_m: number): RoutePin[] {
  return [
    { lat: base[0], lng: base[1], alt_m, speed_mps: null },
    { lat: entry[0], lng: entry[1], alt_m, speed_mps: null },
  ]
}

/** Put the base and field-entry pins back where they belong (the station or
 *  the plan may have moved), keeping the operator's middle pins. */
export function anchorRoute(pins: RoutePin[], base: LatLon, entry: LatLon, alt_m: number): RoutePin[] {
  if (pins.length < 2) return autoRoute(base, entry, alt_m)
  const out = pins.map((p) => ({ ...p }))
  out[0] = { ...out[0], lat: base[0], lng: base[1] }
  out[out.length - 1] = { ...out[out.length - 1], lat: entry[0], lng: entry[1] }
  return out
}

/** Where a new pin at `at` belongs: after the pin that starts the nearest leg. */
export function insertPinAt(pins: RoutePin[], at: LatLon, defaultAlt: number): RoutePin[] {
  if (pins.length < 2) return pins
  const o: LatLon = [pins[0].lat, pins[0].lng]
  const p = toLocalXY(at[0], at[1], o[0], o[1])
  let best = 0, bestD = Infinity
  for (let i = 0; i + 1 < pins.length; i++) {
    const a = toLocalXY(pins[i].lat, pins[i].lng, o[0], o[1])
    const b = toLocalXY(pins[i + 1].lat, pins[i + 1].lng, o[0], o[1])
    const d = distPointSegment(p[0], p[1], a[0], a[1], b[0], b[1])
    if (d < bestD) { bestD = d; best = i }
  }
  const alt = Math.max(pins[best].alt_m, pins[best + 1].alt_m) || defaultAlt
  const out = pins.slice()
  out.splice(best + 1, 0, { lat: at[0], lng: at[1], alt_m: alt, speed_mps: null })
  return out
}

export function routeLengthM(pins: RoutePin[]): number {
  return pathLengthM(pins.map((p): LatLon => [p.lat, p.lng]))
}

/** Minutes to fly the route one way, at each leg's own speed. */
export function routeMinutes(pins: RoutePin[], defaultSpeed: number): number {
  let s = 0
  for (let i = 1; i < pins.length; i++) {
    const d = haversineM(pins[i - 1].lat, pins[i - 1].lng, pins[i].lat, pins[i].lng)
    const v = pins[i].speed_mps ?? defaultSpeed
    s += v > 0 ? d / v : 0
  }
  return s / 60
}

/** What is wrong with a route, in words an operator can act on. */
export function checkRoute(pins: RoutePin[], o: {
  spray_alt_m: number; default_speed_mps: number; max_distance_from_base_m?: number | null
}): string[] {
  const problems: string[] = []
  if (pins.length < 2) problems.push('The route needs the base and the field entry.')
  const name = (i: number) => i === 0 ? 'Base' : i === pins.length - 1 ? 'Field entry' : `Pin ${i}`
  pins.forEach((p, i) => {
    if (!(p.alt_m >= o.spray_alt_m + 2)) problems.push(`${name(i)}: height ${p.alt_m} m is too low. Keep the route at least 2 m above the spray height (${o.spray_alt_m} m), and above trees and wires on the way.`)
    if (p.alt_m > MAX_ALT_M) problems.push(`${name(i)}: height ${p.alt_m} m is above the ${MAX_ALT_M} m legal limit.`)
    const v = p.speed_mps ?? o.default_speed_mps
    if (!(v >= MIN_TRANSIT_SPEED && v <= MAX_TRANSIT_SPEED)) problems.push(`${name(i)}: speed ${v} m/s must be between ${MIN_TRANSIT_SPEED} and ${MAX_TRANSIT_SPEED} m/s.`)
    if (o.max_distance_from_base_m && i > 0) {
      const d = haversineM(pins[0].lat, pins[0].lng, p.lat, p.lng)
      if (d > o.max_distance_from_base_m) problems.push(`${name(i)} is ${(d / 1000).toFixed(2)} km from the base, beyond the drone's ${(o.max_distance_from_base_m / 1000).toFixed(1)} km limit.`)
    }
  })
  return problems
}

/** The two transit files from the operator's pins. Going out: take off to
 *  the base pin's height, then every pin at its own height, with a speed
 *  change wherever a leg's speed differs. Coming home: the same pins in
 *  reverse, each leg at the speed it had on the way out, ending in RTL. */
export function buildRouteMissions(home: LatLon, pins: RoutePin[], defaultSpeed: number): { out: MissionFile; back: MissionFile } {
  if (pins.length < 2) throw new Error('The route needs the base and the field entry.')
  const frame = FRAME_GLOBAL_RELATIVE_ALT
  const legSpeed = (i: number) => pins[i].speed_mps ?? defaultSpeed   // leg (i-1) -> i

  const out = new MissionFile()
  out.add(homeItem(home, 0))
  out.add(wp({ command: NAV_TAKEOFF, frame, alt: pins[0].alt_m }))
  let cur = defaultSpeed
  out.add(speedItem(cur, frame))
  pins.forEach((p, i) => {
    const v = i === 0 ? defaultSpeed : legSpeed(i)
    if (v !== cur) { out.add(speedItem(v, frame)); cur = v }
    out.add(navItem(p.lat, p.lng, p.alt_m, frame, 2))
  })
  out.renumber()

  const back = new MissionFile()
  back.add(homeItem(home, 0))
  const last = pins.length - 1
  cur = legSpeed(last)
  back.add(speedItem(cur, frame))
  for (let i = last; i >= 0; i--) {
    // the leg into pin i on the way home is the leg (i) -> (i+1) on the way out
    const v = i === last ? legSpeed(last) : legSpeed(i + 1)
    if (v !== cur) { back.add(speedItem(v, frame)); cur = v }
    back.add(navItem(pins[i].lat, pins[i].lng, pins[i].alt_m, frame, 2))
  }
  back.add(wp({ command: NAV_RETURN_TO_LAUNCH, frame }))
  back.renumber()
  return { out, back }
}

/* =======================================================================
 * keep-in geofence and the saved plan (.plan, QGroundControl's format)
 * ===================================================================== */

/** One keep-in polygon round the field and the whole route, `margin_m` wide:
 *  the convex hull of every point grown by the margin. */
export function keepInFence(points: LatLon[], margin_m: number): LatLon[] {
  if (!points.length) return []
  const o = points[0]
  const cloud: XY[] = []
  for (const p of points) {
    const [x, y] = toLocalXY(p[0], p[1], o[0], o[1])
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * 2 * Math.PI
      // 1/cos(pi/16) so the polygon contains the whole circle
      const r = margin_m / Math.cos(Math.PI / 16)
      cloud.push([x + r * Math.cos(a), y + r * Math.sin(a)])
    }
  }
  cloud.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o2: XY, a: XY, b: XY) => (a[0] - o2[0]) * (b[1] - o2[1]) - (a[1] - o2[1]) * (b[0] - o2[0])
  const lower: XY[] = [], upper: XY[] = []
  for (const p of cloud) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop()
    lower.push(p)
  }
  for (let i = cloud.length - 1; i >= 0; i--) {
    const p = cloud[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop()
    upper.push(p)
  }
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)]
  return hull.map(([x, y]) => fromLocalXY(x, y, o[0], o[1]))
}

export function pointInLatLonPolygon(pt: LatLon, poly: LatLon[]): boolean {
  if (poly.length < 3) return false
  const o = poly[0]
  return pointInPolygon(toLocalXY(pt[0], pt[1], o[0], o[1]), poly.map((p) => toLocalXY(p[0], p[1], o[0], o[1])))
}

/** Everything the operator set, so the plan can be opened and changed later. */
export interface SavedPlan {
  version: 1
  station_id: number
  params: Record<string, number | boolean | string | null>
  route: RoutePin[]
  no_spray_zones: NoSprayZone[]
  fence_margin_m: number
  saved_at: string
}

/** The `.plan` file stored as the field's exclusion/geofence file: a
 *  QGroundControl plan whose geoFence holds the keep-in polygon, plus the
 *  editable plan under "hecterra". The drone reads the fence from it. */
export function planFileText(home: LatLon, fence: LatLon[], saved: SavedPlan, cruise_mps: number, hover_mps: number): string {
  return JSON.stringify({
    fileType: 'Plan',
    version: 1,
    groundStation: 'HecTerra',
    mission: {
      version: 2, firmwareType: 3, vehicleType: 2,
      cruiseSpeed: cruise_mps, hoverSpeed: hover_mps,
      plannedHomePosition: [home[0], home[1], 0], items: [],
    },
    geoFence: {
      version: 2, circles: [],
      polygons: fence.length >= 3 ? [{ inclusion: true, version: 1, polygon: fence.map((p) => [p[0], p[1]]) }] : [],
    },
    rallyPoints: { version: 2, points: [] },
    hecterra: saved,
  }, null, 2)
}

export function readPlanFile(text: string): { fence: LatLon[]; saved: SavedPlan | null } | null {
  try {
    const j = JSON.parse(text)
    const poly = j?.geoFence?.polygons?.find((p: { inclusion?: boolean }) => p.inclusion !== false)
    const fence: LatLon[] = Array.isArray(poly?.polygon) ? poly.polygon.map((p: number[]) => [Number(p[0]), Number(p[1])] as LatLon) : []
    const saved = j?.hecterra?.version === 1 ? (j.hecterra as SavedPlan) : null
    return { fence, saved }
  } catch {
    return null
  }
}

/** Water flow the pump must deliver for a dose at a speed and row spacing. */
export function requiredFlowLpm(rate_l_per_acre: number, spacing_m: number, speed_mps: number): number {
  return (rate_l_per_acre * spacing_m * speed_mps * 60) / M2_PER_ACRE
}

/** Bearing (0..179) of the field's longest edge: rows along it mean the
 *  fewest turns on most field shapes. */
export function longestEdgeBearing(boundary: LatLon[]): number {
  let best = 0, bestLen = -1
  for (let i = 0; i < boundary.length; i++) {
    const a = boundary[i], b = boundary[(i + 1) % boundary.length]
    const d = haversineM(a[0], a[1], b[0], b[1])
    if (d > bestLen) { bestLen = d; best = bearingDeg(a[0], a[1], b[0], b[1]) }
  }
  return Math.round(((best % 180) + 180) % 180)
}
