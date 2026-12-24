/**
 * Live telemetry for the admin base-station console.
 *
 * Everything here is read-only and comes straight from Supabase: RLS already
 * grants SELECT on station_state, drone_state, operations, dispense_logs and
 * station_tanks to staff, and all of those tables are in the Realtime
 * publication (station_state / drone_state / operations carry REPLICA IDENTITY
 * FULL, so an UPDATE payload arrives complete).
 *
 * The console does ONE fetch per table to seed state, then lives on Realtime.
 * No polling loop — a poll that outruns the station's own heartbeat only makes
 * stale numbers look fresh.
 */
import { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from './supabase'
import type { StationTank, DispenseLog } from './chemicals'

/* --------------------------------------------------------------- types */

export interface StationState {
  station_id: number
  operation_id: number | null
  booking_id: number | null
  online: boolean
  phase: string | null
  water_level_l: number | null
  /** Live cartridge volumes straight off the station's own sensors, keyed
   *  however the firmware writes them ("c3_ml", "cartridge_3", "3", …). */
  tank_levels: Record<string, unknown> | null
  /** Which pumps are energised right now. Firmware has shipped this as both an
   *  array of names and an object of booleans, so both are accepted. */
  pumps_active: unknown
  roof_open: boolean
  /** Null until the station has reported its flip covers. */
  cover_position: 'open' | 'closed' | 'opening' | 'closing' | 'fault' | null
  /** Why the covers are where they are, in the station's own words. */
  cover_note: string | null
  drone_docked: boolean
  /** The landing-pad charger relay (station/pad_charger.py). */
  pad_charging?: boolean
  pad_charge_note?: string | null
  charger_status: unknown
  last_error: string | null
  last_heartbeat: string | null
  /** The station's own GPS (station/gps.py): the latest fix it sees. */
  gps_lat?: number | null
  gps_lng?: number | null
  gps_sats?: number | null
  gps_hdop?: number | null
  gps_fix_at?: string | null
  updated_at: string
}

export interface DroneStateRow {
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

export type OperationStatus =
  | 'Pending' | 'Queued' | 'In_Progress' | 'Paused_Refill' | 'Completed' | 'Failed'
export type MissionPhase =
  | 'Idle' | 'Base_To_Field' | 'Spraying' | 'Field_To_Base' | 'Refilling' | 'Complete'

export interface OperationLive {
  operation_id: number
  booking_id: number
  field_id: number
  drone_id: number | null
  station_id: number | null
  status: OperationStatus
  current_phase: MissionPhase
  spray_order: number
  spray_progress_percent: number
  refill_cycle: number
  sprayed_acres: number
  remaining_acres: number
  tank_level_l: number
  sorties_flown: number
  resume_waypoint_index: number
  total_waypoints: number
  load_seq: number
  returned_seq: number
  load_area_acres: number
  /* handshake flags — the heart of the station/drone protocol */
  station_ready: boolean
  station_ready_at: string | null
  drone_requests_refill: boolean
  drone_docked: boolean
  cleaning_water_ready: boolean
  cleaning_complete: boolean
  station_phase: string | null
  station_fault: string | null
  drone_fault: string | null
  abort_reason: string | null
  mix_summary: unknown
  started_at: string | null
  completed_at: string | null
  updated_at: string
  fields?: { field_name: string; area_acres: number; boundary_coordinates: unknown } | null
}

export interface FlightPoint {
  flight_log_id: number
  drone_id: number
  timestamp: string
  gps_lat: number | null
  gps_lng: number | null
  altitude_meters: number | null
  speed_mps: number | null
}

export interface StationSummary {
  station_id: number
  station_serial_no: string
  status: string
  last_known_lat: number | null
  last_known_lng: number | null
  station_live_video_url: string | null
  /** The station's own bulk water reservoir, in litres. NOT the drone's 30 L
   *  spray tank — that one lives in drone_rules.tank_capacity_l. */
  water_capacity_l: number | null
  /** IST "HH:MM" at which the flip covers open every day. */
  cover_open_time: string
  pad_auto_charge?: boolean
}

/** Pin the type argument: supabase-js types `.single()` as a union, so a bare
 *  unwrap() on it will not narrow. */
function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw res.error
  if (res.data === null || res.data === undefined) {
    throw new Error('We could not find that record. It may have been removed.')
  }
  return res.data
}

/* ------------------------------------------------------- normalisers */

/** Station firmware has written `pumps_active` as an array of names and as an
 *  object of booleans at different times. Return the active names either way. */
export function activePumps(raw: unknown): string[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean)
  if (typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, v]) => v === true || v === 1 || v === 'on' || v === 'On')
      .map(([k]) => k)
  }
  if (typeof raw === 'string') return raw.split(',').map((s) => s.trim()).filter(Boolean)
  return []
}

