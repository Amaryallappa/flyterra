import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { adminApi } from '@/api/admin'
import { apiErrorMsg } from '@/api/client'
import { useForm } from 'react-hook-form'
import { MapContainer, Marker, useMapEvents } from 'react-leaflet'
import { SwitchableTiles } from '@/components/SatelliteTiles'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Plus, Trash2, Edit2, Loader2, X, Droplets, Zap, Activity,
         Wind, MapPin, Wifi, WifiOff, Radio, ChevronRight, AlertTriangle, Plane } from 'lucide-react'
import toast from 'react-hot-toast'
import {
  telemetryApi, subscribeStationState, subscribeDroneState, stationPhaseLabel,
  ageMs, ageText, STALE_HEARTBEAT_MS,
  type StationState, type DroneStateRow,
} from '@/api/telemetry'
import {
  CardListSkeleton, EmptyState, ErrorState, IconButton, Table, TableSkeleton,
} from '@/components/ui'
import { formatDateIST, formatDateTimeIST } from '@/utils/format'

interface Station {
  station_id: number; station_serial_no: string; status: string
  display_name: string | null
  active_date: string; last_known_lat: number | null; last_known_lng: number | null
  location_source?: 'manual' | 'gps' | null
  location_updated_at?: string | null
  minutes_per_acre: number; station_refill_time_mins: number
  base_setup_time_mins: number; operation_mode: string
  price_per_acre: number; daily_start_time: string; daily_end_time: string
  cover_open_time: string
  area_per_refill: number
  pad_auto_charge: boolean
  pad_charge_start_delay_s: number
  pad_charge_stop_before_arm_s: number
}

interface StationHealth {
  station_id: number; station_serial_no: string; status: string
  last_health_ts: string | null
  water_tank_empty: boolean | null
  flow_rate_per_min: number | null
  cartridge_levels: Record<string, number> | null   // {"C1_ml": 800, ...}
  charging_slots: Record<string, {                  // {"slot_1": {...}, ...}
    occupied: boolean
    battery_serial?: string
    charge_pct?: number
  }> | null
  station_online: boolean
}

const NEW_STATION = {
  station_serial_no: '',
  display_name: '',
  active_date: '',
  status: 'Active',
  minutes_per_acre: 10,
  station_refill_time_mins: 5,
  base_setup_time_mins: 15,
  operation_mode: 'Spray',
  price_per_acre: 550,
  daily_start_time: '06:00',
  daily_end_time: '18:00',
  cover_open_time: '06:00',
  pad_auto_charge: true,
  pad_charge_start_delay_s: 10,
  pad_charge_stop_before_arm_s: 10,
  last_known_lat: 20.5937,
  last_known_lng: 78.9629,
  area_per_refill: 10,
}

function statusBadge(s: string) {
  return (
    <span className={
      s === 'Active' ? 'badge-green'
      : s === 'Maintenance' ? 'badge-yellow'
      : s === 'Inactive' ? 'badge-gray'
      : 'badge-red'
    }>{s}</span>
  )
}

// ── Cartridge level bar ────────────────────────────────────────────────────────
function CartridgeBar({ label, ml, maxMl = 1000 }: { label: string; ml: number; maxMl?: number }) {
  const pct = Math.min(100, Math.round((ml / maxMl) * 100))
  const color = pct > 50 ? '#22c55e' : pct > 20 ? '#f59e0b' : '#ef4444'
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-sm">
        <span className="font-medium text-gray-700">{label}</span>
        <span className="font-mono text-gray-500">{ml} mL <span className="text-gray-400 text-xs">({pct}%)</span></span>
      </div>
      <div className="h-3 bg-gray-100 rounded-full overflow-hidden">
        <div style={{ width: `${pct}%`, background: color, height: '100%',
                      borderRadius: 9999, transition: 'width .4s' }} />
      </div>
    </div>
  )
}

