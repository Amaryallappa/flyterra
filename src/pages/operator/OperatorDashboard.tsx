import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { MapContainer, Marker, Popup, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Activity, Map as MapIcon, ClipboardList } from 'lucide-react'
import { operatorApi } from '@/api/operator'
import { ageMs, ageText, STALE_HEARTBEAT_MS, telemetryApi } from '@/api/telemetry'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import { Badge, DashboardSkeleton, EmptyState, ErrorState } from '@/components/ui'
import { useAuth } from '@/contexts/AuthContext'
import { formatAcres, formatTimeRangeIST } from '@/utils/format'

interface TodayJob {
  booking_id: number
  service_status: string
  scheduled_start: string
  scheduled_end: string
  total_acres: number
  field_count: number
}

const INDIA: [number, number] = [20.5937, 78.9629]
const DRONE_POLL_MS = 5_000

const droneIcon = L.divIcon({
  className: '',
  html: `<div style="width:20px;height:20px;background:#16a34a;border-radius:50%;border:2px solid white;box-shadow:0 2px 6px rgba(0,0,0,.4)"></div>`,
  iconSize: [20, 20], iconAnchor: [10, 10],
})
const stationIcon = L.divIcon({
  className: '',
  html: `<div style="width:18px;height:18px;background:#fff;border-radius:5px;border:4px solid #18181B;box-shadow:0 2px 6px rgba(0,0,0,.4)"></div>`,
  iconSize: [18, 18], iconAnchor: [9, 9],
})

/** Frames everything once it is known, then leaves the map to the operator. */
function FitOnce({ points }: { points: Array<[number, number]> }) {
  const map = useMap()
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (done || points.length === 0) return
    map.fitBounds(L.latLngBounds(points), { padding: [50, 50], maxZoom: 15 })
    setDone(true)
  }, [map, points, done])
  return null
}

