/**
 * Coverage administration — /admin/coverage
 *
 * Where each base station reaches, how full it is, and which fields we had to
 * turn away. Capacity edits go through the `coverage-admin` Netlify function
 * (service key + its own admin check), never a direct table write — widening a
 * station also adopts the Outside_Coverage fields the bigger disc now reaches
 * and notifies those farmers, which only the function can do.
 */
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { MapContainer, Circle, Polygon, Marker, Popup, useMap } from 'react-leaflet'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import {
  Loader2, Radio, MapPin, Save, AlertTriangle, Users, Ruler, ToggleLeft, ToggleRight,
  Phone, CheckCircle2, Target, Layers,
} from 'lucide-react'
import toast from 'react-hot-toast'
import {
  listStationCoverage, listCoverageRequests, setCapacity, reassignField,
  type StationCoverage,
} from '@/api/coverage'
import { rulesApi } from '@/api/chemicals'
import { supabase, supabaseErrorMsg } from '@/api/supabase'
import { radiusForAcres } from '@/utils/missionPlanner'
import { CardListSkeleton, ErrorState, Table } from '@/components/ui'
import { formatAcres, formatDateIST } from '@/utils/format'

const DEFAULT_CENTER: [number, number] = [20.5937, 78.9629]

type RawCoord = [number, number] | { lat: number; lng: number }
const toLatLng = (c: RawCoord): [number, number] =>
  Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [Number(c.lat), Number(c.lng)]

interface AssignedField {
  field_id: number
  field_name: string
  area_acres: number
  station_id: number | null
  coverage_status: string
  boundary_coordinates: RawCoord[] | null
}

async function listAssignedFields(): Promise<AssignedField[]> {
  const { data, error } = await supabase
    .from('fields')
    .select('field_id, field_name, area_acres, station_id, coverage_status, boundary_coordinates')
    .order('field_id')
  if (error) throw error
  return (data ?? []) as AssignedField[]
}

function stationMarker(serial: string, open: boolean): L.DivIcon {
  const c = open ? '#18181B' : '#b45309'
  return L.divIcon({
    className: '', iconSize: [24, 24], iconAnchor: [12, 12],
    html: `<div title="${serial}" style="width:24px;height:24px;border-radius:7px;background:#fff;border:2px solid ${c};
      display:flex;align-items:center;justify-content:center;">
      <div style="width:9px;height:9px;background:${c};border-radius:2px;"></div></div>`,
  })
}

function requestMarker(): L.DivIcon {
  return L.divIcon({
    className: '', iconSize: [26, 26], iconAnchor: [13, 26],
    html: `<svg width="26" height="26" viewBox="0 0 24 24">
      <path d="M12 23s7-7.2 7-13A7 7 0 0 0 5 10c0 5.8 7 13 7 13z" fill="#f97316" stroke="#fff" stroke-width="1.4"/>
      <circle cx="12" cy="10" r="2.6" fill="#fff"/></svg>`,
  })
}