// ── Charging slot card ─────────────────────────────────────────────────────────
function SlotCard({ name, slot }: {
  name: string
  slot: { occupied: boolean; battery_serial?: string; charge_pct?: number }
}) {
  const pct = slot.charge_pct ?? null
  const color = pct == null ? '#94a3b8' : pct > 50 ? '#22c55e' : pct > 20 ? '#f59e0b' : '#ef4444'

  return (
    <div className={`rounded-xl border p-3 ${slot.occupied ? 'border-blue-100 bg-blue-50' : 'border-gray-100 bg-gray-50'}`}>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{name}</span>
        <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${
          slot.occupied ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-400'
        }`}>
          {slot.occupied ? 'Occupied' : 'Empty'}
        </span>
      </div>
      {slot.occupied ? (
        <>
          {slot.battery_serial && (
            <p className="text-xs font-mono text-gray-600 mb-2 truncate">{slot.battery_serial}</p>
          )}
          {pct != null ? (
            <>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-gray-400">Charge</span>
                <span className="font-bold" style={{ color }}>{pct}%</span>
              </div>
              <div className="h-2 bg-white rounded-full overflow-hidden border border-gray-100">
                <div style={{ width: `${pct}%`, background: color,
                              height: '100%', borderRadius: 9999, transition: 'width .4s' }} />
              </div>
            </>
          ) : (
            <p className="text-xs text-gray-400">Charge level unknown</p>
          )}
        </>
      ) : (
        <p className="text-xs text-gray-400 mt-1">No battery</p>
      )}
    </div>
  )
}

// ── Station Health Modal ───────────────────────────────────────────────────────
function StationHealthModal({ station, onClose }: { station: Station; onClose: () => void }) {
  const { data: health, isLoading, error, refetch } = useQuery<StationHealth>({
    queryKey: ['station-health', station.station_id],
    queryFn: () => adminApi.getStationHealth(station.station_id),
    refetchInterval: 5_000,   // matches the 5s health broadcast rate
  })

  const cartridges = health?.cartridge_levels
    ? Object.entries(health.cartridge_levels)
    : []

  const slots = health?.charging_slots
    ? Object.entries(health.charging_slots)
    : []

  // Infer max cartridge volume from the largest value seen (default 1000 mL)
  const maxCartridgeMl = cartridges.length
    ? Math.max(...cartridges.map(([, v]) => v), 1000)
    : 1000

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">

        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-50 rounded-lg">
              <Activity size={18} className="text-blue-500" />
            </div>
            <div>
              <h2 className="font-bold text-gray-900">{station.station_serial_no}{station.display_name ? <span className="font-normal text-gray-500"> · {station.display_name}</span> : null}</h2>
              <p className="text-xs text-gray-400">Station #{station.station_id} — Health</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {health && (
              health.station_online ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium
                                 text-green-700 bg-green-50 px-2.5 py-1 rounded-full">
                  <Wifi size={11} />
                  Online
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium
                                 text-red-600 bg-red-50 px-2.5 py-1 rounded-full">
                  <WifiOff size={11} />
                  Offline
                </span>
              )
            )}
            <IconButton icon={X} label="Close" onClick={onClose} />
          </div>
        </div>

        {isLoading ? (
          <div className="flex justify-center py-16">
            <Loader2 size={24} className="animate-spin text-brand-500" />
          </div>
        ) : health ? (
          <div className="p-6 space-y-6">

            {/* Status row */}
            <div className="grid grid-cols-3 gap-3">
              <div className="bg-gray-50 rounded-xl p-3 text-center">
                <p className="text-xs text-gray-400 mb-1">Status</p>
                {statusBadge(health.status)}
              </div>

              {/* Water tank */}
              <div className={`rounded-xl p-3 text-center ${
                health.water_tank_empty == null
                  ? 'bg-gray-50'
                  : health.water_tank_empty
                    ? 'bg-red-50 border border-red-100'
                    : 'bg-blue-50 border border-blue-100'
              }`}>
                <Droplets size={16} className={`mx-auto mb-1 ${
                  health.water_tank_empty ? 'text-red-400' : 'text-blue-400'
                }`} />
                <p className="text-xs font-semibold">
                  {health.water_tank_empty == null
                    ? '—'
                    : health.water_tank_empty
                      ? 'Tank Empty'
                      : 'Tank OK'}
                </p>
              </div>

              {/* Flow rate */}
              <div className="bg-gray-50 rounded-xl p-3 text-center">
                <Wind size={16} className="mx-auto mb-1 text-gray-400" />
                <p className="text-xs text-gray-400 mb-0.5">Flow Rate</p>
                <p className="text-sm font-bold font-mono text-gray-700">
                  {health.flow_rate_per_min != null
                    ? `${health.flow_rate_per_min.toFixed(1)} L/min`
                    : '—'}
                </p>
              </div>
            </div>

            {/* Cartridge levels */}
            {cartridges.length > 0 ? (
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Droplets size={15} className="text-gray-400" />
                  <p className="text-sm font-semibold text-gray-700">
                    Cartridge Levels
                    <span className="ml-2 text-xs font-normal text-gray-400">
                      ({cartridges.length} cartridge{cartridges.length > 1 ? 's' : ''})
                    </span>
                  </p>
                </div>
                <div className="space-y-3">
                  {cartridges.map(([key, ml]) => (
                    <CartridgeBar
                      key={key}
                      label={key.replace('_ml', '').replace('_', ' ')}
                      ml={ml}
                      maxMl={maxCartridgeMl}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <div className="text-center py-5 text-gray-400 bg-gray-50 rounded-xl">
                <Droplets size={22} className="mx-auto mb-2 opacity-30" />
                <p className="text-sm">No cartridge data</p>
              </div>
            )}

            {/* Charging slots */}
            {slots.length > 0 ? (
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Zap size={15} className="text-gray-400" />
                  <p className="text-sm font-semibold text-gray-700">
                    Charging Slots
                    <span className="ml-2 text-xs font-normal text-gray-400">
                      {slots.filter(([, s]) => s.occupied).length}/{slots.length} occupied
                    </span>
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {slots.map(([name, slot]) => (
                    <SlotCard key={name} name={name.replace('_', ' ')} slot={slot} />
                  ))}
                </div>
              </div>
            ) : (
              <div className="text-center py-5 text-gray-400 bg-gray-50 rounded-xl">
                <Zap size={22} className="mx-auto mb-2 opacity-30" />
                <p className="text-sm">No charging slot data</p>
              </div>
            )}

            {/* Footer */}
            <div className="border-t border-gray-100 pt-4 flex items-center justify-between text-xs text-gray-400">
              <span className="flex items-center gap-1">
                <MapPin size={11} />
                {health.last_health_ts
                  ? `Last update: ${formatDateTimeIST(health.last_health_ts, { seconds: true })}`
                  : 'No health data received yet'}
              </span>
              <span className="text-gray-300">Auto-refreshes every 5 s</span>
            </div>

          </div>
        ) : (
          <ErrorState compact title="We could not load this station's health" error={error} onRetry={() => refetch()} />
        )}
      </div>
    </div>
  )
}

/** Where the station's map position comes from: its own GPS, or typed by hand. */
function GpsLocationNote({ station, gps }: { station: Station | null; gps: StationState | null }) {
  const hhmm = (t?: string | null) => t ? formatDateTimeIST(t) : '—'
  const fixOk = gps?.gps_lat != null && gps?.gps_lng != null
  const goodFix = fixOk && (gps?.gps_sats ?? 0) >= 6 && (gps?.gps_hdop ?? 99) < 2
  if (!station) {
    return (
      <p className="text-xs text-gray-500 mb-2">
        Type the position for now. When the station is switched on, its GPS sets the location by itself.
      </p>
    )
  }
  return (
    <div className="rounded-xl border border-gray-100 bg-gray-50 p-3 mb-2 text-sm space-y-1">
      {station.location_source === 'gps' && station.last_known_lat != null ? (
        <p className="text-gray-800">
          <span className="font-semibold text-green-700">From station GPS:</span>{' '}
          {station.last_known_lat.toFixed(6)}, {station.last_known_lng?.toFixed(6)}
          {' · updated '}{hhmm(station.location_updated_at)}
        </p>
      ) : (
        <p className="text-gray-800">
          <span className="font-semibold text-amber-700">Set by hand:</span>{' '}
          {station.last_known_lat != null
            ? `${station.last_known_lat.toFixed(6)}, ${station.last_known_lng?.toFixed(6)}`
            : 'no position yet'}
          {' · '}the GPS will replace this once it has a good fix
        </p>
      )}
      <p className="text-xs text-gray-500">
        {fixOk
          ? <>GPS now: {gps!.gps_lat!.toFixed(6)}, {gps!.gps_lng!.toFixed(6)} · {gps!.gps_sats ?? 0} satellites
              {gps!.gps_hdop != null ? ` · HDOP ${Number(gps!.gps_hdop).toFixed(1)}` : ''}
              {' · '}{goodFix ? 'good fix' : 'weak fix (needs 6+ satellites)'} · {hhmm(gps!.gps_fix_at)}</>
          : 'GPS now: no fix from the station yet.'}
      </p>
    </div>
  )
}

// Fix default marker icon
// @ts-expect-error icon fix
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-shadow.png',
})

function MapPicker({ lat, lng, onChange }: { lat: number; lng: number; onChange: (lat: number, lng: number) => void }) {
  const MapEvents = () => {
    useMapEvents({
      click(e) { onChange(e.latlng.lat, e.latlng.lng) }
    })
    return null
  }
  return (
    <div className="h-64 w-full rounded-xl overflow-hidden border border-gray-200 mt-2">
      <MapContainer center={[lat || 20.5937, lng || 78.9629]} zoom={15} style={{ height: '100%', width: '100%' }}>
        <SwitchableTiles />
        <Marker position={[lat || 20.5937, lng || 78.9629]} />
        <MapEvents />
      </MapContainer>
    </div>
  )
}

// ── Main page ──────────────────────────────────────────────────────────────────
/* ── Live strip ────────────────────────────────────────────────────────────────
 * One line per station: what it is doing now, straight off station_state over
 * Realtime, with a link into the full live console. Seeded by one fetch; there
 * is no polling (the 1 s tick only ages the heartbeat text).
 */
function LiveStrip() {
  const statesQ = useQuery({ queryKey: ['station-states-all'], queryFn: telemetryApi.listStationStates })
  const dronesQ = useQuery({ queryKey: ['drone-states-all'],  queryFn: telemetryApi.listDroneStates })
  const metaQ   = useQuery({ queryKey: ['station-meta-all'],  queryFn: telemetryApi.listStations })

  const [states, setStates] = useState<StationState[]>([])
  const [drones, setDrones] = useState<DroneStateRow[]>([])
  useEffect(() => { if (statesQ.data) setStates(statesQ.data) }, [statesQ.data])
  useEffect(() => { if (dronesQ.data) setDrones(dronesQ.data) }, [dronesQ.data])

  useEffect(() => {
    const offs = states.map((st) => subscribeStationState(st.station_id, (r) =>
      setStates((prev) => prev.map((x) => x.station_id === r.station_id ? { ...x, ...r } : x))))
    return () => { offs.forEach((o) => o()) }
  }, [states.length])   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const offs = drones.map((d) => subscribeDroneState(d.drone_id, (r) =>
      setDrones((prev) => prev.map((x) => x.drone_id === r.drone_id ? { ...x, ...r } : x))))
    return () => { offs.forEach((o) => o()) }
  }, [drones.length])   // eslint-disable-line react-hooks/exhaustive-deps

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])

  if (metaQ.isLoading || statesQ.isLoading) return <CardListSkeleton count={1} />

  return (
    <div className="card !p-0 overflow-hidden" data-testid="station-live-strip">
      <div className="px-4 py-2.5 border-b border-neutral-100 flex items-center gap-2">
        <Activity size={13} className="text-neutral-400" />
        <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400">Live now</p>
        <span className="text-[11px] text-neutral-400 ml-auto">updates by itself</span>
      </div>
      {!metaQ.data || !statesQ.data ? (
        <ErrorState compact title="We could not load the live status" error={metaQ.error ?? statesQ.error}
          onRetry={() => { metaQ.refetch(); statesQ.refetch() }} />
      ) : metaQ.data.length === 0 ? (
        <p className="px-4 py-4 text-sm text-neutral-500">No stations yet.</p>
      ) : metaQ.data.map((m) => {
        // Without a heartbeat the row only holds its starting values.
        const st = states.find((x) => x.station_id === m.station_id && x.last_heartbeat) ?? null
        const dr = drones.find((x) => x.operation_id != null && st?.operation_id === x.operation_id)
        const age = ageMs(st?.last_heartbeat, now)
        const stale = age == null || age > STALE_HEARTBEAT_MS
        const phase = stationPhaseLabel(st, [])
        return (
          <Link key={m.station_id} to={`/admin/stations/${m.station_id}/live`}
            className="flex items-center gap-3 px-4 py-3 border-b border-neutral-100 last:border-0 hover:bg-neutral-50 transition-colors">
            <Radio size={15} className={stale ? 'text-neutral-300' : 'text-emerald-600'} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-neutral-900 truncate">
                {m.station_serial_no}
                <span className="font-normal text-neutral-400"> · {m.status}</span>
              </p>
              <p className="text-xs text-neutral-500 truncate">
                {stale && st && 'Last known: '}{phase.title}
                {st?.water_level_l != null && ` · water ${Number(st.water_level_l).toFixed(1)} L`}
                {st?.drone_docked && ' · drone docked'}
              </p>
            </div>
            {dr && (
              <span className="hidden sm:flex items-center gap-1 text-xs text-neutral-500">
                <Plane size={12} /> {dr.battery_pct != null ? `${dr.battery_pct}%` : '—'}
                {dr.spraying && <span className="badge-blue ml-1 !py-0">spraying</span>}
              </span>
            )}
            {st?.last_error && <AlertTriangle size={14} className="text-rose-500 shrink-0" />}
            {age == null ? (
              <span className="badge-gray whitespace-nowrap">never reported</span>
            ) : stale ? (
              <span className="badge-yellow whitespace-nowrap">not live · {ageText(age)}</span>
            ) : (
              <span className="badge-green whitespace-nowrap">live · {ageText(age)}</span>
            )}
            <ChevronRight size={16} className="text-neutral-300 shrink-0" />
          </Link>
        )
      })}
    </div>
  )
}

export default function StationsPage() {
  const qc = useQueryClient()
  const [showForm, setShowForm]       = useState(false)
  const [editing, setEditing]         = useState<Station | null>(null)
  const [healthStation, setHealth]    = useState<Station | null>(null)

  const { data: stations, isLoading, error, refetch } = useQuery<Station[]>({
    queryKey: ['admin-stations'],
    queryFn: adminApi.listStations,
  })

  const { register, handleSubmit, reset, setValue, watch, formState: { isSubmitting } } = useForm()

  const lat = watch('last_known_lat')
  const lng = watch('last_known_lng')
  const opMode = watch('operation_mode') || 'Spray'

  const [mapOpen, setMapOpen] = useState(false)
  // "Set by hand (no GPS fix)": typing a position is only for a station whose
  // GPS has no fix yet. The station's GPS overwrites it once it has one.
  const [manualLoc, setManualLoc] = useState(false)
  const gpsQ = useQuery({
    queryKey: ['station-gps', editing?.station_id],
    queryFn: () => telemetryApi.getStationState(editing!.station_id),
    enabled: showForm && !!editing,
    refetchInterval: showForm && editing ? 10_000 : false,
  })
  const gpsNow = gpsQ.data

  const create = useMutation({
    mutationFn: (d: any) => {
      // Coerce numeric fields from form strings to numbers
      const payload = {
        ...d,
        minutes_per_acre: Number(d.minutes_per_acre),
        station_refill_time_mins: Number(d.station_refill_time_mins),
        base_setup_time_mins: Number(d.base_setup_time_mins),
        price_per_acre: Number(d.price_per_acre),
        area_per_refill: Number(d.area_per_refill),
        pad_auto_charge: !!d.pad_auto_charge,
        pad_charge_start_delay_s: Number(d.pad_charge_start_delay_s),
        pad_charge_stop_before_arm_s: Number(d.pad_charge_stop_before_arm_s),
        last_known_lat: d.last_known_lat === "" ? null : Number(d.last_known_lat),
        last_known_lng: d.last_known_lng === "" ? null : Number(d.last_known_lng),
        location_manual: !editing || manualLoc,
      }
      return editing ? adminApi.updateStation(editing.station_id, payload) : adminApi.createStation(payload)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-stations'] })
      toast.success(editing ? 'Station updated' : 'Station created')
      setShowForm(false); setEditing(null)
    },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not save the station')),
  })

  const del = useMutation({
    mutationFn: (id: number) => adminApi.deleteStation(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin-stations'] }); toast.success('Deleted') },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not delete the station')),
  })

  const openAdd = () => { setEditing(null); reset(NEW_STATION); setManualLoc(true); setMapOpen(false); setShowForm(true) }
  const openEdit = (s: Station) => {
    setEditing(s); reset(s); setMapOpen(false)
    setManualLoc(s.location_source !== 'gps' && s.last_known_lat == null)
    setShowForm(true)
  }

  const location = (s: Station) => s.last_known_lat != null && s.last_known_lng != null
    ? `${s.last_known_lat.toFixed(4)}, ${s.last_known_lng.toFixed(4)}`
    : null

  const actions = (s: Station) => (
    <div className="flex items-center gap-1">
      <button onClick={() => setHealth(s)}
        className="text-xs font-medium min-h-[36px] px-3 rounded-lg bg-blue-50 text-blue-700
                   hover:bg-blue-100 flex items-center gap-1">
        <Activity size={12} aria-hidden /> Health
      </button>
      <IconButton icon={Edit2} label={`Edit ${s.station_serial_no}`} onClick={() => openEdit(s)} />
      <IconButton icon={Trash2} danger label={`Delete ${s.station_serial_no}`} disabled={del.isPending}
        onClick={() => { if (confirm(`Delete station ${s.station_serial_no}?`)) del.mutate(s.station_id) }} />
    </div>
  )

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-gray-900">Base Stations{stations && ` (${stations.length})`}</h1>
        <button onClick={openAdd} className="btn-primary shrink-0"><Plus size={16} /> Add Station</button>
      </div>

      <LiveStrip />

      {/* Form modal */}
      {showForm && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl p-6 my-8">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-bold text-lg">{editing ? 'Edit Station' : 'Add Station'}</h2>
              <IconButton icon={X} label="Close" onClick={() => { setShowForm(false); setEditing(null) }} />
            </div>
            <form onSubmit={handleSubmit((d) => create.mutate(d))} className="space-y-6">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Serial No</label>
                  <input {...register('station_serial_no', { required: true })} className="input" placeholder="STA-001" disabled={!!editing} />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Active Date</label>
                  <input {...register('active_date', { required: true })} type="date" className="input" disabled={!!editing} />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Name farmers see</label>
                <input {...register('display_name')} className="input" placeholder="Village name, e.g. Honaga" maxLength={40} />
                <p className="text-xs text-gray-500 mt-1">Shown on the farmer's map instead of the serial number.</p>
              </div>

              {editing && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Status</label>
                  <select {...register('status')} className="input">
                    <option>Active</option><option>Maintenance</option><option>Offline</option><option>Inactive</option>
                  </select>
                </div>
              )}

              <div className="border-t border-gray-100 pt-4 space-y-4">
                <p className="text-xs font-bold text-gray-400 uppercase tracking-widest">Operational Parameters</p>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Spray Speed (min/acre)</label>
                    <input {...register('minutes_per_acre')} type="number" step="0.1" className="input" placeholder="10" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Refill Time (mins)</label>
                    <input {...register('station_refill_time_mins')} type="number" className="input" placeholder="5" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Setup Buffer (mins)</label>
                    <input {...register('base_setup_time_mins')} type="number" className="input" placeholder="15" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Price Per Acre (₹)</label>
                    <input {...register('price_per_acre')} type="number" className="input" placeholder="550" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Area Per Refill (acre/refill)</label>
                    <input {...register('area_per_refill')} type="number" step="0.1" className="input" placeholder="10" />
                  </div>
                </div>

                <div className="bg-gray-50 p-4 rounded-xl space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm font-semibold text-gray-900">Operation Mode</p>
                      <p className="text-xs text-gray-500">Determines visual indicators & nozzle flow</p>
                    </div>
                    <div className="flex bg-white rounded-lg p-1 border border-gray-200">
                      {['Spray', 'Spread'].map(mode => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setValue('operation_mode', mode)}
                          className={`px-4 py-1.5 text-sm font-medium rounded-md transition-all ${
                            opMode === mode ? 'bg-brand-600 text-white shadow-sm' : 'text-gray-500 hover:text-gray-700'
                          }`}
                        >
                          {mode}
                        </button>
                      ))}
                      <input type="hidden" {...register('operation_mode')} />
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Daily Start</label>
                    <input {...register('daily_start_time')} type="time" className="input" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Daily End</label>
                    <input {...register('daily_end_time')} type="time" className="input" />
                  </div>
                </div>

                <div className="mt-4">
                  <label htmlFor="cover_open_time" className="block text-sm font-medium text-gray-700 mb-1">Covers open every day at (IST)</label>
                  <input id="cover_open_time" {...register('cover_open_time', { required: true })} type="time" className="input"
                    aria-describedby="cover_open_help" />
                  <p id="cover_open_help" className="text-xs text-gray-500 mt-1">
                    The glass covers flip open at this time and close when all of the day's work is done.
                    On a day with no jobs they close at Daily End.
                  </p>
                </div>

                {/* Charging on the landing pad */}
                <div className="mt-4 rounded-xl border border-gray-200 p-3 space-y-3">
                  <label className="flex items-start gap-2.5 text-sm text-gray-700 select-none">
                    <input type="checkbox" {...register('pad_auto_charge')} className="mt-0.5" />
                    <span>
                      <span className="font-medium text-gray-900">Auto charge on pad</span>
                      <span className="block text-xs text-gray-500">
                        When the drone lands and switches off on the pad, the station turns the charger on.
                        Before every take-off it turns it off first. Untick to never charge on the pad.
                      </span>
                    </span>
                  </label>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="pad_start" className="block text-sm font-medium text-gray-700 mb-1">Start charging after landing (s)</label>
                      <input id="pad_start" {...register('pad_charge_start_delay_s')} type="number" min={0} max={600} step={1} className="input" />
                    </div>
                    <div>
                      <label htmlFor="pad_stop" className="block text-sm font-medium text-gray-700 mb-1">Charger off before arming (s)</label>
                      <input id="pad_stop" {...register('pad_charge_stop_before_arm_s')} type="number" min={0} max={600} step={1} className="input" />
                    </div>
                  </div>
                </div>
              </div>

              <div className="border-t border-gray-100 pt-4">
                <div className="flex items-center justify-between mb-2">
                  <p className="text-xs font-bold text-gray-400 uppercase tracking-widest">Location</p>
                  {manualLoc && (
                    <button type="button" onClick={() => setMapOpen(!mapOpen)} className="text-brand-600 text-xs font-medium hover:underline">
                      {mapOpen ? 'Hide Map' : 'Select on Map'}
                    </button>
                  )}
                </div>
                <GpsLocationNote station={editing} gps={gpsNow ?? null} />
                <label className="flex items-center gap-2 text-sm text-gray-700 mb-3">
                  <input type="checkbox" checked={manualLoc}
                    onChange={(e) => { setManualLoc(e.target.checked); if (!e.target.checked) setMapOpen(false) }} />
                  Set by hand (no GPS fix)
                </label>
                {manualLoc && (
                  <>
                    <div className="grid grid-cols-2 gap-3 mb-2">
                      <input {...register('last_known_lat')} type="number" step="any" className="input" placeholder="Lat" />
                      <input {...register('last_known_lng')} type="number" step="any" className="input" placeholder="Lng" />
                    </div>
                    <p className="text-xs text-gray-500 mb-3">
                      Use this only until the station's GPS has a fix. Once it has one, the GPS position replaces what you type.
                    </p>
                  </>
                )}
                {manualLoc && mapOpen && (
                  <MapPicker lat={parseFloat(lat)} lng={parseFloat(lng)} onChange={(lt, lg) => {
                    setValue('last_known_lat', lt)
                    setValue('last_known_lng', lg)
                  }} />
                )}
              </div>

              <div className="flex gap-3 pt-4">
                <button type="button" onClick={() => { setShowForm(false); setEditing(null) }}
                  className="btn-secondary flex-1 py-3">Cancel</button>
                <button type="submit" disabled={isSubmitting} className="btn-primary flex-1 py-3 text-base">
                  {create.isPending ? 'Saving…' : 'Save Station'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {isLoading ? <TableSkeleton cols={5} /> : !stations ? (
        <ErrorState title="We could not load the stations" error={error} onRetry={() => refetch()} />
      ) : stations.length === 0 ? (
        <EmptyState icon={Radio} title="No stations yet"
          description="Add your first base station to start serving the fields around it." />
      ) : (
        <>
          <Table.CardList items={stations} getKey={(s) => s.station_id} render={(s) => (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-gray-900 truncate">{s.station_serial_no}</p>
                  <p className="text-xs text-gray-500">
                    {location(s) ?? 'No location'}{s.location_source === 'gps' ? ' (GPS)' : ''} · Active since {formatDateIST(s.active_date)}
                  </p>
                </div>
                {statusBadge(s.status)}
              </div>
              {actions(s)}
            </>
          )} />

          <Table className="hidden sm:block">
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell sticky>Serial No</Table.HeaderCell>
                  <Table.HeaderCell>Status</Table.HeaderCell>
                  <Table.HeaderCell>Location</Table.HeaderCell>
                  <Table.HeaderCell>Active Date</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {stations.map((s) => (
                  <Table.Row key={s.station_id}>
                    <Table.Cell sticky className="font-medium">{s.station_serial_no}</Table.Cell>
                    <Table.Cell>{statusBadge(s.status)}</Table.Cell>
                    <Table.Cell className="whitespace-nowrap">
                      {location(s) ?? '—'}
                      {s.location_source === 'gps' && <span className="badge-green ml-2">GPS</span>}
                    </Table.Cell>
                    <Table.Cell className="whitespace-nowrap">{formatDateIST(s.active_date)}</Table.Cell>
                    <Table.Cell>{actions(s)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Table>
        </>
      )}

      {/* Health modal */}
      {healthStation && (
        <StationHealthModal station={healthStation} onClose={() => setHealth(null)} />
      )}
    </div>
  )
}
