import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { MapContainer, Polygon, Polyline, Marker, Popup, useMap } from 'react-leaflet'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import Hls from 'hls.js'
import { operatorApi } from '@/api/operator'
import { supabase, supabaseErrorMsg } from '@/api/supabase'
import { rulesApi } from '@/api/chemicals'
import { useAuth } from '@/contexts/AuthContext'
import toast from 'react-hot-toast'
import {
  Loader2, Monitor, WifiOff, Wifi, AlertTriangle, Plane, Radio, Crosshair,
  Battery, Droplets, Navigation, Satellite, Gauge, Video, VideoOff, Play, Pause,
  Home, PlayCircle, OctagonX, Power, ArrowUpFromLine, ArrowDownToLine, SprayCan,
  MapPin, RefreshCw, ChevronDown, ChevronUp, CheckCircle2, Clock,
} from 'lucide-react'
import { CardListSkeleton, ErrorState, IconButton, Table } from '@/components/ui'
import { cn } from '@/utils/cn'
import { formatTimeIST } from '@/utils/format'
import DroneDetailPanel, { buildGcsUrl, type Drone } from '@/components/DroneDetailPanel'

// ── Tuning ────────────────────────────────────────────────────────────────────

/** A heartbeat older than this means the screen is frozen, not the drone hovering. */
const STALE_LINK_MS = 10_000
const TELEMETRY_POLL_MS = 2_000
const COMMAND_POLL_MS = 2_000
const TRAIL_MAX_POINTS = 600
/** Don't record a breadcrumb for GPS jitter below ~0.5 m. */
const TRAIL_MIN_STEP_DEG = 0.000005

const DEFAULT_CENTER: [number, number] = [20.5937, 78.9629]

// ── Types ─────────────────────────────────────────────────────────────────────

interface DroneState {
  drone_id: number
  operation_id: number | null
  booking_id: number | null
  online: boolean
  armed: boolean
  flight_mode: string | null
  phase: string | null
  gps_lat: number | null
  gps_lng: number | null
  altitude_m: number | null
  heading_deg: number | null
  groundspeed_mps: number | null
  battery_pct: number | null
  battery_v: number | null
  gps_sats: number | null
  gps_fix_type: number | null
  tank_level_l: number | null
  spraying: boolean
  wp_seq: number | null
  wp_total: number | null
  last_heartbeat: string | null
  updated_at: string
}

type CommandState = 'Pending' | 'Sent' | 'Acked' | 'Rejected' | 'Failed' | 'Expired'

interface DroneCommand {
  command_id: number
  drone_id: number
  booking_id: number | null
  command: string
  params: Record<string, unknown> | null
  state: CommandState
  result: Record<string, unknown> | null
  error_text: string | null
  issued_at: string
  sent_at: string | null
  completed_at: string | null
}

type CommandName =
  | 'arm' | 'disarm' | 'takeoff' | 'land' | 'rtl' | 'set_mode' | 'goto'
  | 'start_mission' | 'pause' | 'resume' | 'set_current_wp'
  | 'sprayer_on' | 'sprayer_off' | 'emergency_stop'

/** Commands that put the aircraft in the air, start spraying, or cut the motors.
 *  Each one asks for a confirmation that names the drone first. */
const NEEDS_CONFIRM: CommandName[] = ['arm', 'takeoff', 'emergency_stop', 'sprayer_on']

const TERMINAL: CommandState[] = ['Acked', 'Rejected', 'Failed', 'Expired']

type RawCoord = [number, number] | { lat: number; lng: number }

// ── Small helpers ─────────────────────────────────────────────────────────────

const num = (v: unknown): number | null => {
  if (v == null) return null
  const x = Number(v)
  return Number.isFinite(x) ? x : null
}

function fmt(v: unknown, decimals = 1, unit = ''): string {
  const x = num(v)
  return x == null ? '—' : `${x.toFixed(decimals)}${unit}`
}

function toLatLng(c: RawCoord): [number, number] {
  return Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [Number(c.lat), Number(c.lng)]
}

function gpsFixLabel(fix: number | null): string {
  switch (fix) {
    case null: return '—'
    case 0:
    case 1: return 'No fix'
    case 2: return '2D fix'
    case 3: return '3D fix'
    case 4: return 'DGPS'
    case 5: return 'RTK float'
    case 6: return 'RTK fixed'
    default: return `Fix ${fix}`
  }
}

function ageText(ms: number): string {
  if (ms < 1000) return 'just now'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s ago`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m ago`
}

function statusBadge(s: string) {
  const cls =
    s === 'Active'      ? 'badge-green' :
    s === 'In_Use'      ? 'badge-blue'  :
    s === 'Maintenance' ? 'badge-yellow': 'badge-red'
  return <span className={cls}>{s.replace('_', ' ')}</span>
}

function commandBadge(s: CommandState) {
  const cls =
    s === 'Acked'    ? 'badge-green'  :
    s === 'Sent'     ? 'badge-blue'   :
    s === 'Pending'  ? 'badge-yellow' :
    s === 'Expired'  ? 'badge-gray'   : 'badge-red'
  return <span className={cls}>{s}</span>
}

// ── Map pieces ────────────────────────────────────────────────────────────────

/** Arrow-head marker that points where the drone is heading. Redrawn whenever
 *  the heading or the spraying flag changes. */
function droneIcon(headingDeg: number, spraying: boolean, stale: boolean): L.DivIcon {
  const fill = stale ? '#a1a1aa' : spraying ? '#0284c7' : '#18181B'
  return L.divIcon({
    className: '',
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    html: `
      <div style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;">
        <div style="position:absolute;width:34px;height:34px;border-radius:9999px;
                    background:${fill}1f;border:1px solid ${fill}55;"></div>
        <svg width="20" height="20" viewBox="0 0 24 24" style="transform:rotate(${headingDeg}deg);">
          <path d="M12 2 L19 21 L12 16.5 L5 21 Z" fill="${fill}" stroke="#ffffff" stroke-width="1.2"
                stroke-linejoin="round"/>
        </svg>
      </div>`,
  })
}

