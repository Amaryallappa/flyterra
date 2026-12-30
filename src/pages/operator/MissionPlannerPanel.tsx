/**
 * The operator's mission planner: everything a spray-drone pilot sets before a
 * field is flown, on one screen.
 *
 *   Spray      height, speed, spray width (row spacing), overlap, flight
 *              direction, dose and the pump flow it needs
 *   Field edge safety margin from the boundary, and an optional loop round
 *              the edge before the rows
 *   No-spray   zones drawn on the map (trees, houses, wells, a neighbour's
 *              crop), each with a buffer; rows are cut round them and the
 *              drone climbs to a clearance height to cross them
 *   Route      the base -> field path as pins the operator drags, adds and
 *              deletes, each with its own height and speed; the way home is
 *              the same pins in reverse (the drone code follows it after the
 *              field, when the tank runs dry and after any abort)
 *   Safety     a keep-in geofence round the field and the whole route
 *
 * Everything recomputes as it changes. The result (three .waypoints files and
 * a .plan with the geofence and this editable plan) goes up to FieldCard.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { MapContainer, useMap } from 'react-leaflet'
import L from 'leaflet'
import '@geoman-io/leaflet-geoman-free'
import '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css'
import 'leaflet/dist/leaflet.css'
import {
  AlertTriangle, CheckCircle2, Compass, Droplets, Gauge, MapPin, Plus, Route, ShieldCheck,
  SprayCan, Timer, Trash2, Wand2, Ban, MousePointerClick, Info,
} from 'lucide-react'
import { rulesApi, type DroneRules } from '@/api/chemicals'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import {
  planCoverage, buildSprayMission, buildRouteMissions, checkSprayMission, autoRoute, anchorRoute,
  insertPinAt, checkRoute, routeLengthM, routeMinutes, keepInFence, planFileText, requiredFlowLpm,
  longestEdgeBearing, zoneBufferOutline, polygonAreaM2, m2ToAcres, MAX_ALT_M,
  type CoveragePlan, type LatLon, type NoSprayZone, type RoutePin, type SavedPlan, type MissionCheck,
} from '@/utils/missionPlanner'

/* ------------------------------------------------------------------ types */

export interface PlannerField {
  field_id: number
  field_name: string
  area_acres: number
  boundary: LatLon[]
}

export interface PlannerStation {
  station_id: number
  station_serial_no: string
  last_known_lat?: number | null
  last_known_lng?: number | null
}

export interface PlannerResult {
  ok: boolean
  problems: string[]
  text: { base_to_field: string; field_to_base: string; polygon_spray: string }
  planFile: string
}

type Direction = 'auto' | 'edge' | 'custom'

interface Params {
  spray_altitude_m: number
  spray_speed_mps: number
  swath_width_m: number
  swath_overlap_pct: number
  direction: Direction
  angle_deg: number
  headland_m: number
  edge_pass: boolean
  spray_rate_l_per_acre: number
  tank_capacity_l: number
  pump_max_lpm: number
  transit_altitude_m: number
  transit_speed_mps: number
  clearance_alt_m: number
  fence_margin_m: number
}

function paramsFrom(r: DroneRules | null | undefined, saved?: SavedPlan | null): Params {
  const base: Params = {
    spray_altitude_m: Number(r?.spray_altitude_m ?? 3),
    spray_speed_mps: Number(r?.spray_speed_mps ?? 5),
    swath_width_m: Number(r?.swath_width_m ?? 5),
    swath_overlap_pct: Number(r?.swath_overlap_pct ?? 10),
    direction: 'auto',
    angle_deg: 0,
    headland_m: Number(r?.headland_m ?? 3),
    edge_pass: false,
    spray_rate_l_per_acre: Number(r?.spray_rate_l_per_acre ?? 10),
    tank_capacity_l: Number(r?.tank_capacity_l ?? 30),
    pump_max_lpm: 8,
    transit_altitude_m: Number(r?.transit_altitude_m ?? 30),
    transit_speed_mps: Number(r?.transit_speed_mps ?? 10),
    clearance_alt_m: Math.max(15, Number(r?.spray_altitude_m ?? 3) + 12),
    fence_margin_m: 30,
  }
  const p = saved?.params ?? {}
  const out = { ...base }
  for (const k of Object.keys(base) as Array<keyof Params>) {
    const v = p[k as string]
    if (v === undefined || v === null) continue
    if (k === 'direction') { if (v === 'auto' || v === 'edge' || v === 'custom') out.direction = v as Direction }
    else if (k === 'edge_pass') out.edge_pass = Boolean(v)
    else if (typeof v === 'number' && Number.isFinite(v)) (out[k] as number) = v
  }
  if (saved?.fence_margin_m) out.fence_margin_m = saved.fence_margin_m
  return out
}

/* --------------------------------------------------------------- small UI */

