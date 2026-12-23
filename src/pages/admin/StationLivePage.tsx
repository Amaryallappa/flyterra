/**
 * Live base-station console — /admin/stations/:id/live
 *
 * What the station and its drone are doing RIGHT NOW. One fetch per table to
 * seed, then Supabase Realtime drives every change; there is no polling loop
 * (the only interval here is a 1 s clock used to age the heartbeat, which
 * touches no network). If the heartbeat goes quiet the screen says so with the
 * age rather than presenting the last numbers as live.
 */
import { useEffect, useMemo, useState } from 'react'
import { useParams, Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { MapContainer, TileLayer, Polygon, Polyline, Marker, Popup, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import {
  Loader2, Radio, AlertTriangle, Droplets, FlaskConical, Fan, DoorOpen, DoorClosed,
  BatteryCharging, Plane, Gauge, Navigation, CheckCircle2, Clock, CircleDashed,
  ArrowLeft, Wifi, WifiOff, SprayCan, Scale, Activity, PlugZap,
} from 'lucide-react'
import {
  telemetryApi, subscribeStationState, subscribeDroneState, subscribeStationOperations,
  subscribeStationTanks, subscribeDispenseLogs, subscribeFlightLogs,
  stationPhaseLabel, activePumps, chargerSlots, liveTankMl, pumpCartridgeIndex,
  ageMs, ageText, STALE_HEARTBEAT_MS,
  type StationState, type DroneStateRow, type OperationLive, type FlightPoint,
} from '@/api/telemetry'
import { rulesApi, type StationTank, type DispenseLog } from '@/api/chemicals'
import { supabaseErrorMsg } from '@/api/supabase'

const DEFAULT_CENTER: [number, number] = [20.5937, 78.9629]
const TRAIL_MAX = 400
const DOSE_FEED_MAX = 40

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null
  const x = Number(v)
  return Number.isFinite(x) ? x : null
}
const fmt = (v: unknown, dp = 1, unit = '') => {
  const x = num(v)
  return x == null ? '—' : `${x.toFixed(dp)}${unit}`
}

type RawCoord = [number, number] | { lat: number; lng: number }
function toLatLng(c: RawCoord): [number, number] {
  return Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [Number(c.lat), Number(c.lng)]
}

/* ---------------------------------------------------------------- bits */

function Tile({ label, value, sub, icon, tone = 'normal' }: {
  label: string; value: string; sub?: string; icon?: React.ReactNode
  tone?: 'normal' | 'warn' | 'bad' | 'good'
}) {
  const cls = tone === 'bad' ? 'text-rose-600' : tone === 'warn' ? 'text-amber-600'
    : tone === 'good' ? 'text-emerald-600' : 'text-neutral-800'
  return (
    <div className="bg-neutral-50 rounded-lg px-3 py-2 border border-neutral-100">
      <p className="text-[10px] text-neutral-400 uppercase tracking-wide leading-tight flex items-center gap-1">
        {icon}{label}
      </p>
      <p className={`text-sm font-bold tabular-nums leading-tight mt-0.5 ${cls}`}>{value}</p>
      {sub && <p className="text-[10px] text-neutral-400 leading-tight mt-0.5">{sub}</p>}
    </div>
  )
}

function Meter({ label, pct, text, tone }: {
  label: string; pct: number; text: string; tone: 'good' | 'warn' | 'bad' | 'unknown'
}) {
  const bar = tone === 'bad' ? 'bg-rose-500' : tone === 'warn' ? 'bg-amber-500'
    : tone === 'good' ? 'bg-emerald-500' : 'bg-neutral-300'
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] uppercase tracking-wide text-neutral-400 font-semibold">{label}</span>
        <span className="text-xs font-bold tabular-nums text-neutral-700">{text}</span>
      </div>
      <div className="h-2 rounded-full bg-neutral-100 overflow-hidden">
        <div className={`h-full rounded-full transition-all duration-500 ${bar}`}
          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      </div>
    </div>
  )
}

function droneIcon(headingDeg: number, spraying: boolean, stale: boolean): L.DivIcon {
  const fill = stale ? '#a1a1aa' : spraying ? '#0284c7' : '#18181B'
  return L.divIcon({
    className: '', iconSize: [34, 34], iconAnchor: [17, 17],
    html: `<div style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;">
      <div style="position:absolute;width:34px;height:34px;border-radius:9999px;background:${fill}1f;border:1px solid ${fill}55;"></div>
      <svg width="20" height="20" viewBox="0 0 24 24" style="transform:rotate(${headingDeg}deg);">
        <path d="M12 2 L19 21 L12 16.5 L5 21 Z" fill="${fill}" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round"/>
      </svg></div>`,
  })
}