function stationIcon(): L.DivIcon {
  return L.divIcon({
    className: '',
    iconSize: [22, 22],
    iconAnchor: [11, 11],
    html: `
      <div style="width:22px;height:22px;border-radius:6px;background:#fff;border:2px solid #18181B;
                  display:flex;align-items:center;justify-content:center;">
        <div style="width:8px;height:8px;background:#18181B;border-radius:2px;"></div>
      </div>`,
  })
}

/** Keeps the live position in view without fighting the operator's panning. */
function FollowDrone({ position, follow }: { position: [number, number] | null; follow: boolean }) {
  const map = useMap()
  useEffect(() => {
    if (!follow || !position) return
    map.panTo(position, { animate: true, duration: 0.5 })
  }, [map, follow, position?.[0], position?.[1]]) // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

// ── Telemetry tile ────────────────────────────────────────────────────────────

function Tile({
  label, value, sub, icon, tone = 'normal',
}: {
  label: string
  value: string
  sub?: string
  icon?: React.ReactNode
  tone?: 'normal' | 'warn' | 'bad' | 'good'
}) {
  const valueCls =
    tone === 'bad'  ? 'text-rose-600' :
    tone === 'warn' ? 'text-amber-600' :
    tone === 'good' ? 'text-emerald-600' : 'text-neutral-800'
  return (
    <div className="bg-neutral-50 rounded-lg px-3 py-2 border border-neutral-100">
      <p className="text-[10px] text-neutral-400 uppercase tracking-wide leading-tight flex items-center gap-1">
        {icon}{label}
      </p>
      <p className={`text-sm font-bold tabular-nums leading-tight mt-0.5 ${valueCls}`}>{value}</p>
      {sub && <p className="text-[10px] text-neutral-400 leading-tight mt-0.5">{sub}</p>}
    </div>
  )
}

function Meter({
  label, pct, text, tone,
}: {
  label: string
  pct: number
  text: string
  tone: 'good' | 'warn' | 'bad' | 'unknown'
}) {
  const bar =
    tone === 'bad'  ? 'bg-rose-500' :
    tone === 'warn' ? 'bg-amber-500' :
    tone === 'good' ? 'bg-emerald-500' : 'bg-neutral-300'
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

// ── Live video ────────────────────────────────────────────────────────────────

function LiveVideo({ url, serial }: { url: string | null; serial: string }) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setFailed(null)
    const video = videoRef.current
    if (!url || !video) return

    let hls: Hls | null = null
    const nativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== ''

    if (Hls.isSupported()) {
      hls = new Hls({ lowLatencyMode: true, liveDurationInfinity: true, manifestLoadingMaxRetry: 1 })
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        // Only a fatal error means the feed is unusable — recoverable ones are
        // retried by hls.js itself and must not blank the panel.
        if (!data.fatal) return
        setFailed(data.details ? String(data.details) : 'stream error')
        hls?.destroy()
        hls = null
      })
      hls.loadSource(url)
      hls.attachMedia(video)
      video.play().catch(() => { /* autoplay blocked — operator can press play */ })
    } else if (nativeHls) {
      video.src = url
      video.play().catch(() => { /* ignore */ })
    } else {
      setFailed('this browser cannot play HLS')
    }

    return () => {
      hls?.destroy()
      try { video.removeAttribute('src'); video.load() } catch { /* ignore */ }
    }
  }, [url, attempt])

  if (!url) {
    return (
      <div className="h-full min-h-[180px] rounded-xl border border-dashed border-neutral-200 bg-neutral-50
                      flex flex-col items-center justify-center text-center p-4">
        <VideoOff size={20} className="text-neutral-300" />
        <p className="text-sm font-medium text-neutral-500 mt-2">No feed configured</p>
        <p className="text-xs text-neutral-400 mt-1">
          Set a live video URL for {serial} in Admin → Drones to see the camera here.
        </p>
      </div>
    )
  }

  let host = ''
  try { host = new URL(url).host } catch { host = 'configured source' }

  return (
    <div className="relative h-full min-h-[180px] rounded-xl overflow-hidden bg-neutral-900">
      <video
        ref={videoRef}
        muted
        playsInline
        controls
        className="w-full h-full object-contain bg-neutral-900"
      />
      <span className="absolute top-2 left-2 text-[10px] font-medium text-white/80 bg-black/50
                       px-2 py-0.5 rounded-full flex items-center gap-1">
        <Video size={10} /> {host}
      </span>
      {failed && (
        <div className="absolute inset-0 bg-neutral-900/90 flex flex-col items-center justify-center text-center p-4">
          <VideoOff size={20} className="text-neutral-400" />
          <p className="text-sm font-medium text-neutral-200 mt-2">Feed unavailable</p>
          <p className="text-xs text-neutral-400 mt-1">The camera stream did not respond ({failed}).</p>
          <button onClick={() => setAttempt((a) => a + 1)}
            className="mt-3 text-xs font-medium px-3 py-1.5 rounded-lg bg-white/10 text-white hover:bg-white/20
                       flex items-center gap-1.5">
            <RefreshCw size={12} /> Retry
          </button>
        </div>
      )}
    </div>
  )
}

// ── Command console ───────────────────────────────────────────────────────────

interface PendingConfirm {
  command: CommandName
  params: Record<string, unknown>
  label: string
  detail: string
}

