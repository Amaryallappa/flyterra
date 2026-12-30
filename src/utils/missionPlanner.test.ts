import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  planCoverage, buildSprayMission, buildRouteMissions, autoRoute, insertPinAt, checkRoute,
  keepInFence, pointInLatLonPolygon, planFileText, readPlanFile, requiredFlowLpm, longestEdgeBearing,
  fromLocalXY, toLocalXY, haversineM, NAV_WAYPOINT, DO_CHANGE_SPEED, DO_SPRAYER, NAV_TAKEOFF,
  NAV_RETURN_TO_LAUNCH, type LatLon, type NoSprayZone,
} from './missionPlanner.ts'

const O: LatLon = [15.97, 74.52]
const at = (x: number, y: number): LatLon => fromLocalXY(x, y, O[0], O[1])
// 200 m (east) x 100 m (north) field
const field: LatLon[] = [at(0, 0), at(200, 0), at(200, 100), at(0, 100)]
const base = at(-300, -50)
// a 20 x 20 m tree block in the middle, 3 m buffer
const tree: NoSprayZone = { name: 'Trees', points: [at(90, 40), at(110, 40), at(110, 60), at(90, 60)], buffer_m: 3 }

const xy = (p: LatLon) => toLocalXY(p[0], p[1], O[0], O[1])
function samples(leg: LatLon[], step = 0.5): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (let i = 1; i < leg.length; i++) {
    const a = xy(leg[i - 1]), b = xy(leg[i])
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step))
    for (let k = 0; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n])
  }
  return out
}
function distToTree([x, y]: [number, number]): number {
  const dx = Math.max(90 - x, 0, x - 110), dy = Math.max(40 - y, 0, y - 60)
  return Math.hypot(dx, dy)
}
const inTreeOrBuffer = (p: [number, number]) => distToTree(p) < 3 - 0.05

test('no sprayed leg enters a no-spray zone or its buffer', () => {
  const plan = planCoverage(field, { swath_width_m: 5, overlap_pct: 10, angle_deg: 90, headland_m: 2, no_spray: [tree] })
  assert.ok(plan.legs.length > 20)
  for (const leg of plan.legs) for (const p of samples(leg)) assert.ok(!inTreeOrBuffer(p), `leg point ${p} is inside the zone`)
  // rows through the trees are split, and the moves across them are hops
  assert.ok(plan.hops.some(Boolean), 'expected at least one hop over the trees')
})

test('hops climb over the zone and come back down to spray height', () => {
  const plan = planCoverage(field, { swath_width_m: 5, angle_deg: 90, no_spray: [tree] })
  const m = buildSprayMission(base, plan.legs, 3, 5, { hops: plan.hops, hop_alt_m: 20 })
  const navs = m.items.filter((w) => w.command === NAV_WAYPOINT && w.seq > 0)
  assert.ok(navs.some((w) => w.alt === 20), 'no hop waypoints at 20 m')
  // the pump is never on at hop height
  let on = false
  for (const w of m.items) {
    if (w.command === DO_SPRAYER) on = w.p1 >= 1
    else if (w.command === NAV_WAYPOINT && on) assert.equal(w.alt, 3)
  }
  assert.throws(() => buildSprayMission(base, plan.legs, 3, 5, { hops: plan.hops, hop_alt_m: 2 }))
})

test('the spray legs are flown at the spray speed, not the transit speed', () => {
  const plan = planCoverage(field, { swath_width_m: 5, angle_deg: 90 })
  const m = buildSprayMission(base, plan.legs, 3, 5, { transit_speed_mps: 10 })
  const firstOn = m.items.findIndex((w) => w.command === DO_SPRAYER && w.p1 >= 1)
  const speeds = m.items.slice(0, firstOn).filter((w) => w.command === DO_CHANGE_SPEED).map((w) => w.p2)
  assert.equal(speeds[speeds.length - 1], 5)
})

test('the route starts at the end nearest the base station', () => {
  const plan = planCoverage(field, { swath_width_m: 5, angle_deg: 0, start_near: base })
  const first = plan.legs[0][0], lastLeg = plan.legs[plan.legs.length - 1]
  const last = lastLeg[lastLeg.length - 1]
  assert.ok(haversineM(first[0], first[1], base[0], base[1]) <= haversineM(last[0], last[1], base[0], base[1]))
})

test('edge loop goes first, round the field, inside the margin, starting near the base', () => {
  const plan = planCoverage(field, { swath_width_m: 6, headland_m: 2, edge_pass: true, angle_deg: 90, start_near: base })
  assert.equal(plan.edge_leg_count, 1)
  const loop = plan.legs[0]
  const [x0, y0] = xy(loop[0]), [x1, y1] = xy(loop[loop.length - 1])
  assert.ok(Math.hypot(x0 - x1, y0 - y1) < 0.01, 'the loop must close')
  assert.ok(Math.hypot(x0 - 3, y0 - 3) < 0.5, `loop should start at the corner nearest the base, got ${x0},${y0}`)
  // perimeter of the 194 x 94 inset rectangle
  assert.ok(Math.abs(plan.edge_length_m - 2 * (194 + 94)) < 1)
  // rows stop inside the loop's band
  for (const leg of plan.legs.slice(1)) for (const p of leg) {
    const [x, y] = xy(p)
    assert.ok(x > 3 && x < 197 && y > 3 && y < 97, `row point ${x},${y} is outside the loop`)
  }
})