/** Pull a 1-based cartridge number out of a pump name like "cartridge_3",
 *  "c3", "pump3" or "tank_3". Returns null for the water/main pumps. */
export function pumpCartridgeIndex(name: string): number | null {
  const n = name.toLowerCase()
  if (/water|main|flush|clean/.test(n)) return null
  const m = n.match(/(\d+)/)
  return m ? Number(m[1]) : null
}

export interface ChargerSlot {
  slot: number
  status: string
  drone_id?: number | null
  battery_serial?: string | null
  voltage?: number | null
  charge_pct?: number | null
}

/** charger_status arrives as an array of slot objects or as a map keyed
 *  "slot_1". Flatten both into one ordered list. */
export function chargerSlots(raw: unknown): ChargerSlot[] {
  if (!raw) return []
  const rows: ChargerSlot[] = []
  const take = (slot: number, v: unknown) => {
    if (v == null) return
    if (typeof v === 'string') { rows.push({ slot, status: v }); return }
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>
      rows.push({
        slot: Number(o.slot ?? slot),
        status: String(o.status ?? (o.occupied ? 'Occupied' : 'Empty')),
        drone_id: o.drone_id == null ? null : Number(o.drone_id),
        battery_serial: o.battery_serial == null ? null : String(o.battery_serial),
        voltage: o.voltage == null ? null : Number(o.voltage),
        charge_pct: o.charge_pct == null ? null : Number(o.charge_pct),
      })
    }
  }
  if (Array.isArray(raw)) raw.forEach((v, i) => take(i + 1, v))
  else Object.entries(raw as Record<string, unknown>).forEach(([k, v]) => {
    const m = k.match(/(\d+)/)
    take(m ? Number(m[1]) : rows.length + 1, v)
  })
  return rows.sort((a, b) => a.slot - b.slot)
}

/** Live sensor volume for cartridge `index`, if the station reported one. */
export function liveTankMl(tankLevels: Record<string, unknown> | null, index: number): number | null {
  if (!tankLevels) return null
  for (const [k, v] of Object.entries(tankLevels)) {
    const m = k.match(/(\d+)/)
    if (!m || Number(m[1]) !== index) continue
    const x = Number(v)
    if (Number.isFinite(x)) return x
  }
  return null
}

/** Turn `station_state.phase` into the sentence an admin actually wants:
 *  "Filling water 18.4 / 30.0 L", "Dosing cartridge 3 — Imidacloprid 17.8% SL". */
export function stationPhaseLabel(
  state: StationState | null,
  tanks: StationTank[],
  waterCapacityL?: number | null,
): { title: string; detail: string | null } {
  if (!state) return { title: 'Nothing reported yet', detail: null }
  const raw = (state.phase ?? '').trim()
  const key = raw.toLowerCase().replace(/[\s-]+/g, '_')
  const pumps = activePumps(state.pumps_active)
  const cartridgeNo = pumps.map(pumpCartridgeIndex).find((n): n is number => n != null) ?? null
  const cartridge = cartridgeNo == null ? null : tanks.find((t) => t.tank_index === cartridgeNo) ?? null
  const chem = cartridge?.chemicals?.chemical_name ?? null
  const water = state.water_level_l == null ? null : Number(state.water_level_l)
  const waterText = water == null
    ? null
    : waterCapacityL
      ? `${water.toFixed(1)} / ${Number(waterCapacityL).toFixed(1)} L`
      : `${water.toFixed(1)} L`

  const pretty = raw
    ? raw.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
    : 'Unknown'

  if (/water/.test(key) && /(fill|load|intake|inlet)/.test(key)) {
    return { title: `Filling water${waterText ? ` ${waterText}` : ''}`, detail: 'Spray tank water inlet open.' }
  }
  if (/^(dosing|dose|metering|chemical)/.test(key) || (/dosing/.test(key))) {
    return {
      title: cartridgeNo
        ? `Dosing cartridge ${cartridgeNo}${chem ? ` — ${chem}` : ''}`
        : 'Dosing chemicals',
      detail: cartridge
        ? `Peristaltic pump ${cartridgeNo} running at ${Number(cartridge.pump_max_ml_per_min).toFixed(0)} mL/min max.`
        : 'No cartridge pump reported as active.',
    }
  }
  if (/(wait|idle_waiting|await)/.test(key) && /drone/.test(key)) {
    return { title: 'Waiting for drone', detail: state.drone_docked ? 'Drone is on the pad.' : 'Pad is empty.' }
  }
  if (/clean|flush|rinse/.test(key)) {
    return { title: 'Cleaning', detail: 'Flushing the spray tank and cartridge lines with clean water.' }
  }
  if (/mix/.test(key)) return { title: 'Mixing', detail: 'Agitating the spray tank.' }
  if (/charg/.test(key)) return { title: 'Charging battery', detail: null }
  if (/roof|door|open|clos/.test(key)) return { title: pretty, detail: state.roof_open ? 'Roof open.' : 'Roof closed.' }
  if (/error|fault|fail/.test(key)) return { title: 'Fault', detail: state.last_error ?? pretty }
  if (/idle|ready|standby/.test(key)) {
    return { title: 'Idle', detail: `Nothing running${waterText ? ` · water ${waterText}` : ''}.` }
  }
  return { title: pretty, detail: pumps.length ? `Pumps running: ${pumps.join(', ')}` : null }
}