export default function OperatorDashboard() {
  // The database already limits an operator to their own stations; this list
  // is only used to pick which stations to draw on the map.
  const myQ = useQuery({ queryKey: ['my-station-ids'], queryFn: operatorApi.myStationIds, staleTime: 60_000 })
  const myIds = myQ.data ? new Set(myQ.data) : null

  const jobsQ     = useQuery({ queryKey: ['op-today'],   queryFn: operatorApi.getTodayJobs, refetchInterval: 30_000 })
  const pendingQ  = useQuery({ queryKey: ['op-pending'], queryFn: operatorApi.listPendingFields })
  const dronesQ   = useQuery({ queryKey: ['operator-drones'], queryFn: operatorApi.getDrones })
  const stationsQ = useQuery({ queryKey: ['station-meta-all'], queryFn: telemetryApi.listStations })
  const statesQ   = useQuery({
    queryKey: ['drone-states-all'], queryFn: telemetryApi.listDroneStates, refetchInterval: DRONE_POLL_MS,
  })

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])

  if (jobsQ.isLoading || pendingQ.isLoading) return <DashboardSkeleton />
  if (!jobsQ.data || !pendingQ.data) return (
    <div className="card">
      <ErrorState title="We could not load your dashboard" error={jobsQ.error ?? pendingQ.error}
        onRetry={() => { jobsQ.refetch(); pendingQ.refetch() }} />
    </div>
  )

  const todayJobs: TodayJob[] = jobsQ.data
  const mine = (id: number | null) => myIds == null || (id != null && myIds.has(id))
  const drones = new Map<number, string>((dronesQ.data ?? [])
    .filter((d) => mine(d.station_id))
    .map((d): [number, string] => [d.drone_id, d.drone_serial_no]))

  // Only a fresh heartbeat counts. An old row still says "flying" long after the
  // drone was switched off, so it must not be counted or drawn as if it were.
  const live = (statesQ.data ?? []).filter((s) => {
    const age = ageMs(s.last_heartbeat, now)
    return drones.has(s.drone_id) && s.online && age != null && age <= STALE_HEARTBEAT_MS
  })
  const liveOnMap = live.filter((s) => s.gps_lat != null && s.gps_lng != null)
  const stations = (stationsQ.data ?? [])
    .filter((s) => mine(s.station_id) && s.last_known_lat != null && s.last_known_lng != null)
  const liveUnknown = !statesQ.data || !dronesQ.data
  const liveError = statesQ.error ?? dronesQ.error

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>

      <div className="grid grid-cols-3 gap-3 sm:gap-4">
        {[
          { label: "Today's jobs",     value: todayJobs.length,     to: '/operator/jobs',   icon: ClipboardList, color: 'bg-blue-50 text-blue-600' },
          { label: 'Drones live now',  value: liveUnknown ? '—' : live.length, to: '/operator/drones', icon: Activity, color: 'bg-green-50 text-green-600' },
          { label: 'Fields to verify', value: pendingQ.data.length, to: '/operator/fields', icon: MapIcon,       color: 'bg-yellow-50 text-yellow-600' },
        ].map(({ label, value, to, icon: Icon, color }) => (
          <Link key={label} to={to} className="card !p-4 sm:!p-6 hover:shadow-md transition-shadow">
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${color} mb-2`}>
              <Icon size={18} aria-hidden />
            </div>
            <div className="text-2xl font-bold">{value}</div>
            <div className="text-xs sm:text-sm text-gray-600">{label}</div>
          </Link>
        ))}
      </div>

      <div className="card !p-0 overflow-hidden">
        <div className="p-4 border-b flex items-center justify-between gap-3">
          <h2 className="font-semibold text-gray-900">Live drone map</h2>
          {liveError ? (
            <button onClick={() => { statesQ.refetch(); dronesQ.refetch() }}
              className="text-xs font-medium text-rose-700 underline">Drone status failed to load. Try again</button>
          ) : liveUnknown ? null : live.length > 0 ? (
            <span className="flex items-center gap-1.5 text-xs text-green-700 font-medium">
              <span className="w-2 h-2 bg-green-500 rounded-full animate-pulse" />
              {live.length} live
            </span>
          ) : (
            <span className="text-xs text-gray-600">No drone is reporting right now</span>
          )}
        </div>
        <div className="h-[320px] sm:h-[420px]">
          <MapContainer center={INDIA} zoom={5} style={{ height: '100%', width: '100%' }}>
            <SatelliteTiles />
            <FitOnce points={stations.map((s): [number, number] => [Number(s.last_known_lat), Number(s.last_known_lng)])} />
            {stations.map((s) => (
              <Marker key={`s${s.station_id}`} position={[Number(s.last_known_lat), Number(s.last_known_lng)]} icon={stationIcon}>
                <Popup>{s.station_serial_no} base station</Popup>
              </Marker>
            ))}
            {liveOnMap.map((d) => (
              <Marker key={d.drone_id} position={[Number(d.gps_lat), Number(d.gps_lng)]} icon={droneIcon}>
                <Popup>
                  <div className="text-xs">
                    <p className="font-bold">{drones.get(d.drone_id)}</p>
                    {d.phase && <p>{d.phase.replace(/_/g, ' ')}</p>}
                    {d.altitude_m != null && <p>Altitude {Number(d.altitude_m).toFixed(1)} m</p>}
                    {d.battery_pct != null && <p>Battery {d.battery_pct}%</p>}
                    <p>Reported {ageText(ageMs(d.last_heartbeat, now))}</p>
                  </div>
                </Popup>
              </Marker>
            ))}
          </MapContainer>
        </div>
      </div>

      <div className="card">
        <h2 className="font-semibold text-gray-900 mb-4">Today's schedule</h2>
        {todayJobs.length === 0 ? (
          <EmptyState icon={ClipboardList} title="No jobs today" className="py-6"
            action={<Link to="/operator/jobs" className="btn-secondary text-sm">See all jobs</Link>} />
        ) : (
          <div className="space-y-3">
            {todayJobs.map((job) => (
              <Link to="/operator/jobs" key={job.booking_id}
                className="flex items-center justify-between gap-3 p-3 bg-gray-50 hover:bg-gray-100 rounded-lg text-sm">
                <div>
                  <p className="font-medium">
                    #{job.booking_id} · {job.field_count} field{job.field_count !== 1 ? 's' : ''} · {formatAcres(job.total_acres)}
                  </p>
                  <p className="text-gray-600 text-xs">{formatTimeRangeIST(job.scheduled_start, job.scheduled_end)}</p>
                </div>
                <Badge status={job.service_status} />
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