function stationIcon(): L.DivIcon {
  return L.divIcon({
    className: '', iconSize: [22, 22], iconAnchor: [11, 11],
    html: `<div style="width:22px;height:22px;border-radius:6px;background:#fff;border:2px solid #18181B;
      display:flex;align-items:center;justify-content:center;">
      <div style="width:8px;height:8px;background:#18181B;border-radius:2px;"></div></div>`,
  })
}

function Follow({ position, follow }: { position: [number, number] | null; follow: boolean }) {
  const map = useMap()
  useEffect(() => {
    if (!follow || !position) return
    map.panTo(position, { animate: true, duration: 0.5 })
  }, [map, follow, position?.[0], position?.[1]])  // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

/* ------------------------------------------------- handshake sequence */

type StepTone = 'done' | 'active' | 'waiting' | 'fault'

function Step({ n, title, detail, tone }: { n: number; title: string; detail: string; tone: StepTone }) {
  const ring = tone === 'done' ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
    : tone === 'active' ? 'bg-sky-50 border-sky-300 text-sky-700 ring-2 ring-sky-200'
    : tone === 'fault' ? 'bg-rose-50 border-rose-200 text-rose-700'
    : 'bg-neutral-50 border-neutral-200 text-neutral-400'
  const Icon = tone === 'done' ? CheckCircle2 : tone === 'active' ? Activity
    : tone === 'fault' ? AlertTriangle : CircleDashed
  return (
    <div className={`flex-1 min-w-[150px] rounded-xl border px-3 py-2.5 ${ring}`}>
      <p className="text-[10px] font-bold uppercase tracking-wide flex items-center gap-1">
        <Icon size={12} className={tone === 'active' ? 'animate-pulse' : ''} /> Step {n}
      </p>
      <p className="text-sm font-semibold mt-1 leading-tight">{title}</p>
      <p className="text-[11px] mt-0.5 leading-snug opacity-80">{detail}</p>
    </div>
  )
}

/** The station↔drone refill handshake, read out of the operation's flags in the
 *  order the two machines actually run it. This loop IS the product, so it is
 *  spelled out rather than shown as seven raw booleans. */
function Handshake({ op }: { op: OperationLive }) {
  const cycle = op.refill_cycle ?? 0
  const loaded = (op.load_seq ?? 0) > (op.returned_seq ?? 0)
  const steps: Array<{ title: string; detail: string; tone: StepTone }> = [
    {
      title: op.drone_requests_refill ? 'Drone asked for a refill' : 'Flying / no request',
      detail: op.drone_requests_refill
        ? `Tank down to ${fmt(op.tank_level_l, 1, ' L')} — refill requested.`
        : `Tank ${fmt(op.tank_level_l, 1, ' L')}. No refill pending.`,
      tone: op.drone_requests_refill ? 'active' : (cycle > 0 ? 'done' : 'waiting'),
    },
    {
      title: op.drone_docked ? 'Drone docked on the pad' : 'Returning to base',
      detail: op.drone_docked ? 'Weight on pad, roof clear.' : 'Pad empty — waiting for the aircraft.',
      tone: op.drone_docked ? 'done' : op.drone_requests_refill ? 'active' : 'waiting',
    },
    {
      title: op.cleaning_water_ready
        ? (op.cleaning_complete ? 'Lines cleaned' : 'Cleaning the lines')
        : 'Cleaning not started',
      detail: op.cleaning_complete
        ? 'Flush water drained, cartridge lines clear.'
        : op.cleaning_water_ready ? 'Clean water staged, flushing now.' : 'Waiting for clean water.',
      tone: op.cleaning_complete ? 'done' : op.cleaning_water_ready ? 'active' : 'waiting',
    },
    {
      title: op.station_ready ? 'Station ready — mix loaded' : 'Mixing the next load',
      detail: op.station_ready
        ? `Ready since ${op.station_ready_at ? new Date(op.station_ready_at).toLocaleTimeString() : '—'}${op.load_area_acres ? ` · load covers ${fmt(op.load_area_acres, 2, ' ac')}` : ''}`
        : 'Water and cartridge doses still going in.',
      tone: op.station_fault ? 'fault' : op.station_ready ? 'done' : 'active',
    },
    {
      title: loaded ? `Load ${op.load_seq} handed to the drone` : 'Waiting for pick-up',
      detail: `load_seq ${op.load_seq ?? 0} · returned_seq ${op.returned_seq ?? 0}${loaded ? ' — drone holds this load' : ' — in step'}`,
      tone: loaded ? 'active' : (op.load_seq ?? 0) > 0 ? 'done' : 'waiting',
    },
  ]
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {steps.map((s, i) => <Step key={i} n={i + 1} {...s} />)}
      </div>
      {(op.station_fault || op.drone_fault) && (
        <div className="mt-3 flex items-start gap-2 text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>
            {op.station_fault && <><strong>Station fault:</strong> {op.station_fault}<br /></>}
            {op.drone_fault && <><strong>Drone fault:</strong> {op.drone_fault}</>}
          </span>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------- dose verdicts */

function verdictBadge(v: DispenseLog['verdict']) {
  if (v === 'Failed') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold
                       bg-rose-600 text-white border border-rose-700 animate-pulse">
        <AlertTriangle size={11} /> FAILED
      </span>
    )
  }
  if (v === 'Deviation_Warning') return <span className="badge-yellow">Deviation</span>
  if (v === 'Aborted') return <span className="badge-gray">Aborted</span>
  return <span className="badge-green">Verified</span>
}

/* ============================================================== page */

export default function StationLivePage() {
  const { id } = useParams<{ id: string }>()
  const stationId = Number(id)

  /* -- seed fetches (no refetchInterval: Realtime keeps these current) -- */
  const stationQ = useQuery({
    queryKey: ['station-meta', stationId],
    queryFn: () => telemetryApi.getStation(stationId),
    enabled: Number.isFinite(stationId),
  })
  const stateQ = useQuery({
    queryKey: ['station-state', stationId],
    queryFn: () => telemetryApi.getStationState(stationId),
    enabled: Number.isFinite(stationId),
  })
  const tanksQ = useQuery({
    queryKey: ['station-tanks-live', stationId],
    queryFn: () => telemetryApi.listStationTanks(stationId),
    enabled: Number.isFinite(stationId),
  })
  const opQ = useQuery({
    queryKey: ['station-operation', stationId],
    queryFn: () => telemetryApi.getLiveOperation(stationId),
    enabled: Number.isFinite(stationId),
  })
  const dronesQ = useQuery({
    queryKey: ['station-drones', stationId],
    queryFn: () => telemetryApi.listDronesForStation(stationId),
    enabled: Number.isFinite(stationId),
  })
  const dispenseQ = useQuery({
    queryKey: ['station-dispenses', stationId],
    queryFn: () => telemetryApi.listDispenses(stationId, DOSE_FEED_MAX),
    enabled: Number.isFinite(stationId),
  })
  const rulesQ = useQuery({ queryKey: ['drone-rules'], queryFn: rulesApi.get, staleTime: 5 * 60_000 })

  /* ------------------------------- live mirrors fed by Realtime ------- */
  const [st, setSt] = useState<StationState | null>(null)
  const [tanks, setTanks] = useState<StationTank[]>([])
  const [op, setOp] = useState<OperationLive | null>(null)
  const [doses, setDoses] = useState<DispenseLog[]>([])
  const [drone, setDrone] = useState<DroneStateRow | null>(null)
  const [trail, setTrail] = useState<Array<[number, number]>>([])
  const [events, setEvents] = useState(0)

  useEffect(() => { if (stateQ.data !== undefined) setSt(stateQ.data) }, [stateQ.data])
  useEffect(() => { if (tanksQ.data) setTanks(tanksQ.data) }, [tanksQ.data])
  useEffect(() => { if (opQ.data !== undefined) setOp(opQ.data) }, [opQ.data])
  useEffect(() => { if (dispenseQ.data) setDoses(dispenseQ.data) }, [dispenseQ.data])

  const droneId = dronesQ.data?.[0]?.drone_id ?? null
  const droneMeta = dronesQ.data?.[0] ?? null

  const droneStateQ = useQuery({
    queryKey: ['drone-state-live', droneId],
    queryFn: () => telemetryApi.getDroneState(droneId as number),
    enabled: droneId != null,
  })
  const trailQ = useQuery({
    queryKey: ['drone-trail', droneId],
    queryFn: () => telemetryApi.listFlightTrail(droneId as number, TRAIL_MAX),
    enabled: droneId != null,
  })
  useEffect(() => { if (droneStateQ.data !== undefined) setDrone(droneStateQ.data) }, [droneStateQ.data])
  useEffect(() => {
    if (!trailQ.data) return
    setTrail(trailQ.data
      .filter((p) => p.gps_lat != null && p.gps_lng != null)
      .map((p): [number, number] => [Number(p.gps_lat), Number(p.gps_lng)]))
  }, [trailQ.data])

  /* name lookup so a Realtime dispense row can still show its chemical */
  const chemNameByTank = useMemo(() => {
    const m = new Map<number, string>()
    for (const t of tanks) if (t.chemicals?.chemical_name) m.set(t.tank_id, t.chemicals.chemical_name)
    return m
  }, [tanks])

  /* ------------------------------------------- Realtime subscriptions */
  useEffect(() => {
    if (!Number.isFinite(stationId)) return
    const offs = [
      subscribeStationState(stationId, (r) => { setSt(r); setEvents((n) => n + 1) }),
      subscribeStationTanks(stationId, (r) => {
        setEvents((n) => n + 1)
        setTanks((prev) => prev.map((t) => t.tank_id === r.tank_id
          ? { ...t, ...r, chemicals: t.chemicals }   // keep the joined chemical
          : t))
      }),
      subscribeStationOperations(stationId, (r) => {
        setEvents((n) => n + 1)
        setOp((prev) => (prev && prev.operation_id !== r.operation_id && r.status === 'Completed')
          ? prev
          : { ...(prev ?? {} as OperationLive), ...r, fields: prev?.fields ?? null })
      }),
      subscribeDispenseLogs(stationId, (r) => {
        setEvents((n) => n + 1)
        setDoses((prev) => [{
          ...r,
          chemicals: r.chemicals ?? (r.tank_id != null && chemNameByTank.has(r.tank_id)
            ? { chemical_name: chemNameByTank.get(r.tank_id) as string } : null),
        }, ...prev].slice(0, DOSE_FEED_MAX))
      }),
    ]
    return () => { offs.forEach((off) => off()) }
  }, [stationId, chemNameByTank])

  useEffect(() => {
    if (droneId == null) return
    const offs = [
      subscribeDroneState(droneId, (r) => { setDrone(r); setEvents((n) => n + 1) }),
      subscribeFlightLogs(droneId, (p: FlightPoint) => {
        if (p.gps_lat == null || p.gps_lng == null) return
        const pt: [number, number] = [Number(p.gps_lat), Number(p.gps_lng)]
        setTrail((prev) => [...prev, pt].slice(-TRAIL_MAX))
      }),
    ]
    return () => { offs.forEach((off) => off()) }
  }, [droneId])

  /* ------------------------------------------- clock, for staleness only */
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])

  const [follow, setFollow] = useState(true)

  /* ------------------------------------------------------- derivations */
  const stationHbAge = ageMs(st?.last_heartbeat, now)
  const stationStale = stationHbAge == null || stationHbAge > STALE_HEARTBEAT_MS
  const droneHbAge = ageMs(drone?.last_heartbeat, now)
  const droneStale = droneHbAge == null || droneHbAge > STALE_HEARTBEAT_MS

  const rules = rulesQ.data
  // The station's bulk reservoir, not the drone's 30 L spray tank. Reading the
  // reservoir level against drone_rules.tank_capacity_l showed "1000.0 / 30.0 L".
  const waterCapacity = num(stationQ.data?.water_capacity_l)
  const droneTankCapacity = num(rules?.tank_capacity_l)
  const phase = stationPhaseLabel(st, tanks, waterCapacity)
  const pumps = activePumps(st?.pumps_active)
  const slots = chargerSlots(st?.charger_status)

  const boundary = useMemo<Array<[number, number]>>(() => {
    const raw = op?.fields?.boundary_coordinates as RawCoord[] | undefined | null
    if (!Array.isArray(raw)) return []
    return raw.map(toLatLng).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
  }, [op?.fields?.boundary_coordinates])

  const dronePos = useMemo<[number, number] | null>(() => {
    const la = num(drone?.gps_lat), lo = num(drone?.gps_lng)
    return la != null && lo != null ? [la, lo] : null
  }, [drone?.gps_lat, drone?.gps_lng])

  const stationPos = useMemo<[number, number] | null>(() => {
    const la = num(stationQ.data?.last_known_lat), lo = num(stationQ.data?.last_known_lng)
    return la != null && lo != null ? [la, lo] : null
  }, [stationQ.data?.last_known_lat, stationQ.data?.last_known_lng])

  const center = dronePos ?? stationPos ?? (boundary[0] ?? DEFAULT_CENTER)
  const heading = num(drone?.heading_deg) ?? 0
  const icon = useMemo(() => droneIcon(heading, drone?.spraying === true, droneStale),
    [heading, drone?.spraying, droneStale])

  if (!Number.isFinite(stationId)) {
    return <div className="card text-rose-600">That is not a station id.</div>
  }
  if (stationQ.isLoading) {
    return <div className="flex justify-center py-16"><Loader2 className="animate-spin text-neutral-400" size={26} /></div>
  }
  if (stationQ.isError) {
    return (
      <div className="card border-rose-200 bg-rose-50 text-rose-700">
        <p className="font-semibold">Could not load this station.</p>
        <p className="text-sm mt-1">{supabaseErrorMsg(stationQ.error)}</p>
      </div>
    )
  }

  const station = stationQ.data
  const waterL = num(st?.water_level_l)
  const waterPct = waterCapacity && waterL != null ? (waterL / waterCapacity) * 100 : 0
  const coverText = !st?.cover_position ? 'Not reported'
    : st.cover_position === 'fault' ? 'Fault'
    : st.cover_position.replace(/^./, (c) => c.toUpperCase())
  const droneTankL = num(drone?.tank_level_l)
  const droneTankPct = droneTankCapacity && droneTankL != null
    ? (droneTankL / droneTankCapacity) * 100 : 0

  return (
    <div className="space-y-5">
      {/* ─ header ─ */}
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/admin/stations" className="text-neutral-400 hover:text-neutral-700 p-1.5 rounded-lg hover:bg-neutral-100">
          <ArrowLeft size={18} />
        </Link>
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-neutral-900 flex items-center gap-2 flex-wrap">
            <Radio size={20} className="text-neutral-400" />
            {station?.station_serial_no}
            <span className={station?.status === 'Active' ? 'badge-green' : station?.status === 'Maintenance' ? 'badge-yellow' : 'badge-red'}>
              {station?.status}
            </span>
            {st?.online
              ? <span className="badge-blue flex items-center gap-1"><Wifi size={10} /> Reporting</span>
              : <span className="badge-gray flex items-center gap-1"><WifiOff size={10} /> Offline</span>}
          </h1>
          <p className="text-sm text-neutral-500 mt-0.5">
            Live console · {events} realtime update{events === 1 ? '' : 's'} received this session
          </p>
        </div>
      </div>

      {/* ─ staleness, loudly ─ */}
      {stationStale ? (
        <div data-testid="station-stale" className="flex items-start gap-2 bg-amber-50 border border-amber-300 text-amber-900 rounded-xl px-4 py-3">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="text-sm">
            <strong>Stale link — this screen is not live.</strong>{' '}
            Station heartbeat {stationHbAge == null ? 'never received' : ageText(stationHbAge)}
            {stationHbAge != null && ` (${(stationHbAge / 1000).toFixed(0)}s, threshold ${STALE_HEARTBEAT_MS / 1000}s)`}.
            Everything below is the last value the station reported, not what it is doing now.
          </span>
        </div>
      ) : (
        <p data-testid="station-live" className="text-xs text-emerald-700 flex items-center gap-1.5">
          <Clock size={11} /> Station heartbeat {ageText(stationHbAge)} · state written {ageText(ageMs(st?.updated_at, now))}
        </p>
      )}

      {st?.last_error && (
        <div className="flex items-start gap-2 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl px-4 py-3">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <span className="text-sm"><strong>Last error:</strong> {st.last_error}</span>
        </div>
      )}

      <div className="grid lg:grid-cols-2 gap-5">
        {/* ══════════════════ station ══════════════════ */}
        <div className="space-y-5">
          <div className="card">
            <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400">Station is doing</p>
            <p data-testid="phase-title" className="text-2xl font-bold text-neutral-900 mt-1 leading-tight">{phase.title}</p>
            {phase.detail && <p className="text-sm text-neutral-500 mt-1">{phase.detail}</p>}

            <div className="mt-4 space-y-3">
              <Meter label="Station water reservoir" pct={waterPct}
                text={waterCapacity && waterL != null
                  ? `${waterL.toFixed(1)} / ${waterCapacity.toFixed(1)} L`
                  : waterL != null ? `${waterL.toFixed(1)} L` : '—'}
                tone={waterL == null ? 'unknown' : waterPct < 10 ? 'bad' : waterPct < 30 ? 'warn' : 'good'} />
              {/* The other vessel: what the aircraft is actually carrying. */}
              <Meter label="Drone spray tank" pct={droneTankPct}
                text={droneTankL != null
                  ? `${droneTankL.toFixed(1)}${droneTankCapacity ? ` / ${droneTankCapacity.toFixed(1)}` : ''} L`
                  : '—'}
                tone={droneTankL == null ? 'unknown'
                  : droneTankPct < 8 ? 'bad' : droneTankPct < 25 ? 'warn' : 'good'} />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4">
              <Tile label="Covers" value={coverText}
                icon={st?.roof_open ? <DoorOpen size={10} /> : <DoorClosed size={10} />}
                sub={station?.cover_open_time ? `Opens daily at ${station.cover_open_time}` : undefined}
                tone={st?.cover_position === 'fault' ? 'bad' : st?.roof_open ? 'good' : 'normal'} />
              <Tile label="Drone docked" value={st?.drone_docked ? 'Yes' : 'No'} icon={<Plane size={10} />}
                tone={st?.drone_docked ? 'good' : 'normal'} />
              <Tile label="Pumps running" value={pumps.length ? String(pumps.length) : 'None'} icon={<Fan size={10} />}
                sub={pumps.length ? pumps.join(', ') : undefined}
                tone={pumps.length ? 'good' : 'normal'} />
              <Tile label="Booking" value={st?.booking_id ? `#${st.booking_id}` : '—'} icon={<Activity size={10} />}
                sub={st?.operation_id ? `op ${st.operation_id}` : undefined} />
            </div>
            {st?.cover_note && <p className="text-xs text-neutral-500 mt-3">Covers: {st.cover_note}</p>}

            {pumps.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {pumps.map((p) => {
                  const idx = pumpCartridgeIndex(p)
                  const chem = idx == null ? null : tanks.find((t) => t.tank_index === idx)?.chemicals?.chemical_name
                  return (
                    <span key={p} className="badge-blue flex items-center gap-1">
                      <Fan size={10} className="animate-spin" style={{ animationDuration: '2s' }} />
                      {p}{chem ? ` — ${chem}` : ''}
                    </span>
                  )
                })}
              </div>
            )}
          </div>

          {/* cartridges */}
          <div className="card">
            <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
              <FlaskConical size={12} /> Cartridges ({tanks.length})
            </p>
            {tanksQ.isLoading ? (
              <div className="py-6 flex justify-center"><Loader2 className="animate-spin text-neutral-300" size={18} /></div>
            ) : tanks.length === 0 ? (
              <p className="text-sm text-neutral-400 py-4">No cartridges configured for this station yet.</p>
            ) : (
              <div className="grid sm:grid-cols-2 gap-3 mt-3">
                {tanks.map((t) => {
                  const cap = Number(t.capacity_ml) || 1
                  const sensor = liveTankMl(st?.tank_levels ?? null, t.tank_index)
                  const vol = sensor ?? Number(t.current_volume_ml)
                  const pct = (vol / cap) * 100
                  const low = vol <= Number(t.low_level_ml)
                  const active = pumps.some((p) => pumpCartridgeIndex(p) === t.tank_index)
                  return (
                    <div key={t.tank_id}
                      className={`rounded-xl border px-3 py-2.5 ${active ? 'border-sky-300 bg-sky-50/60' : 'border-neutral-200'}`}>
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-semibold text-neutral-800 truncate">
                          #{t.tank_index} {t.chemicals?.chemical_name ?? <span className="text-neutral-400 font-normal">empty bay</span>}
                        </p>
                        {active && <span className="badge-blue text-[10px]">dosing</span>}
                        {!t.is_enabled && <span className="badge-gray text-[10px]">disabled</span>}
                      </div>
                      <div className="mt-2">
                        <Meter label="" pct={pct}
                          text={`${(vol / 1000).toFixed(2)} L · ${pct.toFixed(0)}%`}
                          tone={low ? 'bad' : pct < 25 ? 'warn' : 'good'} />
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1.5 text-[10px] text-neutral-400">
                        <span className="flex items-center gap-1"><Scale size={9} />
                          {t.last_weight_g == null ? 'no weight' : `${Number(t.last_weight_g).toFixed(0)} g`}
                          {t.last_weight_at ? ` · ${ageText(ageMs(t.last_weight_at, now))}` : ''}
                        </span>
                        <span>ρ {t.chemicals?.density_kg_per_l ? `${Number(t.chemicals.density_kg_per_l).toFixed(3)} kg/L` : '—'}</span>
                        {sensor != null && <span className="text-sky-600">live sensor</span>}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* chargers */}
          <div className="card">
            <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
              <BatteryCharging size={12} /> Charger slots
            </p>
            {slots.length === 0 ? (
              <p className="text-sm text-neutral-400 py-3">The station has not reported any charger slots.</p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3">
                {slots.map((s) => (
                  <Tile key={s.slot} label={`Slot ${s.slot}`} value={s.status}
                    icon={<PlugZap size={10} />}
                    sub={[s.charge_pct != null ? `${s.charge_pct}%` : null,
                         s.voltage != null ? `${s.voltage.toFixed(1)} V` : null,
                         s.battery_serial ?? null].filter(Boolean).join(' · ') || undefined}
                    tone={/charg/i.test(s.status) ? 'good' : /fault|error/i.test(s.status) ? 'bad' : 'normal'} />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ══════════════════ drone ══════════════════ */}
        <div className="space-y-5">
          <div className="card">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
                <Plane size={12} /> Drone {droneMeta?.drone_serial_no ?? '—'}
              </p>
              <button onClick={() => setFollow((f) => !f)}
                className="text-[11px] font-medium text-neutral-500 hover:text-neutral-800 flex items-center gap-1">
                <Navigation size={11} /> {follow ? 'Following' : 'Free pan'}
              </button>
            </div>

            {droneId == null ? (
              <p className="text-sm text-neutral-400 py-4">
                No drone is assigned to this station, so there is no aircraft telemetry to show.
              </p>
            ) : (
              <>
                {droneStale && (
                  <div className="mt-3 flex items-start gap-2 bg-amber-50 border border-amber-300 text-amber-900 rounded-xl px-3 py-2">
                    <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                    <span className="text-xs">
                      <strong>Drone link stale.</strong> Heartbeat {droneHbAge == null ? 'never received' : ageText(droneHbAge)}.
                      These are last-reported values, not live flight data.
                    </span>
                  </div>
                )}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-3">
                  <Tile label="Phase" value={drone?.phase ?? '—'} tone="normal" />
                  <Tile label="Armed" value={drone?.armed ? 'ARMED' : 'Disarmed'}
                    tone={drone?.armed ? 'warn' : 'normal'} />
                  <Tile label="Mode" value={drone?.flight_mode ?? '—'} />
                  <Tile label="Spraying" value={drone?.spraying ? 'ON' : 'off'} icon={<SprayCan size={10} />}
                    tone={drone?.spraying ? 'good' : 'normal'} />
                  <Tile label="Battery" value={fmt(drone?.battery_pct, 0, '%')}
                    sub={drone?.battery_v != null ? `${Number(drone.battery_v).toFixed(1)} V` : undefined}
                    tone={num(drone?.battery_pct) == null ? 'normal'
                      : Number(drone?.battery_pct) < 25 ? 'bad' : Number(drone?.battery_pct) < 40 ? 'warn' : 'good'} />
                  <Tile label="Tank" value={fmt(drone?.tank_level_l, 1, ' L')} icon={<Droplets size={10} />} />
                  <Tile label="Waypoint"
                    value={drone?.wp_seq != null ? `${drone.wp_seq} of ${drone.wp_total ?? '?'}` : '—'} />
                  <Tile label="Ground speed" value={fmt(drone?.groundspeed_mps, 1, ' m/s')} icon={<Gauge size={10} />}
                    sub={`alt ${fmt(drone?.altitude_m, 1, ' m')}`} />
                </div>
              </>
            )}

            <div className="h-72 mt-4 rounded-xl overflow-hidden border border-neutral-200">
              <MapContainer center={center} zoom={16} style={{ height: '100%', width: '100%' }} zoomControl={false}>
                <TileLayer url="https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}" attribution="Google Satellite" />
                {boundary.length > 2 && (
                  <Polygon positions={boundary} pathOptions={{ color: '#22c55e', weight: 2, fillOpacity: 0.12 }}>
                    <Popup>{op?.fields?.field_name ?? 'Field'}</Popup>
                  </Polygon>
                )}
                {trail.length > 1 && (
                  <Polyline positions={trail} pathOptions={{ color: '#0284c7', weight: 2, opacity: 0.8 }} />
                )}
                {stationPos && (
                  <Marker position={stationPos} icon={stationIcon()}>
                    <Popup>{station?.station_serial_no} — base station</Popup>
                  </Marker>
                )}
                {dronePos && (
                  <Marker position={dronePos} icon={icon}>
                    <Popup>{droneMeta?.drone_serial_no} · {fmt(drone?.altitude_m, 1, ' m')} · {fmt(drone?.groundspeed_mps, 1, ' m/s')}</Popup>
                  </Marker>
                )}
                <Follow position={dronePos} follow={follow} />
              </MapContainer>
            </div>
            <p className="text-[10px] text-neutral-400 mt-1.5">
              Trail: last {trail.length} logged position{trail.length === 1 ? '' : 's'} from drone_flight_logs.
              {!dronePos && ' No GPS position reported yet.'}
            </p>
          </div>
        </div>
      </div>

      {/* ══════════════════ running job ══════════════════ */}
      <div className="card">
        <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400">Running job</p>
        {opQ.isLoading ? (
          <div className="py-6 flex justify-center"><Loader2 className="animate-spin text-neutral-300" size={18} /></div>
        ) : !op ? (
          <p className="text-sm text-neutral-400 py-4">This station has no operation on record yet.</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 mt-1">
              <h2 className="text-lg font-bold text-neutral-900">
                {op.fields?.field_name ?? `Field ${op.field_id}`}
              </h2>
              <span className={op.status === 'In_Progress' ? 'badge-blue'
                : op.status === 'Completed' ? 'badge-green'
                : op.status === 'Failed' ? 'badge-red'
                : op.status === 'Paused_Refill' ? 'badge-yellow' : 'badge-gray'}>
                {op.status.replace(/_/g, ' ')}
              </span>
              <span className="badge-gray">{op.current_phase.replace(/_/g, ' ')}</span>
              <span className="text-xs text-neutral-400">booking #{op.booking_id} · op {op.operation_id}</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mt-4">
              <Tile label="Sprayed" value={fmt(op.sprayed_acres, 2, ' ac')} tone="good" />
              <Tile label="Remaining" value={fmt(op.remaining_acres, 2, ' ac')}
                tone={Number(op.remaining_acres) > 0 ? 'warn' : 'good'} />
              <Tile label="Sorties flown" value={String(op.sorties_flown ?? 0)} />
              <Tile label="Refill cycle" value={String(op.refill_cycle ?? 0)} />
              <Tile label="Waypoint"
                value={`${op.resume_waypoint_index ?? 0} / ${op.total_waypoints ?? 0}`} />
            </div>

            <div className="mt-4">
              <Meter label="Spray progress" pct={Number(op.spray_progress_percent) || 0}
                text={`${(Number(op.spray_progress_percent) || 0).toFixed(1)}%`} tone="good" />
            </div>

            <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 mt-6 mb-2">
              Station ↔ drone refill handshake
            </p>
            <Handshake op={op} />
            <p className="text-[10px] text-neutral-400 mt-2">
              Operation row last written {ageText(ageMs(op.updated_at, now))}.
            </p>
          </>
        )}
      </div>

      {/* ══════════════════ dose verification ══════════════════ */}
      <div className="card">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
            <Scale size={12} /> Live dose verification
          </p>
          <Link to="/admin/verification" className="text-xs font-medium text-neutral-500 hover:text-neutral-900">
            Full audit trail →
          </Link>
        </div>
        {doses.length === 0 ? (
          <p className="text-sm text-neutral-400 py-4">
            No dose has been recorded for this station yet. Every chemical and water shot will appear here as it happens.
          </p>
        ) : (
          <div className="overflow-x-auto mt-3 -mx-2">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[10px] uppercase tracking-wide text-neutral-400 border-b border-neutral-200">
                  <th className="text-left font-semibold px-2 py-2">When</th>
                  <th className="text-left font-semibold px-2 py-2">Chemical</th>
                  <th className="text-right font-semibold px-2 py-2">Requested</th>
                  <th className="text-right font-semibold px-2 py-2">By steps</th>
                  <th className="text-right font-semibold px-2 py-2">By weight</th>
                  <th className="text-right font-semibold px-2 py-2">Deviation</th>
                  <th className="text-left font-semibold px-2 py-2">Verdict</th>
                </tr>
              </thead>
              <tbody>
                {doses.map((d) => {
                  const dev = num(d.deviation_percent)
                  const failed = d.verdict === 'Failed'
                  return (
                    <tr key={d.dispense_id}
                      className={`border-b border-neutral-100 ${failed ? 'bg-rose-50' : ''}`}>
                      <td className="px-2 py-2 text-xs text-neutral-500 whitespace-nowrap">
                        {new Date(d.started_at).toLocaleTimeString()}
                      </td>
                      <td className="px-2 py-2">
                        <span className="font-medium text-neutral-800">
                          {d.chemicals?.chemical_name ?? (d.kind === 'Water' ? 'Water' : d.kind === 'Flush_Water' ? 'Flush water' : '—')}
                        </span>
                        {d.station_tanks?.tank_index != null && (
                          <span className="text-xs text-neutral-400"> · cartridge {d.station_tanks.tank_index}</span>
                        )}
                      </td>
                      <td className="px-2 py-2 text-right tabular-nums">{fmt(d.requested_ml, 1)} mL</td>
                      <td className="px-2 py-2 text-right tabular-nums text-neutral-600">{fmt(d.volume_by_steps_ml, 1)}</td>
                      <td className="px-2 py-2 text-right tabular-nums text-neutral-600">{fmt(d.volume_by_weight_ml, 1)}</td>
                      <td className={`px-2 py-2 text-right tabular-nums font-semibold ${
                        dev == null ? 'text-neutral-400'
                        : Math.abs(dev) > Number(d.hard_limit_percent) ? 'text-rose-700'
                        : Math.abs(dev) > Number(d.tolerance_percent) ? 'text-amber-600' : 'text-emerald-700'}`}>
                        {dev == null ? '—' : `${dev > 0 ? '+' : ''}${dev.toFixed(2)}%`}
                      </td>
                      <td className="px-2 py-2">
                        {verdictBadge(d.verdict)}
                        {d.failure_reason && <p className="text-[11px] text-rose-700 mt-0.5">{d.failure_reason}</p>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