/* ------------------------------------------------------------ fetches */

export const telemetryApi = {
  listStations: async (): Promise<StationSummary[]> =>
    unwrap<StationSummary[]>(await supabase.from('base_stations')
      .select('station_id, station_serial_no, status, last_known_lat, last_known_lng, station_live_video_url, water_capacity_l, cover_open_time, pad_auto_charge')
      .order('station_id')) ?? [],

  getStation: async (stationId: number): Promise<StationSummary> =>
    unwrap<StationSummary>(await supabase.from('base_stations')
      .select('station_id, station_serial_no, status, last_known_lat, last_known_lng, station_live_video_url, water_capacity_l, cover_open_time, pad_auto_charge')
      .eq('station_id', stationId).single()),

  /** One row per station, or null when the station has never checked in. */
  getStationState: async (stationId: number): Promise<StationState | null> => {
    const rows = unwrap<StationState[]>(await supabase.from('station_state')
      .select('*').eq('station_id', stationId).limit(1))
    return rows?.[0] ?? null
  },

  listStationStates: async (): Promise<StationState[]> =>
    unwrap<StationState[]>(await supabase.from('station_state').select('*').order('station_id')) ?? [],

  listDroneStates: async (): Promise<DroneStateRow[]> =>
    unwrap<DroneStateRow[]>(await supabase.from('drone_state').select('*').order('drone_id')) ?? [],

  getDroneState: async (droneId: number): Promise<DroneStateRow | null> => {
    const rows = unwrap<DroneStateRow[]>(await supabase.from('drone_state')
      .select('*').eq('drone_id', droneId).limit(1))
    return rows?.[0] ?? null
  },

  listStationTanks: async (stationId: number): Promise<StationTank[]> =>
    unwrap<StationTank[]>(await supabase.from('station_tanks')
      .select('*, chemicals(chemical_name, density_kg_per_l, is_pumpable)')
      .eq('station_id', stationId).order('tank_index')) ?? [],

  /** The job this station is working on now; falls back to the most recently
   *  touched job so the panel is not blank between sorties. */
  getLiveOperation: async (stationId: number): Promise<OperationLive | null> => {
    const sel = '*, fields(field_name, area_acres, boundary_coordinates)'
    const active = unwrap<OperationLive[]>(await supabase.from('operations').select(sel)
      .eq('station_id', stationId)
      .in('status', ['In_Progress', 'Paused_Refill', 'Queued', 'Pending'])
      .order('updated_at', { ascending: false }).limit(1))
    if (active?.length) return active[0]
    const last = unwrap<OperationLive[]>(await supabase.from('operations').select(sel)
      .eq('station_id', stationId).order('updated_at', { ascending: false }).limit(1))
    return last?.[0] ?? null
  },

  getOperation: async (operationId: number): Promise<OperationLive | null> => {
    const rows = unwrap<OperationLive[]>(await supabase.from('operations')
      .select('*, fields(field_name, area_acres, boundary_coordinates)')
      .eq('operation_id', operationId).limit(1))
    return rows?.[0] ?? null
  },

  listDispenses: async (stationId: number, limit = 40): Promise<DispenseLog[]> =>
    unwrap<DispenseLog[]>(await supabase.from('dispense_logs')
      .select('*, chemicals(chemical_name), station_tanks(tank_index)')
      .eq('station_id', stationId)
      .order('started_at', { ascending: false }).limit(limit)) ?? [],

  listFlightTrail: async (droneId: number, limit = 300): Promise<FlightPoint[]> => {
    const rows = unwrap<FlightPoint[]>(await supabase.from('drone_flight_logs')
      .select('flight_log_id, drone_id, timestamp, gps_lat, gps_lng, altitude_meters, speed_mps')
      .eq('drone_id', droneId)
      .order('flight_log_id', { ascending: false }).limit(limit)) ?? []
    return rows.slice().reverse()   // oldest → newest, so Polyline draws forwards
  },

  listDronesForStation: async (stationId: number) =>
    unwrap<Array<{ drone_id: number; drone_serial_no: string; status: string; drone_live_video_url: string | null }>>(
      await supabase.from('drones')
        .select('drone_id, drone_serial_no, status, drone_live_video_url')
        .eq('station_id', stationId).order('drone_id')) ?? [],
}