function FlyTo({ position, zoom }: { position: [number, number] | null; zoom: number }) {
  const map = useMap()
  useEffect(() => {
    if (!position) return
    map.flyTo(position, zoom, { duration: 0.8 })
  }, [map, position?.[0], position?.[1], zoom])  // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

/* ----------------------------------------------------- capacity editor */

function StationRow({
  s, onSaved,
}: { s: StationCoverage; onSaved: () => void }) {
  // the shortest "max distance from base" of the drones at this station
  const rulesQ = useQuery({
    queryKey: ['drone-rules', 'station', s.station_id],
    queryFn: () => rulesApi.forStation(s.station_id), staleTime: 5 * 60_000,
  })
  const maxRadiusM = rulesQ.data?.max_distance_from_base_m != null
    ? Number(rulesQ.data.max_distance_from_base_m) : null
  const [acres, setAcres] = useState(String(Number(s.service_capacity_acres)))
  const [accepts, setAccepts] = useState(s.accepts_new_fields)
  useEffect(() => {
    setAcres(String(Number(s.service_capacity_acres)))
    setAccepts(s.accepts_new_fields)
  }, [s.service_capacity_acres, s.accepts_new_fields])

  const typed = Number(acres)
  const valid = Number.isFinite(typed) && typed > 0
  // radius = sqrt(acres * 4046.8564224 / pi), then capped at the drone's own
  // max_distance_from_base_m — we never draw a disc the aircraft cannot fly.
  const rawRadius = valid ? radiusForAcres(typed) : 0
  const capped = maxRadiusM != null && rawRadius > maxRadiusM
  const radius = capped ? (maxRadiusM as number) : rawRadius

  const dirty = valid && (
    Math.abs(typed - Number(s.service_capacity_acres)) > 1e-9 || accepts !== s.accepts_new_fields
  )

  const save = useMutation({
    mutationFn: () => setCapacity({
      station_id: s.station_id,
      service_capacity_acres: typed,
      accepts_new_fields: accepts,
    }),
    onSuccess: (r) => {
      toast.success(
        r.picked_up_count > 0
          ? `Saved — ${r.picked_up_count} waiting field${r.picked_up_count === 1 ? '' : 's'} adopted, ${r.farmers_notified} farmer${r.farmers_notified === 1 ? '' : 's'} notified`
          : `Saved — ${s.station_serial_no} now covers ${(r.diameter_m / 1000).toFixed(2)} km across`,
      )
      onSaved()
    },
    onError: (e) => toast.error(supabaseErrorMsg(e, 'Could not save the capacity')),
  })

  const used = Number(s.service_capacity_acres) > 0
    ? (Number(s.assigned_acres) / Number(s.service_capacity_acres)) * 100 : 0

  return (
    <div className="rounded-xl border border-neutral-200 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Radio size={15} className="text-neutral-400" />
        <p className="font-semibold text-neutral-900">{s.station_serial_no}</p>
        <span className={s.status === 'Active' ? 'badge-green' : s.status === 'Maintenance' ? 'badge-yellow' : 'badge-red'}>{s.status}</span>
        {!s.accepts_new_fields && <span className="badge-orange">closed to new fields</span>}
        <span className="text-xs text-neutral-400 ml-auto">
          {s.field_count} field{s.field_count === 1 ? '' : 's'} · {s.active_drones} active drone{s.active_drones === 1 ? '' : 's'}
        </span>
      </div>

      <div className="mt-3">
        <div className="flex items-center justify-between mb-1">
          <span className="text-[10px] uppercase tracking-wide text-neutral-400 font-semibold">Capacity used</span>
          <span className="text-xs font-bold tabular-nums text-neutral-700">
            {Number(s.assigned_acres).toFixed(1)} / {Number(s.service_capacity_acres).toFixed(0)} ac
            <span className="text-neutral-400 font-medium"> · {Number(s.remaining_acres).toFixed(1)} free</span>
          </span>
        </div>
        <div className="h-2.5 rounded-full bg-neutral-100 overflow-hidden">
          <div className={`h-full rounded-full transition-all duration-500 ${
            used > 95 ? 'bg-rose-500' : used > 75 ? 'bg-amber-500' : 'bg-emerald-500'}`}
            style={{ width: `${Math.max(0, Math.min(100, used))}%` }} />
        </div>
      </div>

      <div className="grid sm:grid-cols-[1fr_auto] gap-3 items-end mt-4">
        <div>
          <label className="block text-xs font-semibold text-neutral-500 mb-1 uppercase">
            Service capacity (acres)
          </label>
          <input className="input" type="number" min={1} step={10} value={acres}
            onChange={(e) => setAcres(e.target.value)} />
          <p className="text-[11px] text-neutral-500 mt-1.5 flex items-start gap-1">
            <Ruler size={11} className="mt-0.5 shrink-0" />
            {valid ? (
              <span>
                A disc of the same area is <strong>{radius.toFixed(0)} m</strong> radius —{' '}
                <strong>{(radius * 2 / 1000).toFixed(2)} km</strong> across
                {capped && (
                  <span className="text-amber-700">
                    {' '}(capped at the drone's {maxRadiusM} m max distance from base; {rawRadius.toFixed(0)} m asked for)
                  </span>
                )}
              </span>
            ) : <span className="text-rose-600">Enter a positive number of acres.</span>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setAccepts((a) => !a)}
            className="btn-secondary !px-3 !py-2 text-sm flex items-center gap-1.5">
            {accepts ? <ToggleRight size={16} className="text-emerald-600" /> : <ToggleLeft size={16} className="text-neutral-400" />}
            {accepts ? 'Accepting' : 'Closed'}
          </button>
          <button onClick={() => save.mutate()} disabled={!dirty || save.isPending}
            className="btn-primary !px-4 !py-2 text-sm flex items-center gap-1.5 disabled:opacity-40">
            {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
          </button>
        </div>
      </div>

      {(s.last_known_lat == null || s.last_known_lng == null) && (
        <p className="text-[11px] text-amber-700 mt-3 flex items-center gap-1">
          <AlertTriangle size={11} /> No location set for this station, so its disc cannot be drawn or matched to a field.
        </p>
      )}
    </div>
  )
}

/* ================================================================= page */

export default function CoveragePage() {
  const qc = useQueryClient()
  const [params] = useSearchParams()
  const focusFieldId = params.get('field') ? Number(params.get('field')) : null
  const [focus, setFocus] = useState<[number, number] | null>(null)
  const [focusZoom, setFocusZoom] = useState(13)

  const stationsQ = useQuery({ queryKey: ['station-coverage'], queryFn: listStationCoverage })
  const requestsQ = useQuery({ queryKey: ['coverage-requests'], queryFn: listCoverageRequests })
  const fieldsQ = useQuery({ queryKey: ['coverage-fields'], queryFn: listAssignedFields })

  const stations = stationsQ.data ?? []
  const requests = requestsQ.data ?? []
  const fields = fieldsQ.data ?? []

  /* deep link from a Coverage_Request notification */
  useEffect(() => {
    if (focusFieldId == null) return
    const req = requests.find((r) => r.field_id === focusFieldId)
    if (req?.centroid) { setFocus([req.centroid.lat, req.centroid.lng]); setFocusZoom(14); return }
    const f = fields.find((x) => x.field_id === focusFieldId)
    const b = Array.isArray(f?.boundary_coordinates) ? f!.boundary_coordinates.map(toLatLng) : []
    if (b.length) {
      setFocus([b.reduce((s, p) => s + p[0], 0) / b.length, b.reduce((s, p) => s + p[1], 0) / b.length])
      setFocusZoom(15)
    }
  }, [focusFieldId, requests, fields])

  const center = useMemo<[number, number]>(() => {
    const withLoc = stations.filter((s) => s.last_known_lat != null && s.last_known_lng != null)
    if (!withLoc.length) return DEFAULT_CENTER
    return [
      withLoc.reduce((s, x) => s + Number(x.last_known_lat), 0) / withLoc.length,
      withLoc.reduce((s, x) => s + Number(x.last_known_lng), 0) / withLoc.length,
    ]
  }, [stations])

  const stationName = (id: number | null) =>
    stations.find((s) => s.station_id === id)?.station_serial_no ?? (id == null ? '—' : `#${id}`)

  const reassign = useMutation({
    mutationFn: ({ fieldId, stationId }: { fieldId: number; stationId: number | null }) =>
      reassignField(fieldId, stationId),
    onSuccess: (r) => {
      toast.success(r.station_id != null
        ? `Field ${r.field_id} assigned to ${stationName(r.station_id)}`
        : `Field ${r.field_id} is still outside every station's reach`)
      qc.invalidateQueries({ queryKey: ['coverage-requests'] })
      qc.invalidateQueries({ queryKey: ['coverage-fields'] })
      qc.invalidateQueries({ queryKey: ['station-coverage'] })
    },
    onError: (e) => toast.error(supabaseErrorMsg(e, 'Could not reassign that field')),
  })

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['station-coverage'] })
    qc.invalidateQueries({ queryKey: ['coverage-requests'] })
    qc.invalidateQueries({ queryKey: ['coverage-fields'] })
  }

  const totalCapacity = stations.reduce((s, x) => s + Number(x.service_capacity_acres), 0)
  const totalAssigned = stations.reduce((s, x) => s + Number(x.assigned_acres), 0)

  const actions = (r: (typeof requests)[number]) => (
    <>
      <button
        onClick={() => { if (r.centroid) { setFocus([r.centroid.lat, r.centroid.lng]); setFocusZoom(14) } }}
        disabled={!r.centroid}
        className="text-[11px] font-medium text-neutral-500 hover:text-neutral-900 disabled:opacity-30 mr-3">
        <MapPin size={11} className="inline" /> Show
      </button>
      <select
        className="text-xs border border-neutral-200 rounded-lg px-2 py-1"
        value=""
        onChange={(e) => {
          const v = e.target.value
          if (!v) return
          reassign.mutate({ fieldId: r.field_id, stationId: v === 'auto' ? null : Number(v) })
          e.target.value = ''
        }}>
        <option value="">Assign…</option>
        <option value="auto">Re-run the rule</option>
        {stations.map((s) => (
          <option key={s.station_id} value={s.station_id}>Pin to {s.station_serial_no}</option>
        ))}
      </select>
    </>
  )

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-neutral-900 flex items-center gap-2">
          <Layers size={20} className="text-neutral-400" /> Coverage
        </h1>
        <p className="text-sm text-neutral-500 mt-0.5">
          Each station serves a disc of the same area as its capacity. A field outside every disc is still
          saved, but it gets no schedule — it waits here until a station reaches it.
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: 'Stations', value: String(stations.length), sub: `${stations.filter((s) => s.accepts_new_fields).length} accepting` },
          { label: 'Capacity', value: `${totalCapacity.toFixed(0)} ac`, sub: `${totalAssigned.toFixed(1)} ac assigned` },
          { label: 'Fields covered', value: String(fields.filter((f) => f.coverage_status === 'Covered').length), sub: `${fields.length} total` },
          { label: 'Waiting', value: String(requests.length), sub: 'outside every disc' },
        ].map((t) => (
          <div key={t.label} className="card !p-4">
            <p className="text-[10px] uppercase tracking-wide text-neutral-400 font-semibold">{t.label}</p>
            <p className="text-xl font-bold text-neutral-900 mt-0.5 tabular-nums">{t.value}</p>
            <p className="text-[11px] text-neutral-400">{t.sub}</p>
          </div>
        ))}
      </div>

      {/* ── map ── */}
      <div className="card !p-0 overflow-hidden">
        <div className="h-[460px]">
          <MapContainer center={center} zoom={12} style={{ height: '100%', width: '100%' }}>
            <SatelliteTiles />
            {stations.map((s) => {
              if (s.last_known_lat == null || s.last_known_lng == null) return null
              const pos: [number, number] = [Number(s.last_known_lat), Number(s.last_known_lng)]
              const r = Number(s.radius_m ?? 0)
              return (
                <div key={s.station_id}>
                  {r > 0 && (
                    <Circle center={pos} radius={r}
                      pathOptions={{
                        color: s.accepts_new_fields ? '#18181B' : '#b45309',
                        weight: 1.5, fillOpacity: 0.07, dashArray: s.accepts_new_fields ? undefined : '6 4',
                      }} />
                  )}
                  <Marker position={pos} icon={stationMarker(s.station_serial_no, s.accepts_new_fields)}>
                    <Popup>
                      <strong>{s.station_serial_no}</strong><br />
                      {Number(s.service_capacity_acres).toFixed(0)} ac capacity · {r.toFixed(0)} m radius
                      ({(r * 2 / 1000).toFixed(2)} km across)<br />
                      {Number(s.assigned_acres).toFixed(1)} ac assigned, {Number(s.remaining_acres).toFixed(1)} free<br />
                      {s.accepts_new_fields ? 'Accepting new fields' : 'Closed to new fields'}
                    </Popup>
                  </Marker>
                </div>
              )
            })}

            {fields.map((f) => {
              const b = Array.isArray(f.boundary_coordinates) ? f.boundary_coordinates.map(toLatLng) : []
              if (b.length < 3) return null
              const covered = f.coverage_status === 'Covered'
              return (
                <Polygon key={f.field_id} positions={b}
                  pathOptions={{
                    color: covered ? '#22c55e' : '#f97316',
                    weight: f.field_id === focusFieldId ? 4 : 2,
                    fillOpacity: covered ? 0.18 : 0.28,
                  }}>
                  <Popup>
                    <strong>{f.field_name}</strong><br />
                    {Number(f.area_acres).toFixed(2)} acres<br />
                    {covered ? `Station ${stationName(f.station_id)}` : 'Not serviced yet'}
                  </Popup>
                </Polygon>
              )
            })}

            {requests.map((r) => r.centroid && (
              <Marker key={`req-${r.field_id}`} position={[r.centroid.lat, r.centroid.lng]} icon={requestMarker()}>
                <Popup>
                  <strong>{r.field_name}</strong> — waiting<br />
                  {r.farmer_name ?? 'Farmer'} · {r.mobile_number ?? 'no number'}<br />
                  {Number(r.area_acres).toFixed(2)} acres<br />
                  Nearest: {r.nearest_station_serial ?? '—'}
                  {r.distance_km != null && ` (${Number(r.distance_km).toFixed(1)} km)`}
                </Popup>
              </Marker>
            ))}

            <FlyTo position={focus} zoom={focusZoom} />
          </MapContainer>
        </div>
        <div className="flex flex-wrap gap-4 px-4 py-2.5 text-[11px] text-neutral-500 border-t border-neutral-100">
          <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-neutral-900" /> station + its service disc</span>
          <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" /> assigned field</span>
          <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-orange-500" /> waiting field / request pin</span>
          <span className="flex items-center gap-1.5 text-amber-700"><span className="h-2.5 w-2.5 rounded-sm border border-amber-600" /> dashed disc = closed to new fields</span>
        </div>
      </div>

      {/* ── capacity editors ── */}
      <div className="card">
        <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
          <Target size={12} /> Station capacity
        </p>
        {stationsQ.isLoading ? (
          <CardListSkeleton count={2} />
        ) : stationsQ.isError ? (
          <ErrorState compact title="We could not load the stations" error={stationsQ.error} onRetry={() => stationsQ.refetch()} />
        ) : stations.length === 0 ? (
          <p className="text-sm text-neutral-400 py-4">No base stations yet.</p>
        ) : (
          <div className="space-y-3 mt-3">
            {stations.map((s) => (
              <StationRow key={s.station_id} s={s} onSaved={refreshAll} />
            ))}
          </div>
        )}
      </div>

      {/* ── waitlist ── */}
      <div className="card">
        <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
          <Users size={12} /> Waiting list — fields outside every station
        </p>
        {requestsQ.isLoading ? (
          <CardListSkeleton count={2} />
        ) : requestsQ.isError ? (
          <ErrorState compact title="We could not load the waiting list" error={requestsQ.error} onRetry={() => requestsQ.refetch()} />
        ) : requests.length === 0 ? (
          <div className="py-8 text-center">
            <CheckCircle2 size={22} className="text-emerald-500 mx-auto" />
            <p className="text-sm font-medium text-neutral-600 mt-2">Every field on record falls inside a station's reach.</p>
            <p className="text-xs text-neutral-400 mt-1">Fields added outside every disc will queue here with the farmer's number.</p>
          </div>
        ) : (
          <div className="mt-3">
            <Table.CardList items={requests} getKey={(r) => r.field_id} render={(r) => (
              <>
                <div className="flex items-start justify-between gap-3">
                  <p className="font-medium text-neutral-800">{r.field_name}</p>
                  <span className="text-sm tabular-nums">{formatAcres(r.area_acres)}</span>
                </div>
                <div className="text-sm text-neutral-600">
                  {r.farmer_name ?? '—'}
                  {r.mobile_number && (
                    <a href={`tel:${r.mobile_number}`} className="text-xs text-neutral-500 flex items-center gap-1 hover:text-neutral-800">
                      <Phone size={10} aria-hidden /> {r.mobile_number}
                    </a>
                  )}
                </div>
                <p className="text-xs text-neutral-500">
                  {r.nearest_station_serial ? `${Number(r.distance_km ?? 0).toFixed(1)} km from ${r.nearest_station_serial} · ` : ''}
                  asked {formatDateIST(r.created_at)}
                </p>
                <div>{actions(r)}</div>
              </>
            )} />
            <Table className="hidden sm:block">
              <Table.Root>
                <Table.Head>
                  <tr>
                    <Table.HeaderCell sticky>Field</Table.HeaderCell>
                    <Table.HeaderCell>Farmer</Table.HeaderCell>
                    <Table.HeaderCell className="text-right">Acres</Table.HeaderCell>
                    <Table.HeaderCell>Nearest station</Table.HeaderCell>
                    <Table.HeaderCell className="text-right">Distance</Table.HeaderCell>
                    <Table.HeaderCell>Asked</Table.HeaderCell>
                    <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                  </tr>
                </Table.Head>
                <Table.Body>
                  {requests.map((r) => (
                    <Table.Row key={r.field_id} className={r.field_id === focusFieldId ? 'bg-amber-50 hover:bg-amber-50' : ''}>
                      <Table.Cell sticky className="font-medium">
                        {r.field_name}
                        {r.crop_type && <span className="text-xs text-neutral-400"> · {r.crop_type}</span>}
                      </Table.Cell>
                      <Table.Cell className="text-neutral-600">
                        {r.farmer_name ?? '—'}
                  {r.mobile_number && (
                    <a href={`tel:${r.mobile_number}`} className="text-xs text-neutral-500 flex items-center gap-1 hover:text-neutral-800">
                      <Phone size={10} aria-hidden /> {r.mobile_number}
                    </a>
                  )}
                      </Table.Cell>
                      <Table.Cell className="text-right tabular-nums">{formatAcres(r.area_acres, { unit: false })}</Table.Cell>
                      <Table.Cell className="text-neutral-600">{r.nearest_station_serial ?? '—'}</Table.Cell>
                      <Table.Cell className="text-right tabular-nums">
                        {r.distance_km != null ? `${Number(r.distance_km).toFixed(1)} km` : '—'}
                      </Table.Cell>
                      <Table.Cell className="text-neutral-600 whitespace-nowrap">{formatDateIST(r.created_at)}</Table.Cell>
                      <Table.Cell className="text-right whitespace-nowrap">{actions(r)}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Table>
            <p className="text-[11px] text-neutral-400 px-2 pt-3">
              Pinning a field to a station overrides the disc — use it only for a farmer the team has agreed to serve.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