function Section({ title, icon, children, hint }: { title: string; icon: React.ReactNode; children: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white">
      <div className="px-3 py-2 border-b border-neutral-100 flex items-center gap-2">
        <span className="text-neutral-500">{icon}</span>
        <p className="text-xs font-bold uppercase tracking-wide text-neutral-700">{title}</p>
      </div>
      <div className="p-3 space-y-3">
        {hint && <p className="text-[11px] text-neutral-500 leading-snug">{hint}</p>}
        {children}
      </div>
    </div>
  )
}

function Num({ label, value, onChange, step = 1, min, max, unit, hint, placeholder }: {
  label: string; value: number | ''; onChange: (v: number) => void
  step?: number; min?: number; max?: number; unit?: string; hint?: string; placeholder?: string
}) {
  return (
    <label className="block">
      <span className="block text-[11px] font-semibold text-neutral-500 mb-1">
        {label}{unit ? <span className="font-normal text-neutral-400"> ({unit})</span> : null}
      </span>
      <input className="input !py-1.5 !text-sm tabular-nums" type="number" step={step} min={min} max={max}
        value={value} placeholder={placeholder}
        onChange={(e) => { const v = Number(e.target.value); if (e.target.value !== '' && Number.isFinite(v)) onChange(v) }} />
      {hint && <span className="block text-[10px] text-neutral-400 mt-0.5 leading-tight">{hint}</span>}
    </label>
  )
}

function Tile({ icon, label, value, sub, warn }: { icon: React.ReactNode; label: string; value: string; sub?: string; warn?: boolean }) {
  return (
    <div className={`rounded-lg px-3 py-2 border ${warn ? 'bg-amber-50 border-amber-200' : 'bg-neutral-50 border-neutral-100'}`}>
      <p className="text-[10px] text-neutral-500 uppercase tracking-wide flex items-center gap-1">{icon}{label}</p>
      <p className="text-sm font-bold tabular-nums text-neutral-900 mt-0.5">{value}</p>
      {sub && <p className="text-[10px] text-neutral-500 mt-0.5 leading-tight">{sub}</p>}
    </div>
  )
}

/* ------------------------------------------------------------------- map */

const COL = {
  boundary: '#22c55e', worked: '#16a34a', row: '#e11d48', edge: '#f97316', turn: '#38bdf8',
  hop: '#ffffff', zone: '#a855f7', route: '#f59e0b', back: '#fde68a', fence: '#ef4444',
}

function pinIcon(label: string, colour: string, fixed: boolean): L.DivIcon {
  return L.divIcon({
    className: '',
    iconSize: [26, 26], iconAnchor: [13, 13],
    html: `<div style="width:26px;height:26px;border-radius:${fixed ? '7px' : '50%'};background:${colour};
      border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.6);color:#111;font:700 11px/22px system-ui;
      text-align:center;cursor:${fixed ? 'default' : 'grab'}">${label}</div>`,
  })
}

const plusIcon = L.divIcon({
  className: '', iconSize: [18, 18], iconAnchor: [9, 9],
  html: `<div title="Add a pin here" style="width:18px;height:18px;border-radius:50%;background:rgba(17,17,17,.75);
    border:1.5px solid #f59e0b;color:#f59e0b;font:700 14px/14px system-ui;text-align:center;cursor:pointer">+</div>`,
})