/* ---------------------------------------------------------- realtime */

type Cleanup = () => void

function channel(name: string, build: (c: RealtimeChannel) => RealtimeChannel): Cleanup {
  const c = build(supabase.channel(name)).subscribe()
  return () => { supabase.removeChannel(c) }
}

export function subscribeStationState(stationId: number, onRow: (r: StationState) => void): Cleanup {
  return channel(`station-state-${stationId}`, (c) => c.on('postgres_changes',
    { event: '*', schema: 'public', table: 'station_state', filter: `station_id=eq.${stationId}` },
    (p) => { if (p.new && Object.keys(p.new).length) onRow(p.new as StationState) }))
}

export function subscribeDroneState(droneId: number, onRow: (r: DroneStateRow) => void): Cleanup {
  return channel(`drone-state-${droneId}`, (c) => c.on('postgres_changes',
    { event: '*', schema: 'public', table: 'drone_state', filter: `drone_id=eq.${droneId}` },
    (p) => { if (p.new && Object.keys(p.new).length) onRow(p.new as DroneStateRow) }))
}

export function subscribeStationOperations(stationId: number, onRow: (r: OperationLive) => void): Cleanup {
  return channel(`station-ops-${stationId}`, (c) => c.on('postgres_changes',
    { event: '*', schema: 'public', table: 'operations', filter: `station_id=eq.${stationId}` },
    (p) => { if (p.new && Object.keys(p.new).length) onRow(p.new as OperationLive) }))
}

export function subscribeStationTanks(stationId: number, onRow: (r: StationTank) => void): Cleanup {
  return channel(`station-tanks-${stationId}`, (c) => c.on('postgres_changes',
    { event: '*', schema: 'public', table: 'station_tanks', filter: `station_id=eq.${stationId}` },
    (p) => { if (p.new && Object.keys(p.new).length) onRow(p.new as StationTank) }))
}

export function subscribeDispenseLogs(stationId: number, onRow: (r: DispenseLog) => void): Cleanup {
  return channel(`dispense-${stationId}`, (c) => c.on('postgres_changes',
    { event: 'INSERT', schema: 'public', table: 'dispense_logs', filter: `station_id=eq.${stationId}` },
    (p) => onRow(p.new as DispenseLog)))
}

export function subscribeFlightLogs(droneId: number, onRow: (r: FlightPoint) => void): Cleanup {
  return channel(`flight-${droneId}`, (c) => c.on('postgres_changes',
    { event: 'INSERT', schema: 'public', table: 'drone_flight_logs', filter: `drone_id=eq.${droneId}` },
    (p) => onRow(p.new as FlightPoint)))
}

/* ------------------------------------------------------------ shared */

/** A heartbeat older than this means the screen is frozen, not the station
 *  sitting still. Matches the operator drone page's threshold intent. */
export const STALE_HEARTBEAT_MS = 15_000

export function ageMs(ts: string | null | undefined, now = Date.now()): number | null {
  if (!ts) return null
  const t = Date.parse(ts.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts}Z`)
  return Number.isFinite(t) ? Math.max(0, now - t) : null
}

export function ageText(ms: number | null): string {
  if (ms == null) return 'never'
  if (ms < 1000) return 'just now'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${m % 60}m ago`
  return `${Math.floor(h / 24)}d ago`
}