test('edge loop is cut where it meets a zone on the boundary', () => {
  const corner: NoSprayZone = { name: 'Well', points: [at(-5, 40), at(10, 40), at(10, 60), at(-5, 60)], buffer_m: 1 }
  const plan = planCoverage(field, { swath_width_m: 6, headland_m: 3, edge_pass: true, angle_deg: 90, no_spray: [corner] })
  assert.equal(plan.edge_leg_count, 1, 'a closed loop cut once is one open piece')
  for (const p of samples(plan.legs[0])) assert.ok(!(p[0] < 11 && p[1] > 39 && p[1] < 61))
})

test('route files: each pin its own height and speed; home is the same pins reversed', () => {
  let pins = autoRoute(base, field[0], 30)
  pins = insertPinAt(pins, at(-150, -60), 30)
  pins[1] = { ...pins[1], alt_m: 45, speed_mps: 6 }
  pins[2] = { ...pins[2], speed_mps: 4 }
  const { out, back } = buildRouteMissions(base, pins, 10)
  const navOut = out.items.filter((w) => w.command === NAV_WAYPOINT && w.seq > 0)
  assert.deepEqual(navOut.map((w) => w.alt), [30, 45, 30])
  assert.equal(out.items[1].command, NAV_TAKEOFF)
  // speed before pin 1 is 6, before pin 2 is 4
  const seq = out.items.map((w) => w.command === DO_CHANGE_SPEED ? `v${w.p2}` : w.command === NAV_WAYPOINT ? 'n' : '').filter(Boolean)
  assert.deepEqual(seq.slice(1), ['v10', 'n', 'v6', 'n', 'v4', 'n'])
  const navBack = back.items.filter((w) => w.command === NAV_WAYPOINT && w.seq > 0)
  assert.deepEqual(navBack.map((w) => [w.lat, w.lon]), pins.slice().reverse().map((p) => [p.lat, p.lng]))
  // home legs keep their speeds: field->pin1 = 4 (was pin1->field), pin1->base = 6
  const seqB = back.items.map((w) => w.command === DO_CHANGE_SPEED ? `v${w.p2}` : w.command === NAV_WAYPOINT ? 'n' : '').filter(Boolean)
  assert.deepEqual(seqB.slice(1), ['v4', 'n', 'n', 'v6', 'n'])
  assert.equal(back.items[back.items.length - 1].command, NAV_RETURN_TO_LAUNCH)
})

test('route check refuses low, too-high and too-fast pins', () => {
  const pins = autoRoute(base, field[0], 30)
  assert.deepEqual(checkRoute(pins, { spray_alt_m: 3, default_speed_mps: 8 }), [])
  pins[1] = { ...pins[1], alt_m: 4, speed_mps: 20 }
  const p = checkRoute(pins, { spray_alt_m: 3, default_speed_mps: 8, max_distance_from_base_m: 100 })
  assert.ok(p.some((x) => x.includes('too low')))
  assert.ok(p.some((x) => x.includes('speed')))
  assert.ok(p.some((x) => x.includes('km from the base')))
  pins[1] = { ...pins[1], alt_m: 150, speed_mps: null }
  assert.ok(checkRoute(pins, { spray_alt_m: 3, default_speed_mps: 8 }).some((x) => x.includes('legal')))
})

test('keep-in fence holds the field, the route and the margin', () => {
  const pins = insertPinAt(autoRoute(base, field[0], 30), at(-150, -90), 30)
  const pts: LatLon[] = [...field, ...pins.map((p): LatLon => [p.lat, p.lng])]
  const fence = keepInFence(pts, 20)
  for (const p of pts) {
    const [x, y] = xy(p)
    for (const [dx, dy] of [[19, 0], [-19, 0], [0, 19], [0, -19]]) assert.ok(pointInLatLonPolygon(at(x + dx, y + dy), fence))
  }
  assert.ok(!pointInLatLonPolygon(at(100, 300), fence))
})

test('plan file round trip keeps the fence and the editable plan', () => {
  const fence = keepInFence(field, 10)
  const saved = { version: 1 as const, station_id: 7, params: { swath_width_m: 5 }, route: autoRoute(base, field[0], 30),
    no_spray_zones: [tree], fence_margin_m: 10, saved_at: '2026-12-30T00:00:00Z' }
  const back = readPlanFile(planFileText(base, fence, saved, 8, 5))
  assert.ok(back && back.saved)
  assert.equal(back.fence.length, fence.length)
  assert.deepEqual(back.saved.no_spray_zones, [tree])
  assert.equal(readPlanFile('not json'), null)
})

test('flow and longest-edge helpers', () => {
  // 10 L/acre, 5 m spacing, 5 m/s -> 10*5*5*60/4046.86 = 3.71 L/min
  assert.ok(Math.abs(requiredFlowLpm(10, 5, 5) - 3.706) < 0.01)
  assert.equal(longestEdgeBearing(field), 90)
})