function PlannerLayers({
  boundary, plan, zones, route, fence, base, addPinMode, drawing,
  onMovePin, onInsertPin, onZoneDrawn,
}: {
  boundary: LatLon[]
  plan: CoveragePlan | null
  zones: NoSprayZone[]
  route: RoutePin[]
  fence: LatLon[]
  base: LatLon
  addPinMode: boolean
  drawing: boolean
  onMovePin: (i: number, at: LatLon) => void
  onInsertPin: (at: LatLon) => void
  onZoneDrawn: (pts: LatLon[]) => void
}) {
  const map = useMap()
  const group = useRef<L.LayerGroup | null>(null)
  const fitted = useRef(false)

  // start on the field itself; the buttons on the map switch views
  useEffect(() => {
    if (fitted.current || boundary.length < 3) return
    fitted.current = true
    map.fitBounds(L.latLngBounds(boundary.map((p) => L.latLng(p[0], p[1]))), { padding: [40, 40] })
  }, [map, boundary])
  useEffect(() => {
    const fit = (e: Event) => {
      const which = (e as CustomEvent<string>).detail
      const pts = which === 'field' ? boundary : [...boundary, ...route.map((p): LatLon => [p.lat, p.lng]), ...fence]
      if (pts.length) map.fitBounds(L.latLngBounds(pts.map((p) => L.latLng(p[0], p[1]))), { padding: [40, 40] })
    }
    const el = map.getContainer()
    el.addEventListener('planner-fit', fit)
    return () => el.removeEventListener('planner-fit', fit)
  }, [map, boundary, route, fence])

  // drawing a no-spray zone with Geoman
  useEffect(() => {
    const onCreate = (e: { layer: L.Layer }) => {
      const layer = e.layer as L.Polygon
      const ll = layer.getLatLngs()
      const ring = (Array.isArray(ll[0]) ? ll[0] : ll) as L.LatLng[]
      map.removeLayer(layer)
      if (ring.length >= 3) onZoneDrawn(ring.map((p): LatLon => [p.lat, p.lng]))
    }
    map.on('pm:create', onCreate)
    if (drawing) {
      map.pm.enableDraw('Polygon', { snappable: false, templineStyle: { color: COL.zone }, hintlineStyle: { color: COL.zone, dashArray: '5 5' } })
    } else {
      map.pm.disableDraw()
    }
    return () => { map.off('pm:create', onCreate) }
  }, [map, drawing, onZoneDrawn])

  // click on the map to add a pin
  useEffect(() => {
    if (!addPinMode) return
    const onClick = (e: L.LeafletMouseEvent) => onInsertPin([e.latlng.lat, e.latlng.lng])
    map.on('click', onClick)
    map.getContainer().style.cursor = 'crosshair'
    return () => { map.off('click', onClick); map.getContainer().style.cursor = '' }
  }, [map, addPinMode, onInsertPin])

  // everything else, redrawn on change
  useEffect(() => {
    group.current?.remove()
    const g = L.layerGroup().addTo(map)
    group.current = g
    const no = { pmIgnore: true, interactive: false } as const
    const ll = (p: LatLon) => L.latLng(p[0], p[1])

    if (fence.length >= 3) L.polygon(fence.map(ll), { ...no, color: COL.fence, weight: 1.5, dashArray: '8 6', fillOpacity: 0 }).addTo(g)
    if (boundary.length >= 3) L.polygon(boundary.map(ll), { ...no, color: COL.boundary, weight: 2, fillOpacity: 0.06 }).addTo(g)
    if (plan && plan.worked_boundary.length >= 3) {
      L.polygon(plan.worked_boundary.map(ll), { ...no, color: COL.worked, weight: 1, dashArray: '4 4', fillOpacity: 0 }).addTo(g)
    }
    zones.forEach((z) => {
      if (z.points.length < 3) return
      L.polygon(z.points.map(ll), { ...no, color: COL.zone, weight: 2, fillColor: COL.zone, fillOpacity: 0.35 }).addTo(g)
        .bindTooltip(z.name, { permanent: true, direction: 'center', className: 'zone-label' })
      if (z.buffer_m > 0) {
        L.polygon(zoneBufferOutline(z.points, z.buffer_m).map(ll), { ...no, color: COL.zone, weight: 1, dashArray: '3 4', fillOpacity: 0.08 }).addTo(g)
      }
    })
    if (plan) {
      // the flown order: thin blue between legs, white dashed where it hops over a zone
      plan.legs.forEach((leg, i) => {
        const next = plan.legs[i + 1]
        if (next) {
          L.polyline([ll(leg[leg.length - 1]), ll(next[0])], {
            ...no, color: plan.hops[i] ? COL.hop : COL.turn, weight: plan.hops[i] ? 2 : 1,
            dashArray: plan.hops[i] ? '4 4' : undefined, opacity: 0.9,
          }).addTo(g)
        }
        L.polyline(leg.map(ll), { ...no, color: i < plan.edge_leg_count ? COL.edge : COL.row, weight: 3, opacity: 0.9 }).addTo(g)
      })
      if (plan.legs[0]) {
        L.circleMarker(ll(plan.legs[0][0]), { ...no, radius: 5, color: '#fff', weight: 2, fillColor: COL.row, fillOpacity: 1 })
          .bindTooltip('Spraying starts here', { direction: 'top' }).addTo(g)
      }
    }

    // the route and its pins
    const pts = route.map((p): LatLon => [p.lat, p.lng])
    if (pts.length >= 2) {
      L.polyline(pts.map(ll), { ...no, color: '#000', weight: 6, opacity: 0.35 }).addTo(g)
      L.polyline(pts.map(ll), { ...no, color: COL.route, weight: 3, dashArray: '10 6' }).addTo(g)
      // "+" in the middle of each leg: click to add a pin there
      for (let i = 0; i + 1 < pts.length; i++) {
        const mid: LatLon = [(pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2]
        L.marker(ll(mid), { icon: plusIcon, pmIgnore: true, keyboard: false, zIndexOffset: 500 })
          .on('click', (e) => { L.DomEvent.stopPropagation(e); onInsertPin(mid) })
          .addTo(g)
      }
    }
    route.forEach((p, i) => {
      const fixed = i === 0 || i === route.length - 1
      const label = i === 0 ? 'B' : i === route.length - 1 ? 'F' : String(i)
      const colour = i === 0 ? '#e5e7eb' : i === route.length - 1 ? '#86efac' : COL.route
      const m = L.marker(ll([p.lat, p.lng]), {
        icon: pinIcon(label, colour, fixed), draggable: !fixed, pmIgnore: true, zIndexOffset: 1000, autoPan: true,
      })
      m.bindTooltip(`${i === 0 ? 'Base' : i === route.length - 1 ? 'Field entry' : `Pin ${i}`} · ${p.alt_m} m${p.speed_mps != null ? ` · ${p.speed_mps} m/s` : ''}`,
        { direction: 'top', offset: [0, -12] })
      if (!fixed) m.on('dragend', () => { const q = m.getLatLng(); onMovePin(i, [q.lat, q.lng]) })
      m.addTo(g)
    })

    return () => { g.remove() }
  }, [map, boundary, plan, zones, route, fence, onMovePin, onInsertPin])

  return null
}

/* ------------------------------------------------------------------ panel */

export default function MissionPlannerPanel({
  field, station, saved, onResult,
}: {
  field: PlannerField
  station: PlannerStation | null
  saved: SavedPlan | null
  onResult: (r: PlannerResult | null) => void
}) {
  const rulesQ = useQuery({
    queryKey: ['drone-rules', 'station', station?.station_id ?? null],
    queryFn: () => rulesApi.forStation(station?.station_id), staleTime: 5 * 60_000,
  })
  const rules = rulesQ.data ?? null
  const [edited, setEdited] = useState<Params | null>(null)
  const params = useMemo(() => edited ?? paramsFrom(rules, saved), [edited, rules, saved])
  const set = <K extends keyof Params>(k: K, v: Params[K]) => setEdited({ ...params, [k]: v })

  const [zones, setZones] = useState<NoSprayZone[]>(() => saved?.no_spray_zones ?? [])
  const [pins, setPins] = useState<RoutePin[] | null>(() => saved?.route ?? null)
  const [drawing, setDrawing] = useState(false)
  const [addPinMode, setAddPinMode] = useState(false)

  const bLat = station?.last_known_lat, bLng = station?.last_known_lng
  const base: LatLon | null = useMemo(() => bLat != null && bLng != null ? [Number(bLat), Number(bLng)] : null, [bLat, bLng])
  const boundary = field.boundary

  const angle: number | null = params.direction === 'auto' ? null
    : params.direction === 'edge' ? longestEdgeBearing(boundary) : ((params.angle_deg % 180) + 180) % 180

  // --- the plan, recomputed on every change ---------------------------------
  const computed = useMemo(() => {
    const problems: string[] = []
    const warnings: string[] = []
    if (boundary.length < 3) return { problems: ['This field has fewer than three boundary points.'], warnings }
    if (!base) return { problems: ['The base station has no location yet (its GPS sets it once switched on). Pick a station that has one.'], warnings }
    let plan: CoveragePlan
    try {
      plan = planCoverage(boundary, {
        swath_width_m: params.swath_width_m, overlap_pct: params.swath_overlap_pct,
        headland_m: params.headland_m, angle_deg: angle, no_spray: zones,
        edge_pass: params.edge_pass, start_near: base,
      })
    } catch (e) {
      return { problems: [e instanceof Error ? e.message : String(e)], warnings }
    }
    if (!plan.legs.length) return { plan, problems: [plan.warnings[0] ?? 'No spray leg fits inside this boundary.'], warnings }
    warnings.push(...plan.warnings)

    const entry = plan.legs[0][0]
    const route = pins ? anchorRoute(pins, base, entry, params.transit_altitude_m)
      : autoRoute(base, entry, params.transit_altitude_m)
    problems.push(...checkRoute(route, {
      spray_alt_m: params.spray_altitude_m, default_speed_mps: params.transit_speed_mps,
      max_distance_from_base_m: rules?.max_distance_from_base_m ?? null,
    }))
    if (params.spray_altitude_m < 1 || params.spray_altitude_m > 10) problems.push('Spray height should be 1–10 m above the crop.')
    if (params.spray_speed_mps < 1 || params.spray_speed_mps > 10) problems.push('Spray speed should be 1–10 m/s.')
    if (plan.hops.some(Boolean) && params.clearance_alt_m < params.spray_altitude_m + 5) {
      problems.push('The height for crossing no-spray zones must be at least 5 m above the spray height (and above the trees).')
    }
    if (params.clearance_alt_m > MAX_ALT_M) problems.push(`The crossing height is above the ${MAX_ALT_M} m legal limit.`)

    let check: MissionCheck | null = null
    let text: PlannerResult['text'] | null = null
    let fence: LatLon[] = []
    let planFile = ''
    try {
      const { out, back } = buildRouteMissions(base, route, params.transit_speed_mps)
      const spray = buildSprayMission(base, plan.legs, params.spray_altitude_m, params.spray_speed_mps, {
        transit_speed_mps: params.transit_speed_mps,
        hops: plan.hops, hop_alt_m: params.clearance_alt_m,
      })
      check = checkSprayMission(spray, params.spray_altitude_m, Math.min(...route.map((p) => p.alt_m)))
      problems.push(...check.problems)
      fence = keepInFence([...boundary, ...route.map((p): LatLon => [p.lat, p.lng]), ...zones.flatMap((z) => z.points)], params.fence_margin_m)
      const savedPlan: SavedPlan = {
        version: 1, station_id: station!.station_id,
        params: { ...params } as unknown as SavedPlan['params'],
        route, no_spray_zones: zones, fence_margin_m: params.fence_margin_m,
        saved_at: new Date().toISOString(),
      }
      planFile = planFileText(base, fence, savedPlan, params.transit_speed_mps, params.spray_speed_mps)
      text = { base_to_field: out.toText(), field_to_base: back.toText(), polygon_spray: spray.toText() }
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e))
    }

    // the numbers a pilot checks before saving
    const zoneAcres = zones.reduce((s, z) => s + (z.points.length >= 3 ? m2ToAcres(polygonAreaM2(z.points)) : 0), 0)
    const sprayAcres = Math.max(0, (Number(field.area_acres) || plan.field_area_acres) - zoneAcres)
    const litres = sprayAcres * params.spray_rate_l_per_acre
    const sorties = params.tank_capacity_l > 0 ? Math.max(1, Math.ceil(litres / params.tank_capacity_l)) : 1
    const sprayMin = plan.total_length_m / Math.max(params.spray_speed_mps, 0.1) / 60
    const oneWay = routeMinutes(route, params.transit_speed_mps)
    const flow = requiredFlowLpm(params.spray_rate_l_per_acre, plan.spacing_m, params.spray_speed_mps)
    if (flow > params.pump_max_lpm) {
      problems.push(`The dose needs ${flow.toFixed(1)} L/min but the pump gives at most ${params.pump_max_lpm} L/min. Lower the spray speed or the row spacing.`)
    }
    return {
      plan, route, check, text, fence, planFile, problems, warnings,
      stats: { sprayAcres, zoneAcres, litres, sorties, sprayMin, oneWay, flow, routeLen: routeLengthM(route) },
    }
  }, [boundary, base, params, angle, zones, pins, rules, field.area_acres, station])

  // hand the result up
  useEffect(() => {
    const c = computed
    if (!c.text || !c.planFile) { onResult(null); return }
    onResult({ ok: c.problems.length === 0, problems: c.problems, text: c.text, planFile: c.planFile })
  }, [computed, onResult])

  // --- route editing --------------------------------------------------------
  const route = useMemo(() => computed.route ?? [], [computed.route])
  const editRoute = (fn: (r: RoutePin[]) => RoutePin[]) => setPins(fn(route.map((p) => ({ ...p }))))
  const onMovePin = useMemo(() => (i: number, at: LatLon) => {
    setPins((cur) => {
      const r = (cur ?? route).map((p) => ({ ...p }))
      if (r[i]) { r[i].lat = at[0]; r[i].lng = at[1] }
      return r
    })
  }, [route])
  const onInsertPin = useMemo(() => (at: LatLon) => {
    setPins((cur) => insertPinAt((cur ?? route).map((p) => ({ ...p })), at, params.transit_altitude_m))
  }, [route, params.transit_altitude_m])
  const onZoneDrawn = useMemo(() => (pts: LatLon[]) => {
    setDrawing(false)
    setZones((z) => [...z, { name: `Zone ${z.length + 1}`, points: pts, buffer_m: 3 }])
  }, [])

  const plan = computed.plan ?? null
  const st = computed.stats

  if (!base) {
    return (
      <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl px-3 py-2 text-sm">
        <AlertTriangle size={15} className="mt-0.5 shrink-0" />
        Pick a base station that has a location. Its GPS sets the location once the station is switched on.
      </div>
    )
  }

  return (
    <div className="grid xl:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] gap-4 items-start">
      {/* ----------------------------------------------------------- controls */}
      <div className="space-y-3">
        <Section title="Spray" icon={<SprayCan size={14} />}>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <Num label="Spray height" unit="m above crop" value={params.spray_altitude_m} step={0.5} min={1} max={10}
              onChange={(v) => set('spray_altitude_m', v)} />
            <Num label="Spray speed" unit="m/s" value={params.spray_speed_mps} step={0.5} min={1} max={10}
              onChange={(v) => set('spray_speed_mps', v)} />
            <Num label="Spray width" unit="m" value={params.swath_width_m} step={0.5} min={1} max={15}
              onChange={(v) => set('swath_width_m', v)} hint="width one pass covers" />
            <Num label="Overlap" unit="%" value={params.swath_overlap_pct} step={1} min={0} max={50}
              onChange={(v) => set('swath_overlap_pct', v)} />
            <div>
              <span className="block text-[11px] font-semibold text-neutral-500 mb-1">Row spacing</span>
              <p className="input !py-1.5 !text-sm bg-neutral-50 tabular-nums">{plan ? `${plan.spacing_m.toFixed(2)} m` : '—'}</p>
              <span className="block text-[10px] text-neutral-400 mt-0.5">width × (1 − overlap)</span>
            </div>
            <Num label="Dose (water + chemical)" unit="L/acre" value={params.spray_rate_l_per_acre} step={0.5} min={1}
              onChange={(v) => set('spray_rate_l_per_acre', v)} />
          </div>
          <div>
            <span className="block text-[11px] font-semibold text-neutral-500 mb-1 flex items-center gap-1"><Compass size={11} /> Flight direction (rows)</span>
            <div className="flex flex-wrap items-center gap-2">
              {([['auto', 'Shortest path'], ['edge', 'Along longest edge'], ['custom', 'Set angle']] as const).map(([k, l]) => (
                <button key={k} type="button" onClick={() => set('direction', k)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${params.direction === k
                    ? 'bg-neutral-900 text-white border-neutral-900' : 'bg-white border-neutral-200 text-neutral-600 hover:border-neutral-400'}`}>
                  {l}
                </button>
              ))}
              {params.direction === 'custom' && (
                <div className="flex items-center gap-2 flex-1 min-w-[180px]">
                  <input type="range" min={0} max={179} value={params.angle_deg} className="flex-1 accent-neutral-900"
                    onChange={(e) => set('angle_deg', Number(e.target.value))} />
                  <input type="number" min={0} max={179} className="input !py-1 !w-16 !text-sm" value={params.angle_deg}
                    onChange={(e) => set('angle_deg', Number(e.target.value) || 0)} />
                  <span className="text-xs text-neutral-500">°</span>
                </div>
              )}
              {plan && <span className="text-xs text-neutral-500 tabular-nums">rows at {plan.angle_deg}° from north</span>}
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <Num label="Pump maximum" unit="L/min" value={params.pump_max_lpm} step={0.5} min={0.5}
              onChange={(v) => set('pump_max_lpm', v)} />
            <Num label="Tank" unit="L" value={params.tank_capacity_l} step={1} min={1}
              onChange={(v) => set('tank_capacity_l', v)} />
          </div>
        </Section>

        <Section title="Field edge" icon={<Ban size={14} />}
          hint="The safety margin keeps the drone this far inside the field boundary (trees, wires, a neighbour's crop). The edge loop sprays once round the field before the rows, so the row ends are covered too.">
          <div className="grid grid-cols-2 gap-3 items-end">
            <Num label="Safety margin" unit="m" value={params.headland_m} step={0.5} min={0}
              onChange={(v) => set('headland_m', v)} />
            <label className="flex items-center gap-2 text-sm text-neutral-700 pb-2">
              <input type="checkbox" checked={params.edge_pass} onChange={(e) => set('edge_pass', e.target.checked)} />
              Spray the edge first
            </label>
          </div>
        </Section>

        <Section title="No-spray zones" icon={<Ban size={14} />}
          hint="Draw trees, houses, wells, water or a neighbour's crop. The rows stop at the zone plus its buffer, and the drone climbs to the crossing height to fly over it.">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => { setAddPinMode(false); setDrawing((d) => !d) }}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border flex items-center gap-1.5 ${drawing
                ? 'bg-purple-600 text-white border-purple-600' : 'bg-white border-neutral-300 text-neutral-700 hover:border-neutral-500'}`}>
              <MousePointerClick size={12} /> {drawing ? 'Drawing… click the corners, then the first one' : 'Draw a zone on the map'}
            </button>
            <div className="w-36">
              <Num label="Crossing height" unit="m" value={params.clearance_alt_m} step={1} min={5}
                onChange={(v) => set('clearance_alt_m', v)} />
            </div>
          </div>
          {zones.length > 0 && (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-neutral-500">
                  <th className="font-semibold py-1">Name</th><th className="font-semibold">Buffer (m)</th><th className="font-semibold">Area</th><th />
                </tr>
              </thead>
              <tbody>
                {zones.map((z, i) => (
                  <tr key={i} className="border-t border-neutral-100">
                    <td className="py-1 pr-2">
                      <input className="input !py-1 !text-xs" value={z.name}
                        onChange={(e) => setZones(zones.map((q, j) => j === i ? { ...q, name: e.target.value.slice(0, 40) } : q))} />
                    </td>
                    <td className="pr-2 w-24">
                      <input className="input !py-1 !text-xs" type="number" min={0} step={0.5} value={z.buffer_m}
                        onChange={(e) => setZones(zones.map((q, j) => j === i ? { ...q, buffer_m: Math.max(0, Number(e.target.value) || 0) } : q))} />
                    </td>
                    <td className="tabular-nums text-neutral-600 whitespace-nowrap">{m2ToAcres(polygonAreaM2(z.points)).toFixed(2)} ac</td>
                    <td className="text-right">
                      <button type="button" title="Delete this zone" onClick={() => setZones(zones.filter((_, j) => j !== i))}
                        className="p-1 rounded hover:bg-rose-50 text-rose-600"><Trash2 size={13} /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Section>

        <Section title="Route: base station ↔ field" icon={<Route size={14} />}
          hint="The drone flies these pins from the base (B) to the field entry (F), each at its own height and speed. Coming home, after the field, when the tank runs dry, or after any stop, it flies the same pins in reverse. Drag a pin to move it, press + on the line or 'Add pins' to add one.">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 items-end">
            <Num label="Default height" unit="m" value={params.transit_altitude_m} step={1} min={5} max={MAX_ALT_M}
              onChange={(v) => set('transit_altitude_m', v)} />
            <Num label="Default speed" unit="m/s" value={params.transit_speed_mps} step={0.5} min={1} max={15}
              onChange={(v) => set('transit_speed_mps', v)} />
            <button type="button" onClick={() => editRoute((r) => r.map((p) => ({ ...p, alt_m: params.transit_altitude_m })))}
              className="btn-secondary !py-1.5 text-xs">Set all pins to {params.transit_altitude_m} m</button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => { setDrawing(false); setAddPinMode((a) => !a) }}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border flex items-center gap-1.5 ${addPinMode
                ? 'bg-amber-500 text-black border-amber-500' : 'bg-white border-neutral-300 text-neutral-700 hover:border-neutral-500'}`}>
              <Plus size={12} /> {addPinMode ? 'Click the map to add pins (click here when done)' : 'Add pins'}
            </button>
            <button type="button" onClick={() => setPins(null)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold border bg-white border-neutral-300 text-neutral-700 hover:border-neutral-500 flex items-center gap-1.5">
              <Wand2 size={12} /> Auto path (straight)
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-neutral-500">
                  <th className="font-semibold py-1">Pin</th>
                  <th className="font-semibold">Position</th>
                  <th className="font-semibold">Height (m)</th>
                  <th className="font-semibold">Speed to it (m/s)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {route.map((p, i) => {
                  const fixed = i === 0 || i === route.length - 1
                  return (
                    <tr key={i} className="border-t border-neutral-100">
                      <td className="py-1 font-semibold whitespace-nowrap">{i === 0 ? 'B · Base' : i === route.length - 1 ? 'F · Field entry' : `Pin ${i}`}</td>
                      <td className="tabular-nums text-neutral-500 whitespace-nowrap pr-2">{p.lat.toFixed(6)}, {p.lng.toFixed(6)}</td>
                      <td className="w-20 pr-2">
                        <input className="input !py-1 !text-xs" type="number" min={5} max={MAX_ALT_M} step={1} value={p.alt_m}
                          onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) editRoute((r) => { r[i].alt_m = v; return r }) }} />
                      </td>
                      <td className="w-28 pr-2">
                        {i === 0 ? <span className="text-neutral-400">take-off</span> : (
                          <input className="input !py-1 !text-xs" type="number" min={1} max={15} step={0.5}
                            value={p.speed_mps ?? ''} placeholder={`${params.transit_speed_mps} (default)`}
                            onChange={(e) => {
                              const raw = e.target.value
                              editRoute((r) => { r[i].speed_mps = raw === '' ? null : Number(raw); return r })
                            }} />
                        )}
                      </td>
                      <td className="text-right">
                        {!fixed && (
                          <button type="button" title="Delete this pin" onClick={() => editRoute((r) => r.filter((_, j) => j !== i))}
                            className="p-1 rounded hover:bg-rose-50 text-rose-600"><Trash2 size={13} /></button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {st && (
            <p className="text-[11px] text-neutral-500 tabular-nums">
              {(st.routeLen / 1000).toFixed(2)} km each way · {st.oneWay.toFixed(1)} min each way · home by the same pins reversed
            </p>
          )}
        </Section>

        <Section title="Safety" icon={<ShieldCheck size={14} />}>
          <div className="grid grid-cols-2 gap-3">
            <Num label="Geofence margin" unit="m" value={params.fence_margin_m} step={5} min={10} max={200}
              onChange={(v) => set('fence_margin_m', v)} hint="keep-in area round the field and the whole route" />
          </div>
          <ul className="text-[11px] text-neutral-600 space-y-1 leading-snug">
            <li className="flex gap-1.5"><Info size={11} className="mt-0.5 shrink-0" />If the drone leaves the geofence, the job stops and it comes home along the route.</li>
            <li className="flex gap-1.5"><Info size={11} className="mt-0.5 shrink-0" />Tank dry, battery low or a stop: pump off, climb to the field-entry height, home by the pins in reverse, then back to the exact spot to carry on.</li>
            <li className="flex gap-1.5"><Info size={11} className="mt-0.5 shrink-0" />If the drone's computer or radio fails, the flight controller's SmartRTL retraces the path it flew.</li>
          </ul>
        </Section>
      </div>

      {/* ---------------------------------------------------------- map + results */}
      <div className="space-y-3 xl:sticky xl:top-4">
        <div className="h-[30rem] rounded-xl overflow-hidden border border-neutral-200 relative">
          <div className="absolute top-2 right-2 z-[1000] flex gap-1">
            {([['field', 'Field'], ['all', 'Whole route']] as const).map(([k, l]) => (
              <button key={k} type="button"
                onClick={(e) => e.currentTarget.closest('.relative')?.querySelector('.leaflet-container')
                  ?.dispatchEvent(new CustomEvent('planner-fit', { detail: k }))}
                className="px-2.5 py-1 rounded-md text-xs font-semibold bg-white/95 border border-neutral-300 shadow-sm hover:bg-white">
                {l}
              </button>
            ))}
          </div>
          <MapContainer center={boundary[0] ?? base} zoom={17} style={{ height: '100%', width: '100%' }} doubleClickZoom={!addPinMode}>
            <SatelliteTiles />
            <PlannerLayers
              boundary={boundary} plan={plan} zones={zones} route={route} fence={computed.fence ?? []} base={base}
              addPinMode={addPinMode} drawing={drawing}
              onMovePin={onMovePin} onInsertPin={onInsertPin} onZoneDrawn={onZoneDrawn} />
          </MapContainer>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-neutral-600">
          {[
            [COL.row, 'rows, sprayer on'], [COL.edge, 'edge loop'], [COL.turn, 'turns, sprayer off'],
            ['#9ca3af', 'hop over a zone (dashed)'], [COL.zone, 'no-spray zone + buffer'],
            [COL.route, 'base ↔ field route'], [COL.fence, 'geofence'],
          ].map(([c, l]) => (
            <span key={l} className="flex items-center gap-1.5"><span className="h-1 w-5 inline-block rounded" style={{ background: c }} /> {l}</span>
          ))}
        </div>

        {st && plan && (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <Tile icon={<Route size={11} />} label="Spray legs" value={String(plan.legs.length)}
              sub={`${(plan.working_length_m / 1000).toFixed(2)} km sprayed${plan.edge_leg_count ? ' incl. edge loop' : ''}`} />
            <Tile icon={<MapPin size={11} />} label="Area sprayed" value={`${st.sprayAcres.toFixed(2)} ac`}
              sub={st.zoneAcres > 0 ? `${st.zoneAcres.toFixed(2)} ac left out (zones)` : `${Number(field.area_acres).toFixed(2)} ac field`} />
            <Tile icon={<Timer size={11} />} label="Flight time" value={`${(st.sprayMin + st.oneWay * 2 * st.sorties).toFixed(0)} min`}
              sub={`${st.sprayMin.toFixed(0)} spraying + ${(st.oneWay * 2 * st.sorties).toFixed(0)} to and from base`} />
            <Tile icon={<Droplets size={11} />} label="Liquid" value={`${st.litres.toFixed(1)} L`}
              sub={`${st.sorties} tank${st.sorties === 1 ? '' : 's'} of ${params.tank_capacity_l} L`} />
            <Tile icon={<Gauge size={11} />} label="Pump flow needed" value={`${st.flow.toFixed(2)} L/min`}
              sub={`max ${params.pump_max_lpm} L/min`} warn={st.flow > params.pump_max_lpm} />
            <Tile icon={<Compass size={11} />} label="Rows" value={`${plan.angle_deg}°`}
              sub={`${plan.spacing_m.toFixed(2)} m apart`} />
          </div>
        )}

        <div className={`rounded-xl border px-3 py-2.5 ${computed.problems.length === 0
          ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'}`}>
          <p className={`text-xs font-bold flex items-center gap-1.5 ${computed.problems.length === 0 ? 'text-emerald-800' : 'text-rose-800'}`}>
            {computed.problems.length === 0 ? <ShieldCheck size={13} /> : <AlertTriangle size={13} />}
            {computed.problems.length === 0 ? 'Mission checks passed: ready to save' : `Fix ${computed.problems.length} problem${computed.problems.length === 1 ? '' : 's'} before saving`}
          </p>
          <ul className="mt-1.5 space-y-0.5">
            {computed.problems.map((m, i) => (
              <li key={`p${i}`} className="text-[11px] text-rose-700 flex items-start gap-1"><AlertTriangle size={10} className="mt-0.5 shrink-0" />{m}</li>
            ))}
            {computed.warnings.map((m, i) => (
              <li key={`w${i}`} className="text-[11px] text-neutral-600 flex items-start gap-1"><Info size={10} className="mt-0.5 shrink-0" />{m}</li>
            ))}
            {computed.problems.length === 0 && computed.check?.notes.map((m, i) => (
              <li key={`n${i}`} className="text-[11px] text-emerald-800 flex items-start gap-1"><CheckCircle2 size={10} className="mt-0.5 shrink-0" />{m}</li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  )
}
