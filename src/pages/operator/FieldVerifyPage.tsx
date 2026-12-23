/**
 * Field verification — /operator/fields
 *
 * Two routes to the same outcome. The operator can still upload `.waypoints`
 * files produced elsewhere, or let the built-in planner build them from the
 * stored boundary: a boustrophedon coverage path plus the base↔field transits,
 * written as QGC WPL 110 into the `missions` bucket and committed through
 * `operator-actions` `verify_field`.
 *
 * The planner exists because the missions already stored for this customer have
 * two faults: the spray legs fly at 100 m while the transits are at 2 m (exactly
 * backwards), and not one of them contains a DO_SPRAYER (216) command, so the
 * pump never switches on. Generated missions are re-read and checked for both
 * before anything is uploaded, and the verdict is shown on this page.
 */
import { useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { operatorApi } from '@/api/operator'
import { rulesApi, type DroneRules } from '@/api/chemicals'
import { MapContainer, Polygon, Polyline, Marker, Popup } from 'react-leaflet'
import { CardListSkeleton, ErrorState } from '@/components/ui'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import {
  Download, Upload, CheckCircle2, Clock, Loader2, ChevronDown, ChevronUp,
  Wand2, AlertTriangle, SprayCan, Route, Timer, Droplets, MapPin, ShieldCheck, Ruler,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { apiErrorMsg } from '@/api/client'
import {
  planCoverage, planTransit, reverseTransit, buildTransitMission, buildSprayMission,
  buildReturnMission, checkSprayMission, estimateMission,
  type CoveragePlan, type LatLon, type LatLonAlt, type MissionCheck, type MissionEstimate,
} from '@/utils/missionPlanner'

type RawCoord = [number, number] | { lat: number; lng: number }

interface Field {
  field_id: number; farmer_id: string; field_name: string; crop_type?: string
  area_acres: number; boundary_coordinates: RawCoord[]; created_at: string
  farmer_name?: string; farmer_mobile?: string
  farmers?: { full_name?: string; mobile_number?: string } | null
}

interface StationOpt {
  station_id: number; station_serial_no: string; status: string
  last_known_lat?: number | null; last_known_lng?: number | null
}

/** Normalise whatever the backend sends into Leaflet [lat, lng] tuples */
function toLatLng(c: RawCoord): [number, number] {
  return Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [Number(c.lat), Number(c.lng)]
}

function pinIcon(colour: string): L.DivIcon {
  return L.divIcon({
    className: '', iconSize: [20, 20], iconAnchor: [10, 10],
    html: `<div style="width:20px;height:20px;border-radius:6px;background:#fff;border:2px solid ${colour};
      display:flex;align-items:center;justify-content:center;">
      <div style="width:7px;height:7px;background:${colour};border-radius:2px;"></div></div>`,
  })
}

/* --------------------------------------------------------- param form */

interface PlanParams {
  spray_altitude_m: number
  transit_altitude_m: number
  spray_speed_mps: number
  transit_speed_mps: number
  swath_width_m: number
  swath_overlap_pct: number
  headland_m: number
  angle_deg: number | null
  tank_capacity_l: number
  spray_rate_l_per_acre: number
}

function paramsFromRules(r: DroneRules | null | undefined): PlanParams {
  return {
    spray_altitude_m:  Number(r?.spray_altitude_m  ?? 3),
    transit_altitude_m: Number(r?.transit_altitude_m ?? 30),
    spray_speed_mps:   Number(r?.spray_speed_mps   ?? 4),
    transit_speed_mps: Number(r?.transit_speed_mps ?? 8),
    swath_width_m:     Number(r?.swath_width_m     ?? 5),
    swath_overlap_pct: Number(r?.swath_overlap_pct ?? 15),
    headland_m:        Number(r?.headland_m        ?? 3),
    angle_deg: null,
    tank_capacity_l:   Number(r?.tank_capacity_l   ?? 16),
    spray_rate_l_per_acre: Number(r?.spray_rate_l_per_acre ?? 10),
  }
}

function Num({ label, value, onChange, step = 1, min, unit, hint }: {
  label: string; value: number; onChange: (v: number) => void
  step?: number; min?: number; unit?: string; hint?: string
}) {
  return (
    <div>
      <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wide mb-1">
        {label}{unit ? ` (${unit})` : ''}
      </label>
      <input className="input !py-2" type="number" step={step} min={min} value={value}
        onChange={(e) => onChange(Number(e.target.value))} />
      {hint && <p className="text-[10px] text-neutral-400 mt-0.5">{hint}</p>}
    </div>
  )
}

/* ------------------------------------------------------- planner panel */

interface Built {
  plan: CoveragePlan
  transitOut: LatLonAlt[]
  estimate: MissionEstimate
  check: MissionCheck
  text: { base_to_field: string; field_to_base: string; polygon_spray: string }
  counts: { base_to_field: number; field_to_base: number; polygon_spray: number }
}

function MissionPlanner({
  field, station, onBuilt, built,
}: {
  field: Field
  station: StationOpt | null
  onBuilt: (b: Built | null) => void
  built: Built | null
}) {
  const rulesQ = useQuery({ queryKey: ['drone-rules'], queryFn: rulesApi.get, staleTime: 5 * 60_000 })
  const [p, setP] = useState<PlanParams | null>(null)
  const [error, setError] = useState<string | null>(null)
  const params = p ?? paramsFromRules(rulesQ.data)
  const set = <K extends keyof PlanParams>(k: K, v: PlanParams[K]) =>
    setP({ ...params, [k]: v })

  const boundary = useMemo(() => (field.boundary_coordinates ?? []).map(toLatLng), [field.boundary_coordinates])
  const basePos: LatLon | null = station?.last_known_lat != null && station?.last_known_lng != null
    ? [Number(station.last_known_lat), Number(station.last_known_lng)] : null

  const build = () => {
    setError(null)
    try {
      if (boundary.length < 3) throw new Error('This field has fewer than three boundary points.')
      if (!basePos) throw new Error('The selected base station has no location set, so no transit can be planned. Set its coordinates in Admin → Stations first.')
      if (params.transit_altitude_m <= params.spray_altitude_m) {
        throw new Error('Transit altitude must be above spray altitude — spraying is the LOW leg.')
      }

      const plan = planCoverage(boundary, {
        swath_width_m: params.swath_width_m,
        overlap_pct: params.swath_overlap_pct,
        headland_m: params.headland_m,
        angle_deg: params.angle_deg,
      })
      if (!plan.passes.length) throw new Error(plan.warnings[0] ?? 'No spray pass fits inside this boundary.')

      const entry = plan.passes[0].points[0]
      const transitOut = planTransit(
        basePos[0], basePos[1], entry[0], entry[1],
        params.transit_altitude_m, Math.min(params.transit_altitude_m, 10),
      )
      const b2f = buildTransitMission(basePos, transitOut, { speed_mps: params.transit_speed_mps })
      const spray = buildSprayMission(basePos, plan.passes, params.spray_altitude_m, params.spray_speed_mps, {
        transit_speed_mps: params.transit_speed_mps,
      })
      const f2b = buildReturnMission(basePos, reverseTransit(transitOut), {
        speed_mps: params.transit_speed_mps, final: 'rtl',
      })

      const check = checkSprayMission(spray, params.spray_altitude_m, params.transit_altitude_m)
      const estimate = estimateMission({
        plan, transitOut,
        spray_speed_mps: params.spray_speed_mps,
        transit_speed_mps: params.transit_speed_mps,
        spray_rate_l_per_acre: params.spray_rate_l_per_acre,
        tank_capacity_l: params.tank_capacity_l,
        area_acres: Number(field.area_acres) || plan.field_area_acres,
      })

      onBuilt({
        plan, transitOut, estimate, check,
        text: {
          base_to_field: b2f.toText(),
          field_to_base: f2b.toText(),
          polygon_spray: spray.toText(),
        },
        counts: { base_to_field: b2f.length, field_to_base: f2b.length, polygon_spray: spray.length },
      })
      toast.success(`Planned ${plan.passes.length} spray legs at ${plan.angle_deg}°`)
    } catch (e) {
      onBuilt(null)
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const download = (kind: keyof Built['text']) => {
    if (!built) return
    const blob = new Blob([built.text[kind]], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = `field_${field.field_id}_${kind}.waypoints`; a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Num label="Spray altitude" unit="m" value={params.spray_altitude_m} step={0.5} min={0.5}
          onChange={(v) => set('spray_altitude_m', v)} hint="the LOW leg" />
        <Num label="Transit altitude" unit="m" value={params.transit_altitude_m} step={1} min={1}
          onChange={(v) => set('transit_altitude_m', v)} hint="the HIGH leg" />
        <Num label="Spray speed" unit="m/s" value={params.spray_speed_mps} step={0.5} min={0.5}
          onChange={(v) => set('spray_speed_mps', v)} />
        <Num label="Transit speed" unit="m/s" value={params.transit_speed_mps} step={0.5} min={0.5}
          onChange={(v) => set('transit_speed_mps', v)} />
        <Num label="Swath width" unit="m" value={params.swath_width_m} step={0.5} min={0.5}
          onChange={(v) => set('swath_width_m', v)} />
        <Num label="Overlap" unit="%" value={params.swath_overlap_pct} step={1} min={0}
          onChange={(v) => set('swath_overlap_pct', v)} />
        <Num label="Headland" unit="m" value={params.headland_m} step={0.5} min={0}
          onChange={(v) => set('headland_m', v)} hint="turn outside the crop" />
        <div>
          <label className="block text-[11px] font-semibold text-neutral-500 uppercase tracking-wide mb-1">Row bearing</label>
          <select className="input !py-2" value={params.angle_deg == null ? 'auto' : String(params.angle_deg)}
            onChange={(e) => set('angle_deg', e.target.value === 'auto' ? null : Number(e.target.value))}>
            <option value="auto">Optimise (shortest path)</option>
            {Array.from({ length: 12 }, (_, i) => i * 15).map((a) => (
              <option key={a} value={a}>{a}°</option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button onClick={build} className="btn-secondary flex items-center gap-2 text-sm">
          <Wand2 size={14} /> Plan the path
        </button>
        {!basePos && (
          <span className="text-xs text-amber-700 flex items-center gap-1">
            <AlertTriangle size={12} /> Pick a base station that has coordinates.
          </span>
        )}
      </div>

      {error && (
        <div className="flex items-start gap-2 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl px-3 py-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span className="text-sm">{error}</span>
        </div>
      )}

      {built && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              { icon: <Route size={11} />, label: 'Spray legs', value: String(built.estimate.legs),
                sub: `${built.plan.angle_deg}° · ${(built.plan.working_length_m / 1000).toFixed(2)} km sprayed` },
              { icon: <Timer size={11} />, label: 'Estimated time', value: `${built.estimate.total_minutes.toFixed(0)} min`,
                sub: `${built.estimate.spray_minutes.toFixed(0)} spraying + ${built.estimate.transit_minutes.toFixed(0)} transit` },
              { icon: <Droplets size={11} />, label: 'Spray volume', value: `${built.estimate.litres.toFixed(1)} L`,
                sub: `${built.estimate.sorties} tankful${built.estimate.sorties === 1 ? '' : 's'} of ${params.tank_capacity_l} L` },
              { icon: <Ruler size={11} />, label: 'Row spacing', value: `${built.plan.spacing_m.toFixed(2)} m`,
                sub: `${params.swath_width_m} m swath, ${params.swath_overlap_pct}% overlap` },
            ].map((t) => (
              <div key={t.label} className="bg-neutral-50 rounded-lg px-3 py-2 border border-neutral-100">
                <p className="text-[10px] text-neutral-400 uppercase tracking-wide flex items-center gap-1">{t.icon}{t.label}</p>
                <p className="text-sm font-bold tabular-nums text-neutral-800 mt-0.5">{t.value}</p>
                <p className="text-[10px] text-neutral-400 mt-0.5">{t.sub}</p>
              </div>
            ))}
          </div>

          {/* the two real defects, re-tested on the generated file */}
          <div className={`rounded-xl border px-3 py-2.5 ${built.check.ok
            ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'}`}>
            <p className={`text-xs font-bold flex items-center gap-1.5 ${built.check.ok ? 'text-emerald-800' : 'text-rose-800'}`}>
              {built.check.ok ? <ShieldCheck size={13} /> : <AlertTriangle size={13} />}
              {built.check.ok ? 'Mission self-check passed' : 'Mission self-check FAILED'}
            </p>
            <ul className="mt-1.5 space-y-0.5">
              {built.check.problems.map((m, i) => (
                <li key={`p${i}`} className="text-[11px] text-rose-700 flex items-start gap-1">
                  <AlertTriangle size={10} className="mt-0.5 shrink-0" />{m}
                </li>
              ))}
              {built.check.notes.map((m, i) => (
                <li key={`n${i}`} className="text-[11px] text-emerald-800 flex items-start gap-1">
                  <CheckCircle2 size={10} className="mt-0.5 shrink-0" />{m}
                </li>
              ))}
            </ul>
            <p className="text-[10px] text-neutral-500 mt-2">
              Both checks exist because the missions stored for this customer fail them: spray legs at 100 m with
              2 m transits, and no DO_SPRAYER (216) anywhere, so the pump never ran.
            </p>
          </div>

          <div className="h-72 rounded-xl overflow-hidden border border-neutral-200">
            <MapContainer
              center={boundary.length
                ? [boundary.reduce((s, c) => s + c[0], 0) / boundary.length,
                   boundary.reduce((s, c) => s + c[1], 0) / boundary.length]
                : [20.5937, 78.9629]}
              zoom={16} style={{ height: '100%', width: '100%' }} zoomControl={false}>
              <SatelliteTiles />
              <Polygon positions={boundary} pathOptions={{ color: '#22c55e', weight: 2, fillOpacity: 0.08 }} />
              {built.plan.worked_boundary.length > 2 && (
                <Polygon positions={built.plan.worked_boundary}
                  pathOptions={{ color: '#16a34a', weight: 1, dashArray: '4 4', fillOpacity: 0 }} />
              )}
              <Polyline positions={built.plan.waypoints} pathOptions={{ color: '#0284c7', weight: 2 }} />
              {built.plan.passes.map((pass) => (
                <Polyline key={pass.index} positions={pass.points}
                  pathOptions={{ color: '#e11d48', weight: 3, opacity: 0.85 }} />
              ))}
              <Polyline positions={built.transitOut.map((t): [number, number] => [t[0], t[1]])}
                pathOptions={{ color: '#f59e0b', weight: 2, dashArray: '6 5' }} />
              {basePos && (
                <Marker position={basePos} icon={pinIcon('#18181B')}>
                  <Popup>{station?.station_serial_no} — base station</Popup>
                </Marker>
              )}
            </MapContainer>
          </div>
          <div className="flex flex-wrap gap-4 text-[11px] text-neutral-500">
            <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-rose-600 inline-block" /> sprayer ON (working legs)</span>
            <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-sky-600 inline-block" /> full path incl. turns</span>
            <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 bg-amber-500 inline-block" /> base → field transit</span>
            <span className="flex items-center gap-1.5"><span className="h-0.5 w-5 border-t border-dashed border-emerald-600 inline-block" /> headland inset</span>
          </div>

          <div className="flex flex-wrap gap-2">
            {(['base_to_field', 'polygon_spray', 'field_to_base'] as const).map((k) => (
              <button key={k} onClick={() => download(k)}
                className="btn-secondary !px-3 !py-1.5 text-xs flex items-center gap-1.5">
                <Download size={12} /> {k} ({built.counts[k]} items)
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/* ------------------------------------------------------------ card */

function FieldCard({ field, verified, stations }: {
  field: Field; verified?: boolean; stations: StationOpt[]
}) {
  const qc = useQueryClient()
  const [expanded, setExpanded] = useState(false)
  const [stationId, setStationId] = useState<string>('')
  const [mode, setMode] = useState<'generate' | 'upload'>('generate')
  const [built, setBuilt] = useState<Built | null>(null)
  const baseToFieldRef  = useRef<HTMLInputElement>(null)
  const fieldToBaseRef  = useRef<HTMLInputElement>(null)
  const polygonSprayRef = useRef<HTMLInputElement>(null)
  const exclusionRef    = useRef<HTMLInputElement>(null)

  const station = stations.find((s) => String(s.station_id) === stationId) ?? null

  const downloadWaypoints = () => {
    const coords = (field.boundary_coordinates ?? []).map(toLatLng)
    if (coords.length === 0) return
    const dateStr = new Date(field.created_at).toISOString().slice(0, 10).replace(/-/g, '')
    const filename = `${field.farmer_id}_${dateStr}.waypoints`
    const lines: string[] = ['QGC WPL 110']
    const [homeLat, homeLng] = coords[0]
    lines.push(`0\t1\t0\t16\t0\t0\t0\t0\t${homeLat}\t${homeLng}\t30\t1`)
    coords.forEach(([lat, lng], i) => {
      lines.push(`${i + 1}\t0\t3\t16\t0\t0\t0\t0\t${lat}\t${lng}\t30\t1`)
    })
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = filename; a.click()
    URL.revokeObjectURL(url)
  }

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['op-pending'] })
    qc.invalidateQueries({ queryKey: ['op-verified'] })
  }

  const verifyUpload = useMutation({
    mutationFn: async () => {
      if (!stationId) throw new Error('Please select a Base Station')
      const b2f = baseToFieldRef.current?.files?.[0]
      const f2b = fieldToBaseRef.current?.files?.[0]
      const ps  = polygonSprayRef.current?.files?.[0]
      const ex  = exclusionRef.current?.files?.[0]
      if (!b2f || !f2b || !ps) throw new Error('Please upload all required mission files')
      const fd = new FormData()
      fd.append('base_to_field', b2f)
      fd.append('field_to_base', f2b)
      fd.append('polygon_spray', ps)
      if (ex) fd.append('exclusion', ex)
      return operatorApi.verifyField(field.field_id, Number(stationId), fd)
    },
    onSuccess: () => { invalidate(); toast.success(`Field "${field.field_name}" verified!`) },
    onError: (err: unknown) => toast.error(apiErrorMsg(err, 'Verification failed')),
  })

  const verifyGenerated = useMutation({
    mutationFn: async () => {
      if (!stationId) throw new Error('Please select a Base Station')
      if (!built) throw new Error('Plan the path first')
      if (!built.check.ok) throw new Error('The generated mission failed its self-check — fix the parameters first')
      return operatorApi.verifyFieldWithGeneratedMissions(field.field_id, Number(stationId), built.text)
    },
    onSuccess: () => {
      invalidate()
      toast.success(`Field "${field.field_name}" verified with generated missions`)
    },
    onError: (err: unknown) => toast.error(apiErrorMsg(err, 'Verification failed')),
  })

  const coords = (field.boundary_coordinates ?? []).map(toLatLng)
  const center: [number, number] = coords.length > 0
    ? [coords.reduce((s, c) => s + c[0], 0) / coords.length,
       coords.reduce((s, c) => s + c[1], 0) / coords.length]
    : [20.5937, 78.9629]
  const farmerName = field.farmer_name ?? field.farmers?.full_name ?? '—'

  return (
    <div className="card transition-all duration-200">
      <div className="flex items-start justify-between">
        <div className="flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="font-semibold text-gray-900">{field.field_name}</p>
            {verified
              ? <span className="badge-green flex items-center gap-1"><CheckCircle2 size={11} /> Verified</span>
              : <span className="badge-yellow flex items-center gap-1"><Clock size={11} /> Pending Verification</span>}
          </div>
          <p className="text-sm text-gray-500 mt-0.5">
            {field.crop_type ?? 'Unknown crop'} · {Number(field.area_acres).toFixed(2)} acres · Farmer: {farmerName}
          </p>
        </div>
        <button onClick={() => setExpanded(!expanded)}
          className="text-gray-400 hover:text-gray-600 p-2 rounded-full hover:bg-gray-100 transition-colors">
          {expanded ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
        </button>
      </div>

      {expanded && (
        <div className="mt-6 space-y-6">
          {coords.length > 2 && (
            <div className="relative h-60 w-full overflow-hidden rounded-xl border border-gray-100">
              <MapContainer center={center} zoom={15} style={{ height: '100%', width: '100%' }} zoomControl={false}>
                <SatelliteTiles />
                <Polygon positions={coords} color="#22c55e" weight={3} fillOpacity={0.2}>
                  <Popup>{field.field_name}</Popup>
                </Polygon>
              </MapContainer>
            </div>
          )}

          <div className="flex gap-2">
            <button onClick={downloadWaypoints} className="btn-secondary flex items-center gap-2 text-sm flex-1">
              <Download size={14} /> Download Boundary (.waypoints)
            </button>
          </div>

          {!verified && (
            <div className="space-y-4 pt-2 border-t border-gray-100">
              <p className="text-sm font-bold text-gray-800 uppercase tracking-tight">Field Verification Requirements</p>

              <div className="space-y-1">
                <label className="block text-sm font-medium text-gray-700">1. Assign Base Station</label>
                <select value={stationId} onChange={(e) => { setStationId(e.target.value); setBuilt(null) }} className="input w-full">
                  <option value="">Select a Base Station...</option>
                  {stations.map((s) => (
                    <option key={s.station_id} value={s.station_id}>
                      {s.station_serial_no} ({s.status})
                      {s.last_known_lat == null ? ' — no location' : ''}
                    </option>
                  ))}
                </select>
                {station && station.last_known_lat != null && (
                  <p className="text-[11px] text-neutral-400 flex items-center gap-1">
                    <MapPin size={10} /> Pad at {Number(station.last_known_lat).toFixed(5)}, {Number(station.last_known_lng).toFixed(5)}
                  </p>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">2. Mission files</label>
                <div className="flex gap-2 mb-4">
                  {([
                    ['generate', 'Generate from boundary', <Wand2 key="g" size={13} />],
                    ['upload', 'Upload my own files', <Upload key="u" size={13} />],
                  ] as const).map(([k, label, icon]) => (
                    <button key={k} onClick={() => setMode(k)}
                      className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-all flex items-center gap-1.5 ${
                        mode === k ? 'bg-neutral-900 text-white border-neutral-900'
                                   : 'bg-white border-neutral-200 text-neutral-600 hover:border-neutral-400'}`}>
                      {icon} {label}
                    </button>
                  ))}
                </div>

                {mode === 'generate' ? (
                  <MissionPlanner field={field} station={station} built={built} onBuilt={setBuilt} />
                ) : (
                  <div className="grid sm:grid-cols-2 gap-4">
                    {[
                      { ref: baseToFieldRef,  label: 'Base → Field Mission',  required: true },
                      { ref: fieldToBaseRef,  label: 'Field → Base Mission',  required: true },
                      { ref: polygonSprayRef, label: 'Spray Polygon Mission', required: true },
                      { ref: exclusionRef,    label: 'Exclusion / Geofence',  required: false },
                    ].map(({ ref, label, required }) => (
                      <div key={label} className="p-3 rounded-lg border border-gray-100 bg-gray-50/50">
                        <label className="block text-xs font-semibold text-gray-500 mb-2 uppercase">
                          {label} {required && <span className="text-red-500">*</span>}
                        </label>
                        <input type="file" ref={ref} accept=".plan,.mission,.waypoints"
                          className="text-xs file:mr-2 file:py-1 file:px-2 file:rounded-md file:border-0 file:text-xs file:font-semibold file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100" />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {mode === 'generate' ? (
                <button onClick={() => verifyGenerated.mutate()}
                  disabled={verifyGenerated.isPending || !built || !built.check.ok || !stationId}
                  className="btn-primary w-full py-3 flex items-center justify-center gap-2 text-base shadow-sm disabled:opacity-40">
                  {verifyGenerated.isPending
                    ? <><Loader2 size={18} className="animate-spin" /> Uploading missions…</>
                    : <><SprayCan size={18} /> Upload generated missions & verify</>}
                </button>
              ) : (
                <button onClick={() => verifyUpload.mutate()} disabled={verifyUpload.isPending}
                  className="btn-primary w-full py-3 flex items-center justify-center gap-2 text-base shadow-sm">
                  {verifyUpload.isPending
                    ? <><Loader2 size={18} className="animate-spin" /> Processing…</>
                    : <><CheckCircle2 size={18} /> Complete Verification</>}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default function FieldVerifyPage() {
  const [tab, setTab] = useState<'pending' | 'verified'>('pending')
  const pendingQ  = useQuery({ queryKey: ['op-pending'],  queryFn: operatorApi.listPendingFields })
  const verifiedQ = useQuery({ queryKey: ['op-verified'], queryFn: operatorApi.listVerifiedFields })
  const { data: stations = [] } = useQuery({ queryKey: ['op-stations'], queryFn: operatorApi.listStations })

  const current = tab === 'pending' ? pendingQ : verifiedQ
  const fields = current.data ?? []

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Field Verification</h1>
        <p className="text-gray-500 text-sm">
          Review farmer-submitted fields, then either generate the spray and transit missions from the stored
          boundary or upload your own.
        </p>
      </div>

      <div className="flex gap-2">
        {(['pending', 'verified'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-4 py-1.5 rounded-lg text-sm font-medium capitalize border transition-all ${
              tab === t ? 'bg-blue-600 text-white border-blue-600 shadow-sm' : 'bg-white border-gray-200 text-gray-600 hover:border-blue-300'
            }`}>
            {t} ({(t === 'pending' ? pendingQ : verifiedQ).data?.length ?? '…'})
          </button>
        ))}
      </div>

      {current.isLoading ? (
        <CardListSkeleton />
      ) : !current.data ? (
        <div className="card">
          <ErrorState title="We could not load the fields" error={current.error} onRetry={() => current.refetch()} />
        </div>
      ) : fields.length === 0 ? (
        <div className="card text-center py-16 text-gray-400">No {tab} fields found</div>
      ) : (
        <div className="space-y-4">
          {fields.map((f: any) => (
            <FieldCard key={f.field_id} field={f as Field} verified={tab === 'verified'} stations={stations as StationOpt[]} />
          ))}
        </div>
      )}
    </div>
  )
}