function CommandConsole({
  drone, state, linkOk, blockedReason, issuedBy,
}: {
  drone: Drone
  state: DroneState | null
  linkOk: boolean
  blockedReason: string | null
  issuedBy: string | null
}) {
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null)
  const [sending, setSending] = useState<CommandName | null>(null)
  const [lastId, setLastId] = useState<number | null>(null)

  // Command params the operator can set
  const [alt, setAlt] = useState('10')
  const [mode, setMode] = useState('GUIDED')
  const [wpSeq, setWpSeq] = useState('0')
  const [gotoLat, setGotoLat] = useState('')
  const [gotoLng, setGotoLng] = useState('')
  const [gotoAlt, setGotoAlt] = useState('30')

  // Prefill goto with wherever the drone is right now
  useEffect(() => {
    if (gotoLat === '' && state?.gps_lat != null) setGotoLat(String(state.gps_lat.toFixed(6)))
    if (gotoLng === '' && state?.gps_lng != null) setGotoLng(String(state.gps_lng.toFixed(6)))
  }, [state?.gps_lat, state?.gps_lng]) // eslint-disable-line react-hooks/exhaustive-deps

  const {
    data: commands = [], isError: cmdErr, error: cmdErrObj, refetch: refetchCmds,
  } = useQuery<DroneCommand[]>({
    queryKey: ['drone-commands', drone.drone_id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('drone_commands')
        .select('command_id, drone_id, booking_id, command, params, state, result, error_text, issued_at, sent_at, completed_at')
        .eq('drone_id', drone.drone_id)
        .order('command_id', { ascending: false })
        .limit(8)
      if (error) throw error
      return (data ?? []) as DroneCommand[]
    },
    refetchInterval: COMMAND_POLL_MS,
  })

  // Tell the operator the outcome of the command they just sent, once.
  const reportedRef = useRef<Set<number>>(new Set())
  useEffect(() => {
    for (const c of commands) {
      if (c.command_id !== lastId) continue
      if (!TERMINAL.includes(c.state) || reportedRef.current.has(c.command_id)) continue
      reportedRef.current.add(c.command_id)
      if (c.state === 'Acked') toast.success(`${c.command.toUpperCase()} acknowledged by ${drone.drone_serial_no}`)
      else toast.error(`${c.command.toUpperCase()} ${c.state.toLowerCase()}${c.error_text ? `: ${c.error_text}` : ''}`,
        { duration: 8000 })
    }
  }, [commands, lastId, drone.drone_serial_no])

  const send = async (command: CommandName, params: Record<string, unknown>) => {
    if (!issuedBy) {
      toast.error('Your operator account could not be identified — sign in again before commanding a drone.')
      return
    }
    setSending(command)
    try {
      const { data, error } = await supabase
        .from('drone_commands')
        .insert({
          drone_id: drone.drone_id,
          booking_id: state?.booking_id ?? null,
          command,
          params,
          issued_by: issuedBy,
        })
        .select('command_id')
        .single()
      if (error) throw error
      setLastId(data?.command_id ?? null)
      toast.success(`${command.toUpperCase()} queued — waiting for the drone to acknowledge`)
      refetchCmds()
    } catch (err: unknown) {
      toast.error(`Could not queue ${command.toUpperCase()}: ${supabaseErrorMsg(err, 'write rejected')}`)
    } finally {
      setSending(null)
    }
  }

  const request = (command: CommandName, params: Record<string, unknown>, detail: string) => {
    if (NEEDS_CONFIRM.includes(command)) {
      setConfirm({ command, params, label: command.replace(/_/g, ' ').toUpperCase(), detail })
      return
    }
    void send(command, params)
  }

  const disabled = !linkOk || sending !== null

  const Btn = ({
    cmd, children, params = {}, detail = '', danger = false, title,
  }: {
    cmd: CommandName
    children: React.ReactNode
    params?: Record<string, unknown>
    detail?: string
    danger?: boolean
    title?: string
  }) => (
    <button
      type="button"
      title={title ?? (disabled ? (blockedReason ?? 'Unavailable') : undefined)}
      disabled={disabled}
      onClick={() => request(cmd, params, detail)}
      className={`${danger ? 'btn-danger' : 'btn-secondary'} text-xs py-2 px-3 flex items-center justify-center gap-1.5
                  disabled:opacity-40 disabled:cursor-not-allowed`}>
      {sending === cmd ? <Loader2 size={13} className="animate-spin" /> : children}
    </button>
  )

  const altNum = Math.max(1, Math.min(120, Number(alt) || 10))
  const gotoAltNum = Math.max(1, Math.min(120, Number(gotoAlt) || 30))
  const gotoLatNum = Number(gotoLat)
  const gotoLngNum = Number(gotoLng)
  const gotoValid = Number.isFinite(gotoLatNum) && Number.isFinite(gotoLngNum)
    && Math.abs(gotoLatNum) <= 90 && Math.abs(gotoLngNum) <= 180
    && gotoLat.trim() !== '' && gotoLng.trim() !== ''

  return (
    <div className="space-y-4">
      {blockedReason && (
        <div className="bg-neutral-100 border border-neutral-200 rounded-lg px-3 py-2 text-xs text-neutral-600
                        flex items-start gap-2">
          <WifiOff size={13} className="mt-0.5 flex-shrink-0" />
          <span><strong>Commands disabled.</strong> {blockedReason}</span>
        </div>
      )}

      {/* Flight */}
      <div>
        <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-2">Flight</p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Btn cmd="arm" detail="Motors will spin up.">
            <Power size={13} /> Arm
          </Btn>
          <Btn cmd="disarm">
            <Power size={13} /> Disarm
          </Btn>
          <Btn cmd="land">
            <ArrowDownToLine size={13} /> Land
          </Btn>
          <Btn cmd="rtl">
            <Home size={13} /> RTL
          </Btn>
        </div>
        <div className="flex items-end gap-2 mt-2">
          <div>
            <label className="block text-[10px] uppercase tracking-wide text-neutral-400 font-semibold mb-1">
              Takeoff altitude
            </label>
            <div className="flex items-center gap-1.5">
              <input type="number" min={1} max={120} value={alt}
                onChange={(e) => setAlt(e.target.value)}
                className="input w-20 py-1.5 text-sm text-right" />
              <span className="text-[10px] text-neutral-400">m</span>
            </div>
          </div>
          <Btn cmd="takeoff" params={{ altitude_m: altNum }}
            detail={`It will climb to ${altNum} m above the launch point.`}>
            <ArrowUpFromLine size={13} /> Takeoff
          </Btn>
        </div>
      </div>

      {/* Mode */}
      <div>
        <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-2">Flight mode</p>
        <div className="flex items-end gap-2">
          <select value={mode} onChange={(e) => setMode(e.target.value)}
            className="input w-36 py-1.5 text-sm">
            {['GUIDED', 'AUTO', 'LOITER', 'RTL'].map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          <Btn cmd="set_mode" params={{ mode }}>
            <Radio size={13} /> Set mode
          </Btn>
        </div>
      </div>

      {/* Mission */}
      <div>
        <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-2">Mission</p>
        <div className="grid grid-cols-3 gap-2">
          <Btn cmd="start_mission"><PlayCircle size={13} /> Start</Btn>
          <Btn cmd="pause"><Pause size={13} /> Pause</Btn>
          <Btn cmd="resume"><Play size={13} /> Resume</Btn>
        </div>
        <div className="flex items-end gap-2 mt-2">
          <div>
            <label className="block text-[10px] uppercase tracking-wide text-neutral-400 font-semibold mb-1">
              Jump to waypoint
            </label>
            <input type="number" min={0} value={wpSeq} onChange={(e) => setWpSeq(e.target.value)}
              className="input w-20 py-1.5 text-sm text-right" />
          </div>
          <Btn cmd="set_current_wp" params={{ seq: Math.max(0, Math.floor(Number(wpSeq) || 0)) }}>
            <Crosshair size={13} /> Set current WP
          </Btn>
          {state?.wp_total != null && (
            <span className="text-[10px] text-neutral-400 pb-2.5">of {state.wp_total}</span>
          )}
        </div>
      </div>

      {/* Guided goto */}
      <div>
        <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-2">Go to position</p>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="block text-[10px] uppercase tracking-wide text-neutral-400 font-semibold mb-1">Lat</label>
            <input value={gotoLat} onChange={(e) => setGotoLat(e.target.value)} placeholder="20.592177"
              className="input w-28 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wide text-neutral-400 font-semibold mb-1">Lon</label>
            <input value={gotoLng} onChange={(e) => setGotoLng(e.target.value)} placeholder="78.959644"
              className="input w-28 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-[10px] uppercase tracking-wide text-neutral-400 font-semibold mb-1">Alt m</label>
            <input type="number" min={1} max={120} value={gotoAlt} onChange={(e) => setGotoAlt(e.target.value)}
              className="input w-20 py-1.5 text-sm text-right" />
          </div>
          <button
            type="button"
            disabled={disabled || !gotoValid}
            title={!gotoValid ? 'Enter a valid latitude and longitude' : (disabled ? (blockedReason ?? '') : undefined)}
            onClick={() => request('goto',
              { lat: gotoLatNum, lon: gotoLngNum, alt: gotoAltNum },
              `It will fly to ${gotoLatNum.toFixed(6)}, ${gotoLngNum.toFixed(6)} at ${gotoAltNum} m.`)}
            className="btn-secondary text-xs py-2 px-3 flex items-center gap-1.5 disabled:opacity-40
                       disabled:cursor-not-allowed">
            {sending === 'goto' ? <Loader2 size={13} className="animate-spin" /> : <MapPin size={13} />} Go to
          </button>
        </div>
      </div>

      {/* Sprayer */}
      <div>
        <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-2">Sprayer</p>
        <div className="grid grid-cols-2 gap-2">
          <Btn cmd="sprayer_on" detail="Chemical will start coming out of the nozzles.">
            <SprayCan size={13} /> Sprayer on
          </Btn>
          <Btn cmd="sprayer_off"><SprayCan size={13} /> Sprayer off</Btn>
        </div>
      </div>

      {/* Emergency — deliberately separated from everything routine */}
      <div className="mt-6 pt-4 border-t-2 border-rose-100">
        <p className="text-[10px] font-bold text-rose-500 uppercase tracking-widest mb-2 flex items-center gap-1.5">
          <AlertTriangle size={12} /> Emergency
        </p>
        <p className="text-xs text-neutral-500 mb-2">
          Cuts the motors immediately. The aircraft will fall. Use only when a crash is
          already unavoidable and people or property are at risk.
        </p>
        <button
          type="button"
          disabled={disabled}
          title={disabled ? (blockedReason ?? '') : undefined}
          onClick={() => request('emergency_stop', {},
            'Motors stop at once and the aircraft will fall out of the sky.')}
          className="btn-danger w-full py-2.5 flex items-center justify-center gap-2 disabled:opacity-40
                     disabled:cursor-not-allowed">
          {sending === 'emergency_stop'
            ? <Loader2 size={15} className="animate-spin" />
            : <OctagonX size={15} />} EMERGENCY STOP
        </button>
      </div>

      {/* Command log */}
      <div className="pt-4 border-t border-neutral-100">
        <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-2">
          Recent commands
        </p>
        {cmdErr ? (
          <p className="text-xs text-rose-600 flex items-center gap-1.5">
            <AlertTriangle size={12} /> {supabaseErrorMsg(cmdErrObj, 'Could not read the command log')}
          </p>
        ) : commands.length === 0 ? (
          <p className="text-xs text-neutral-400">No commands sent to this drone yet.</p>
        ) : (
          <div className="space-y-1.5">
            {commands.map((c) => {
              const pending = !TERMINAL.includes(c.state)
              return (
                <div key={c.command_id}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs ${
                    c.command_id === lastId ? 'border-neutral-300 bg-neutral-50' : 'border-neutral-100'
                  }`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-neutral-700 font-mono">
                      {c.command}
                      {c.params && Object.keys(c.params).length > 0 && (
                        <span className="text-neutral-400 font-normal">
                          {' '}{Object.entries(c.params).map(([k, v]) => `${k}=${String(v)}`).join(' ')}
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-1.5 flex-shrink-0">
                      {pending && <Loader2 size={11} className="animate-spin text-neutral-400" />}
                      {commandBadge(c.state)}
                    </span>
                  </div>
                  {c.error_text && (
                    <p className="text-rose-600 mt-1 flex items-start gap-1">
                      <AlertTriangle size={11} className="mt-0.5 flex-shrink-0" /> {c.error_text}
                    </p>
                  )}
                  {!c.error_text && c.result && Object.keys(c.result).length > 0 && (
                    <p className="text-neutral-500 mt-1 font-mono text-[10px] break-all">
                      {JSON.stringify(c.result)}
                    </p>
                  )}
                  <p className="text-[10px] text-neutral-400 mt-0.5">
                    {formatTimeIST(c.issued_at, { seconds: true, suffix: !c.completed_at })}
                    {c.completed_at && ` → ${formatTimeIST(c.completed_at, { seconds: true })}`}
                  </p>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Confirmation */}
      {confirm && (
        <div className="fixed inset-0 z-[2000] bg-neutral-900/50 flex items-center justify-center p-4"
          onClick={() => setConfirm(null)}>
          <div className="bg-white rounded-2xl shadow-xl max-w-sm w-full p-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-3">
              <div className={`p-2 rounded-xl ${confirm.command === 'emergency_stop' ? 'bg-rose-50' : 'bg-amber-50'}`}>
                <AlertTriangle size={18} className={
                  confirm.command === 'emergency_stop' ? 'text-rose-600' : 'text-amber-600'} />
              </div>
              <div className="min-w-0">
                <p className="font-semibold text-neutral-900">
                  {confirm.label} on {drone.drone_serial_no}?
                </p>
                <p className="text-sm text-neutral-600 mt-1">{confirm.detail}</p>
                <p className="text-xs text-neutral-400 mt-2">
                  Drone #{drone.drone_id} · {drone.drone_serial_no}
                  {state?.booking_id ? ` · booking #${state.booking_id}` : ''}
                </p>
              </div>
            </div>
            <div className="flex gap-2 mt-5">
              <button onClick={() => setConfirm(null)} className="btn-secondary flex-1 py-2 text-sm">
                Cancel
              </button>
              <button
                onClick={() => { const c = confirm; setConfirm(null); void send(c.command, c.params) }}
                className={`${confirm.command === 'emergency_stop' ? 'btn-danger' : 'btn-primary'} flex-1 py-2 text-sm`}>
                Yes, {confirm.label}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Cockpit ───────────────────────────────────────────────────────────────────

function DroneCockpit({ drone, issuedBy }: { drone: Drone; issuedBy: string | null }) {
  const [follow, setFollow] = useState(true)
  const [trail, setTrail] = useState<Array<[number, number]>>([])
  const [now, setNow] = useState(() => Date.now())
  const [showRawLog, setShowRawLog] = useState(false)

  // A clock of its own, so the "last heartbeat" age keeps counting between polls
  // and a frozen feed becomes obvious rather than looking like a steady hover.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const {
    data: st, isLoading, isError, error, refetch,
  } = useQuery<DroneState | null>({
    queryKey: ['drone-state', drone.drone_id],
    queryFn: async () => {
      const { data, error: e } = await supabase
        .from('drone_state')
        .select('*')
        .eq('drone_id', drone.drone_id)
        .maybeSingle()
      if (e) throw e
      return (data as DroneState | null) ?? null
    },
    refetchInterval: TELEMETRY_POLL_MS,
  })

  const { data: rules } = useQuery({
    queryKey: ['drone-rules'],
    queryFn: () => rulesApi.get(),
    staleTime: 10 * 60_000,
  })

  const { data: station } = useQuery({
    queryKey: ['station-position', drone.station_id],
    queryFn: async () => {
      const { data, error: e } = await supabase
        .from('base_stations')
        .select('station_id, station_serial_no, last_known_lat, last_known_lng')
        .eq('station_id', drone.station_id!)
        .maybeSingle()
      if (e) throw e
      return data as { station_id: number; station_serial_no: string; last_known_lat: number | null; last_known_lng: number | null } | null
    },
    enabled: drone.station_id != null,
    staleTime: 5 * 60_000,
  })

  // Field boundaries of the booking this drone is flying, if any
  const { data: jobFields = [] } = useQuery({
    queryKey: ['drone-job-fields', st?.booking_id],
    queryFn: async () => {
      const { data, error: e } = await supabase
        .from('booking_fields')
        .select('spray_order, fields(field_id, field_name, area_acres, boundary_coordinates)')
        .eq('booking_id', st!.booking_id!)
        .order('spray_order')
      if (e) throw e
      const rows = (data ?? []) as unknown as Array<{
        spray_order: number
        fields: { field_id: number; field_name: string; area_acres: number; boundary_coordinates: RawCoord[] | null } | null
      }>
      return rows
        .map((r) => r.fields)
        .filter((f): f is NonNullable<typeof f> => !!f && Array.isArray(f.boundary_coordinates) && f.boundary_coordinates.length > 2)
    },
    enabled: st?.booking_id != null,
    staleTime: 60_000,
  })

  const lat = num(st?.gps_lat)
  const lng = num(st?.gps_lng)
  const dronePos: [number, number] | null =
    lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null

  const stationPos: [number, number] | null =
    station?.last_known_lat != null && station?.last_known_lng != null
      ? [Number(station.last_known_lat), Number(station.last_known_lng)]
      : null

  // Breadcrumb trail — reset whenever the operator switches drone
  useEffect(() => { setTrail([]) }, [drone.drone_id])
  useEffect(() => {
    if (!dronePos) return
    setTrail((prev) => {
      const last = prev[prev.length - 1]
      if (last && Math.abs(last[0] - dronePos[0]) < TRAIL_MIN_STEP_DEG
               && Math.abs(last[1] - dronePos[1]) < TRAIL_MIN_STEP_DEG) return prev
      const next = [...prev, dronePos]
      return next.length > TRAIL_MAX_POINTS ? next.slice(next.length - TRAIL_MAX_POINTS) : next
    })
  }, [dronePos?.[0], dronePos?.[1]]) // eslint-disable-line react-hooks/exhaustive-deps

  const heartbeatMs = st?.last_heartbeat ? new Date(st.last_heartbeat).getTime() : null
  const heartbeatAge = heartbeatMs != null ? Math.max(0, now - heartbeatMs) : null
  const stale = heartbeatAge == null || heartbeatAge > STALE_LINK_MS
  const online = st?.online === true
  const linkOk = online && !stale

  const blockedReason =
    !st ? 'No telemetry row exists for this drone yet, so there is nothing listening for commands.'
    : stale ? (heartbeatAge == null ? 'This drone has never sent a heartbeat, so commands are switched off.'
      : `We last heard from this drone ${ageText(heartbeatAge)}, so commands are switched off until it is live again.`)
    : !online ? `${drone.drone_serial_no} is reporting offline. Bring the companion link up before commanding it.`
    : null

  const heading = num(st?.heading_deg) ?? 0
  const icon = useMemo(
    () => droneIcon(heading, st?.spraying === true, stale),
    [heading, st?.spraying, stale],
  )
  const stIcon = useMemo(() => stationIcon(), [])

  const fieldPolys = useMemo(
    () => jobFields.map((f) => ({
      name: f.field_name,
      acres: Number(f.area_acres),
      coords: (f.boundary_coordinates ?? []).map(toLatLng)
        .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b)),
    })).filter((f) => f.coords.length > 2),
    [jobFields],
  )

  const center: [number, number] =
    dronePos ?? fieldPolys[0]?.coords[0] ?? stationPos ?? DEFAULT_CENTER

  // Battery / tank gauges
  const battPct = num(st?.battery_pct)
  const rtlPct = num(rules?.rtl_battery_pct) ?? 25
  const minTakeoffPct = num(rules?.min_battery_pct_takeoff) ?? 60
  const battTone: 'good' | 'warn' | 'bad' | 'unknown' =
    battPct == null ? 'unknown' : battPct <= rtlPct ? 'bad' : battPct < minTakeoffPct ? 'warn' : 'good'

  const tankCap = num(rules?.tank_capacity_l) ?? 30
  const tankL = num(st?.tank_level_l)
  const tankPct = tankL == null || tankCap <= 0 ? 0 : (tankL / tankCap) * 100
  const tankTone: 'good' | 'warn' | 'bad' | 'unknown' =
    tankL == null ? 'unknown' : tankPct <= 5 ? 'bad' : tankPct <= 20 ? 'warn' : 'good'

  if (isLoading) {
    return (
      <div className="card flex items-center justify-center py-12">
        <Loader2 size={22} className="animate-spin text-neutral-400" />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* ── Link status bar ── */}
      <div className="card p-4">
        <div className="flex flex-wrap items-center gap-3 justify-between">
          <div className="flex flex-wrap items-center gap-2.5">
            <Plane size={16} className="text-neutral-500" />
            <span className="font-bold text-neutral-900">{drone.drone_serial_no}</span>
            {statusBadge(drone.status)}
            {!st || heartbeatAge == null
              ? <span className="badge-gray"><WifiOff size={10} className="mr-1" /> Never reported</span>
              : stale
              ? <span className="badge-yellow"><WifiOff size={10} className="mr-1" /> Not live</span>
              : online
              ? <span className="badge-green"><Wifi size={10} className="mr-1" /> Live</span>
              : <span className="badge-red"><WifiOff size={10} className="mr-1" /> Offline</span>}
            {st && (
              <span className={cn('flex flex-wrap items-center gap-2.5', !linkOk && 'grayscale opacity-80')}>
                {!linkOk && <span className="text-xs text-neutral-600">Last known:</span>}
                {st.armed
                  ? <span className="badge-red">ARMED</span>
                  : <span className="badge-gray">Disarmed</span>}
                {st.flight_mode && <span className="badge-gray">{st.flight_mode}</span>}
                {st.phase && <span className="badge-blue">{st.phase.replace(/_/g, ' ')}</span>}
                {st.spraying && !/spray/i.test(st.phase ?? '') && <span className="badge-blue">Spraying</span>}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-neutral-500 cursor-pointer select-none">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)}
                className="accent-neutral-900 w-3.5 h-3.5" />
              Follow
            </label>
            <button onClick={() => window.open(buildGcsUrl(drone), '_blank')}
              className="btn-secondary text-xs py-1.5 px-3 flex items-center gap-1.5">
              <Monitor size={13} /> GCS
            </button>
          </div>
        </div>

        {isError && (
          <div className="mt-3 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2 text-xs text-rose-700
                          flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5">
              <AlertTriangle size={13} /> Telemetry read failed: {supabaseErrorMsg(error, 'unknown error')}
            </span>
            <button onClick={() => refetch()} className="underline font-medium">Retry</button>
          </div>
        )}

        {!isError && !st && (
          <div className="mt-3 bg-neutral-100 border border-neutral-200 rounded-lg px-3 py-2 text-xs text-neutral-600
                          flex items-center gap-1.5">
            <WifiOff size={13} /> No telemetry has ever been reported for this drone.
          </div>
        )}

        {st && stale && (
          <div className="mt-3 bg-rose-50 border border-rose-300 rounded-lg px-3 py-2.5 text-sm text-rose-800
                          flex items-start gap-2">
            <AlertTriangle size={16} className="mt-0.5 flex-shrink-0" />
            <span>
              <strong>
                {heartbeatAge == null ? 'Not live. This drone has never sent a heartbeat.'
                  : `Not live. We last heard from this drone ${ageText(heartbeatAge)}.`}
              </strong>{' '}
              The greyed readings below are the last ones it sent, not what the aircraft is doing now.
            </span>
          </div>
        )}

        {st && !stale && (
          <p className="mt-2 text-[11px] text-neutral-400 flex items-center gap-1.5">
            <Clock size={11} /> Heartbeat {heartbeatAge != null ? ageText(heartbeatAge) : '—'} ·
            telemetry polled every {TELEMETRY_POLL_MS / 1000}s · row updated{' '}
            {formatTimeIST(st.updated_at, { seconds: true })}
          </p>
        )}
      </div>

      {/* ── Map + video ── */}
      <div className="grid lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 card p-0 overflow-hidden">
          <div className="h-[380px] relative">
            <MapContainer center={center} zoom={16} style={{ height: '100%', width: '100%' }} zoomControl={false}>
              <SatelliteTiles />

              {fieldPolys.map((f, i) => (
                <Polygon key={i} positions={f.coords} color="#22c55e" weight={2} fillOpacity={0.12}>
                  <Popup>{f.name} · {f.acres.toFixed(2)} acres</Popup>
                </Polygon>
              ))}

              {trail.length > 1 && (
                <Polyline positions={trail} color="#0284c7" weight={2.5} opacity={0.85} dashArray="5 5" />
              )}

              {stationPos && (
                <Marker position={stationPos} icon={stIcon}>
                  <Popup>Base station {station?.station_serial_no ?? ''}</Popup>
                </Marker>
              )}

              {dronePos && (
                <Marker position={dronePos} icon={icon}>
                  <Popup>
                    {drone.drone_serial_no}<br />
                    {dronePos[0].toFixed(6)}, {dronePos[1].toFixed(6)}<br />
                    {fmt(st?.altitude_m, 1, ' m')} · {fmt(st?.groundspeed_mps, 1, ' m/s')} ·{' '}
                    {Math.round(heading)}°
                  </Popup>
                </Marker>
              )}

              <FollowDrone position={dronePos} follow={follow} />
            </MapContainer>

            {!dronePos && (
              <div className="absolute inset-0 bg-white/70 flex items-center justify-center pointer-events-none">
                <p className="text-sm text-neutral-500 bg-white px-3 py-1.5 rounded-lg border border-neutral-200">
                  No GPS position reported
                </p>
              </div>
            )}

            <div className="absolute bottom-2 left-2 z-[500] flex flex-wrap gap-1.5 text-[10px]">
              <span className="bg-white/90 border border-neutral-200 rounded px-1.5 py-0.5 text-neutral-600">
                ▲ drone
              </span>
              <span className="bg-white/90 border border-neutral-200 rounded px-1.5 py-0.5 text-neutral-600">
                ■ base station
              </span>
              <span className="bg-white/90 border border-neutral-200 rounded px-1.5 py-0.5 text-sky-700">
                ·· trail ({trail.length})
              </span>
              {fieldPolys.length > 0 && (
                <span className="bg-white/90 border border-neutral-200 rounded px-1.5 py-0.5 text-emerald-700">
                  ▭ field
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="card p-3 flex flex-col gap-3">
          <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest">Live camera</p>
          <div className="flex-1">
            <LiveVideo url={drone.drone_live_video_url} serial={drone.drone_serial_no} />
          </div>
          <div className={cn('space-y-2.5 pt-1', !linkOk && 'grayscale opacity-80')}>
            <Meter
              label="Battery"
              pct={battPct ?? 0}
              text={battPct == null ? '—' : `${battPct}%${st?.battery_v != null ? ` · ${fmt(st.battery_v, 1)}V` : ''}`}
              tone={battTone} />
            <Meter
              label={`Spray tank (${tankCap.toFixed(0)} L)`}
              pct={tankPct}
              text={tankL == null ? '—' : `${tankL.toFixed(1)} L`}
              tone={tankTone} />
            {battPct != null && battPct <= rtlPct && (
              <p className="text-[11px] text-rose-600 flex items-start gap-1">
                <AlertTriangle size={11} className="mt-0.5 flex-shrink-0" />
                At or below the {rtlPct}% return-to-launch threshold.
              </p>
            )}
            {tankL != null && tankPct <= 5 && (
              <p className="text-[11px] text-amber-600 flex items-start gap-1">
                <Droplets size={11} className="mt-0.5 flex-shrink-0" />
                Tank effectively empty — a refill trip is due.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* ── Telemetry + commands ── */}
      <div className="grid lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 card">
          <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-3">
            {!linkOk && st ? 'Last known readings' : 'Telemetry'}
          </p>
          <div className={cn('grid grid-cols-2 sm:grid-cols-4 gap-2', !linkOk && 'grayscale opacity-80')}>
            <Tile label="Mode" value={st?.flight_mode ?? '—'} icon={<Radio size={10} />} />
            <Tile label="Phase" value={st?.phase ?? '—'} />
            <Tile label="Armed" value={st?.armed ? 'ARMED' : st ? 'Disarmed' : '—'}
              tone={st?.armed ? 'bad' : 'normal'} />
            <Tile label="Sprayer" value={st?.spraying ? 'ON' : st ? 'Off' : '—'}
              tone={st?.spraying ? 'good' : 'normal'} icon={<SprayCan size={10} />} />

            <Tile label="Latitude" value={lat != null ? lat.toFixed(6) : '—'} />
            <Tile label="Longitude" value={lng != null ? lng.toFixed(6) : '—'} />
            <Tile label="Altitude" value={fmt(st?.altitude_m, 1)} sub="m rel." icon={<Navigation size={10} />} />
            <Tile label="Heading" value={st?.heading_deg != null ? `${Math.round(heading)}°` : '—'} />

            <Tile label="Groundspeed" value={fmt(st?.groundspeed_mps, 1)} sub="m/s" icon={<Gauge size={10} />} />
            <Tile label="GPS sats" value={st?.gps_sats != null ? String(st.gps_sats) : '—'}
              sub={gpsFixLabel(num(st?.gps_fix_type))} icon={<Satellite size={10} />}
              tone={st?.gps_sats != null && st.gps_sats < 6 ? 'warn' : 'normal'} />
            <Tile label="Battery" value={battPct != null ? `${battPct}%` : '—'} sub={fmt(st?.battery_v, 1, ' V')}
              icon={<Battery size={10} />}
              tone={battTone === 'unknown' ? 'normal' : battTone} />
            <Tile label="Tank" value={tankL != null ? `${tankL.toFixed(1)} L` : '—'}
              sub={`of ${tankCap.toFixed(0)} L`} icon={<Droplets size={10} />}
              tone={tankTone === 'unknown' ? 'normal' : tankTone} />

            <Tile label="Waypoint"
              value={st?.wp_seq != null ? `${st.wp_seq}${st.wp_total != null ? ` / ${st.wp_total}` : ''}` : '—'}
              icon={<Crosshair size={10} />} />
            <Tile label="Booking" value={st?.booking_id != null ? `#${st.booking_id}` : '—'} />
            <Tile label="Operation" value={st?.operation_id != null ? `#${st.operation_id}` : '—'} />
            <Tile label="Heartbeat" value={heartbeatAge != null ? ageText(heartbeatAge) : '—'}
              tone={stale ? 'bad' : 'good'}
              sub={st?.last_heartbeat ? formatTimeIST(st.last_heartbeat, { seconds: true }) : 'never'} />
          </div>

          <button onClick={() => setShowRawLog((v) => !v)}
            className="mt-4 text-xs text-neutral-500 hover:text-neutral-800 flex items-center gap-1.5">
            {showRawLog ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            {showRawLog ? 'Hide' : 'Show'} raw flight-log telemetry
          </button>
        </div>

        <div className="card">
          <p className="text-[10px] font-bold text-neutral-400 uppercase tracking-widest mb-3 flex items-center gap-1.5">
            <Radio size={12} /> Remote control
            {linkOk && <span className="badge-green ml-auto"><CheckCircle2 size={10} className="mr-1" /> Link live</span>}
          </p>
          <CommandConsole
            drone={drone}
            state={st ?? null}
            linkOk={linkOk}
            blockedReason={blockedReason}
            issuedBy={issuedBy} />
        </div>
      </div>

      {showRawLog && (
        <DroneDetailPanel
          drone={drone}
          onClose={() => setShowRawLog(false)}
          onOpenGCS={() => window.open(buildGcsUrl(drone), '_blank')} />
      )}
    </div>
  )
}

// ── Main Page ─────────────────────────────────────────────────────────────────

export default function OperatorDronePage() {
  const { user } = useAuth()
  const stationId = user?.assigned_base_station_id ?? null

  const { data: allDrones = [], isLoading, isError, error, refetch } = useQuery<Drone[]>({
    queryKey: ['operator-drones'],
    queryFn: operatorApi.getDrones,
    refetchInterval: 30_000,
  })

  // Show only drones assigned to this operator's station
  const drones = stationId
    ? allDrones.filter((d) => d.station_id === stationId)
    : allDrones

  const [selectedId, setSelectedId] = useState<number | null>(null)
  const selectedDrone = drones.find((d) => d.drone_id === selectedId) ?? null

  // Open the first drone automatically — an operator's cockpit should not need a click.
  useEffect(() => {
    if (selectedId == null && drones.length > 0) setSelectedId(drones[0].drone_id)
  }, [drones, selectedId])

  if (isLoading) {
    return (
      <CardListSkeleton />
    )
  }

  if (isError) {
    return (
      <div className="card">
        <ErrorState title="We could not load your drones" error={error} onRetry={() => refetch()} />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">
          {stationId ? 'My Drones' : 'Drones'} ({drones.length})
        </h1>
        {stationId && (
          <span className="text-sm text-gray-400">Station #{stationId}</span>
        )}
      </div>

      {drones.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-100 p-12 text-center text-gray-400">
          <p className="font-medium">{stationId ? 'No drones assigned to your station' : 'No drones yet'}</p>
          <p className="text-sm mt-1">An admin can add one under Admin, Drones.</p>
        </div>
      ) : (
        <>
          {/* Three short columns: they fit a phone, so there is no separate card view. */}
          <Table>
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell>Serial No</Table.HeaderCell>
                  <Table.HeaderCell className="hidden sm:table-cell">Type</Table.HeaderCell>
                  <Table.HeaderCell>Status</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {drones.map((d) => (
                  <Table.Row
                    key={d.drone_id}
                    className={cn('cursor-pointer', selectedId === d.drone_id && 'bg-blue-50 hover:bg-blue-50')}
                    onClick={() => setSelectedId((prev) => (prev === d.drone_id ? null : d.drone_id))}
                  >
                    <Table.Cell>
                      <button className="font-medium" aria-expanded={selectedId === d.drone_id}>{d.drone_serial_no}</button>
                    </Table.Cell>
                    <Table.Cell className="hidden sm:table-cell text-neutral-600">{d.operation_type}</Table.Cell>
                    <Table.Cell>{statusBadge(d.status)}</Table.Cell>
                    <Table.Cell className="text-right">
                      <IconButton icon={Monitor} label={`Open the control station for ${d.drone_serial_no}`}
                        onClick={(e: React.MouseEvent) => { e.stopPropagation(); window.open(buildGcsUrl(d), '_blank') }} />
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Table>

          {selectedDrone ? (
            <DroneCockpit
              key={selectedDrone.drone_id}
              drone={selectedDrone}
              issuedBy={user?.account_id ?? null} />
          ) : (
            <div className="card text-center py-10 text-neutral-400 text-sm">
              <Plane size={20} className="mx-auto text-neutral-300" />
              <p className="mt-2">Select a drone above to open its cockpit.</p>
            </div>
          )}
        </>
      )}
    </div>
  )
}
