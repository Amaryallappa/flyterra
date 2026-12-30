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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { operatorApi } from '@/api/operator'
import { MapContainer, Polygon, Popup } from 'react-leaflet'
import { CardListSkeleton, ErrorState } from '@/components/ui'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import 'leaflet/dist/leaflet.css'
import {
  Download, Upload, CheckCircle2, Clock, Loader2, ChevronDown, ChevronUp,
  Wand2, AlertTriangle, SprayCan, MapPin,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { apiErrorMsg } from '@/api/client'
import { readPlanFile, type SavedPlan } from '@/utils/missionPlanner'
import MissionPlannerPanel, { type PlannerResult } from './MissionPlannerPanel'

type RawCoord = [number, number] | { lat: number; lng: number }

interface Field {
  field_id: number; farmer_id: string; field_name: string; crop_type?: string
  area_acres: number; boundary_coordinates: RawCoord[]; created_at: string
  farmer_name?: string; farmer_mobile?: string
  farmers?: { full_name?: string; mobile_number?: string } | null
  station_id?: number | null
  nearest_station_id?: number | null
  exclusion_file_path?: string | null
}

interface StationOpt {
  station_id: number; station_serial_no: string; status: string
  last_known_lat?: number | null; last_known_lng?: number | null
}

/** Normalise whatever the backend sends into Leaflet [lat, lng] tuples */
function toLatLng(c: RawCoord): [number, number] {
  return Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [Number(c.lat), Number(c.lng)]
}


/* ------------------------------------------------------------ card */

function FieldCard({ field, verified, stations }: {
  field: Field; verified?: boolean; stations: StationOpt[]
}) {
  const qc = useQueryClient()
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState(!verified)
  const [stationId, setStationId] = useState<string>(() => {
    const id = field.station_id ?? field.nearest_station_id
    return id != null && stations.some((s) => s.station_id === id) ? String(id) : ''
  })
  // the station list loads after the card: pick the field's own station then
  useEffect(() => {
    if (stationId) return
    const id = field.station_id ?? field.nearest_station_id
    if (id != null && stations.some((s) => s.station_id === id)) setStationId(String(id))
  }, [stations, stationId, field.station_id, field.nearest_station_id])
  const [mode, setMode] = useState<'generate' | 'upload'>('generate')
  const [result, setResult] = useState<PlannerResult | null>(null)
  const onResult = useCallback((r: PlannerResult | null) => setResult(r), [])
  const baseToFieldRef  = useRef<HTMLInputElement>(null)
  const fieldToBaseRef  = useRef<HTMLInputElement>(null)
  const polygonSprayRef = useRef<HTMLInputElement>(null)
  const exclusionRef    = useRef<HTMLInputElement>(null)

  const station = stations.find((s) => String(s.station_id) === stationId) ?? null
  const coords = useMemo(() => (field.boundary_coordinates ?? []).map(toLatLng), [field.boundary_coordinates])
  const plannerField = useMemo(() => ({
    field_id: field.field_id, field_name: field.field_name, area_acres: Number(field.area_acres), boundary: coords,
  }), [field.field_id, field.field_name, field.area_acres, coords])

  // the plan saved last time (geofence + every setting), to edit it again
  const savedQ = useQuery({
    queryKey: ['plan-file', field.exclusion_file_path ?? null],
    queryFn: async () => {
      const text = await operatorApi.loadPlanFile(field.exclusion_file_path)
      return text ? readPlanFile(text)?.saved ?? null : null
    },
    enabled: expanded && !!field.exclusion_file_path,
    staleTime: Infinity,
  })
  const saved: SavedPlan | null = savedQ.data ?? null

  const downloadWaypoints = () => {
    if (coords.length === 0) return
    const dateStr = new Date(field.created_at).toISOString().slice(0, 10).replace(/-/g, '')
    const filename = `${field.farmer_id}_${dateStr}.waypoints`
    const lines: string[] = ['QGC WPL 110']
    const [homeLat, homeLng] = coords[0]
    lines.push(`0\t1\t0\t16\t0\t0\t0\t0\t${homeLat}\t${homeLng}\t30\t1`)
    coords.forEach(([lat, lng], i) => {
      lines.push(`${i + 1}\t0\t3\t16\t0\t0\t0\t0\t${lat}\t${lng}\t30\t1`)
    })
    saveText(filename, lines.join('\n'))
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

  const saveGenerated = useMutation({
    mutationFn: async () => {
      if (!stationId) throw new Error('Please select a Base Station')
      if (!result) throw new Error('The mission is not ready yet')
      if (!result.ok) throw new Error(result.problems[0] ?? 'Fix the problems shown first')
      return operatorApi.verifyFieldWithGeneratedMissions(field.field_id, Number(stationId), result.text, result.planFile)
    },
    onSuccess: () => {
      invalidate()
      qc.invalidateQueries({ queryKey: ['plan-file'] })
      toast.success(verified ? `Mission for "${field.field_name}" saved` : `Field "${field.field_name}" verified with its mission`)
      if (verified) setEditing(false)
    },
    onError: (err: unknown) => toast.error(apiErrorMsg(err, 'Could not save the mission')),
  })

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
            {field.exclusion_file_path?.endsWith('.plan') && <span className="badge-blue">Planned here</span>}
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
          {!editing && coords.length > 2 && (
            <div className="relative h-60 w-full overflow-hidden rounded-xl border border-gray-100">
              <MapContainer center={center} zoom={15} style={{ height: '100%', width: '100%' }} zoomControl={false}>
                <SatelliteTiles />
                <Polygon positions={coords} color="#22c55e" weight={3} fillOpacity={0.2}>
                  <Popup>{field.field_name}</Popup>
                </Polygon>
              </MapContainer>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button onClick={downloadWaypoints} className="btn-secondary flex items-center gap-2 text-sm">
              <Download size={14} /> Download boundary (.waypoints)
            </button>
            {verified && !editing && (
              <button onClick={() => setEditing(true)} className="btn-primary flex items-center gap-2 text-sm">
                <Wand2 size={14} /> Edit mission
              </button>
            )}
          </div>

          {editing && (
            <div className="space-y-4 pt-2 border-t border-gray-100">
              <p className="text-sm font-bold text-gray-800 uppercase tracking-tight">
                {verified ? 'Edit the mission' : 'Field verification'}
              </p>

              <div className="space-y-1 max-w-md">
                <label className="block text-sm font-medium text-gray-700">1. Base station</label>
                <select value={stationId} onChange={(e) => { setStationId(e.target.value); setResult(null) }} className="input w-full">
                  <option value="">Select a base station…</option>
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
                <label className="block text-sm font-medium text-gray-700 mb-2">2. Mission</label>
                <div className="flex gap-2 mb-4">
                  {([
                    ['generate', 'Plan it here', <Wand2 key="g" size={13} />],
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
                  !stationId ? (
                    <p className="text-sm text-amber-700 flex items-center gap-1.5"><AlertTriangle size={14} /> Choose the base station first.</p>
                  ) : savedQ.isLoading ? (
                    <p className="text-sm text-neutral-500 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Loading the saved plan…</p>
                  ) : (
                    <MissionPlannerPanel key={`${stationId}-${saved?.saved_at ?? 'new'}`}
                      field={plannerField} station={station} saved={saved} onResult={onResult} />
                  )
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
                <div className="flex flex-wrap gap-2 items-center">
                  {result && (
                    <div className="flex flex-wrap gap-2">
                      {(['base_to_field', 'polygon_spray', 'field_to_base'] as const).map((k) => (
                        <button key={k} onClick={() => saveText(`field_${field.field_id}_${k}.waypoints`, result.text[k])}
                          className="btn-secondary !px-3 !py-1.5 text-xs flex items-center gap-1.5">
                          <Download size={12} /> {k}.waypoints
                        </button>
                      ))}
                      <button onClick={() => saveText(`field_${field.field_id}.plan`, result.planFile)}
                        className="btn-secondary !px-3 !py-1.5 text-xs flex items-center gap-1.5">
                        <Download size={12} /> geofence .plan
                      </button>
                    </div>
                  )}
                  <div className="flex gap-2 w-full">
                    {verified && (
                      <button onClick={() => setEditing(false)} className="btn-secondary py-3 px-5">Cancel</button>
                    )}
                    <button onClick={() => saveGenerated.mutate()}
                      disabled={saveGenerated.isPending || !result || !result.ok || !stationId}
                      className="btn-primary flex-1 py-3 flex items-center justify-center gap-2 text-base shadow-sm disabled:opacity-40">
                      {saveGenerated.isPending
                        ? <><Loader2 size={18} className="animate-spin" /> Saving the mission…</>
                        : <><SprayCan size={18} /> {verified ? 'Save mission changes' : 'Save mission & verify field'}</>}
                    </button>
                  </div>
                </div>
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

function saveText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
  const a = document.createElement('a')
  a.href = url; a.download = name; a.click()
  URL.revokeObjectURL(url)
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
