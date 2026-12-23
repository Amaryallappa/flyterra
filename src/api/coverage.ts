/**
 * Base-station coverage: which station (if any) serves a point on the map.
 *
 * A station serves a disc around itself. The radius comes from how much land
 * the station is configured to work — `service_capacity_acres`, default 400 —
 * turned into a circle of the same area (400 acres -> 717.8 m radius, 1.44 km
 * across), then capped at `drone_rules.max_distance_from_base_m` so we never
 * promise a flight the drone cannot make. An admin can override the radius
 * outright with `base_stations.coverage_radius_m`.
 *
 * A field is assigned by a BEFORE INSERT trigger on `fields`, not by this
 * module: the client only *previews* the answer while the farmer draws, so the
 * preview and the stored assignment can never drift apart. Uncovered fields are
 * still saved (`coverage_status = 'Outside_Coverage'`, `station_id` null) and
 * every active Admin gets a `kind = 'Coverage_Request'` notification.
 *
 * Reads go straight to Supabase — `find_station_for_point` is SECURITY DEFINER
 * and granted to `authenticated`, and both views are `security_invoker` so RLS
 * still applies. Writes go through the `coverage-admin` Netlify function, which
 * runs with the service key and checks the caller is an Admin itself.
 */
import { supabase } from './supabase'

/* ------------------------------------------------------------------ types */

/** Why a point is not served. `outside_radius` is the ordinary case — we simply
 *  do not have a station near enough yet. */
export type CoverageReason =
  | 'outside_radius'
  | 'station_at_capacity'
  | 'station_closed_to_new_fields'
  | 'no_active_station'
  | 'no_location'

/** The point falls inside an Active station's disc and that station still has
 *  spare capacity for the acreage asked about. */
export interface CoverageCovered {
  covered: true
  station_id: number
  station_serial_no: string
  /** Metres from the point to the station. */
  distance_m: number
  radius_m: number
  diameter_m: number
  capacity_acres: number
  assigned_acres: number
  remaining_acres: number
}

/** Nobody serves the point. Everything but `reason` is absent when there is no
 *  Active station at all, or no location to test. */
export interface CoverageUncovered {
  covered: false
  reason: CoverageReason
  nearest_station_id?: number
  station_serial_no?: string
  distance_m?: number
  radius_m?: number
  diameter_m?: number
  /** How far outside the nearest station's disc the point sits, in km. */
  km_outside?: number
  capacity_acres?: number
  assigned_acres?: number
  remaining_acres?: number
}

export type CoverageCheck = CoverageCovered | CoverageUncovered

/** `fields.coverage_status`. `Pending` means the boundary had no usable
 *  centroid, so nothing could be decided. */
export type FieldCoverageStatus = 'Pending' | 'Covered' | 'Outside_Coverage'

/** One row of `v_station_coverage` — a station with its disc and how full it is. */
export interface StationCoverage {
  station_id: number
  station_serial_no: string
  status: string
  last_known_lat: number | null
  last_known_lng: number | null
  service_capacity_acres: number
  accepts_new_fields: boolean
  radius_m: number | null
  diameter_m: number | null
  assigned_acres: number
  remaining_acres: number
  field_count: number
  active_drones: number
}

/** One row of `v_coverage_requests` — a field we had to turn away, and the
 *  farmer to call back when a station reaches them. */
export interface CoverageRequest {
  field_id: number
  field_name: string
  crop_type: string | null
  area_acres: number
  created_at: string
  farmer_id: string
  farmer_name: string | null
  mobile_number: string | null
  nearest_station_id: number | null
  nearest_station_serial: string | null
  distance_to_station_m: number | null
  distance_km: number | null
  centroid: { lat: number; lng: number } | null
}

export interface SetCapacityResult {
  station_id: number
  service_capacity_acres: number
  coverage_radius_m: number | null
  accepts_new_fields: boolean
  /** Radius now in force, override included. */
  radius_m: number
  diameter_m: number
  assigned_acres: number
  remaining_acres: number
  /** Fields that were `Outside_Coverage` and the new radius now reaches. */
  picked_up_fields: Array<{ field_id: number; field_name: string; area_acres: number; farmer_id: string }>
  picked_up_count: number
  farmers_notified: number
}

export interface ReassignResult {
  field_id: number
  coverage_status: FieldCoverageStatus
  station_id: number | null
  nearest_station_id: number | null
  distance_to_station_m: number | null
  /** Set when the field was assigned by re-running the automatic rule. */
  coverage?: CoverageCheck
  /** True when an admin pinned the field to a station by hand. */
  manual: boolean
}

/* -------------------------------------------------------------- internals */

/** Throw on a Supabase error, and on a null payload where a row was expected.
 *  Taking `data: T | null` (rather than widening T) keeps T inferring as the row
 *  type itself — see the same helper in `chemicals.ts`. Always pin the type
 *  argument at the call site: `.single()` is typed as a union and a bare
 *  `unwrap(res)` will not compile. */
function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw res.error
  if (res.data === null || res.data === undefined) {
    throw new Error('We could not find that record. It may have been removed.')
  }
  return res.data
}

async function postAdmin<T>(action: string, payload: Record<string, unknown>): Promise<T> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('Not authenticated')

  const res = await fetch('/api/coverage-admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ action, ...payload }),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.detail || json.error || `coverage-admin ${action} failed`)
  return json as T
}

/* -------------------------------------------------------------------- api */

/**
 * Ask which station would serve a point, without writing anything.
 *
 * `acres` is the size of the field being drawn: a station that is near enough
 * but has no room left for that much land comes back `covered: false` with
 * `reason: 'station_at_capacity'`, which is a different message to the farmer
 * than "we don't serve your area".
 */
export async function checkPoint(lat: number, lng: number, acres = 0): Promise<CoverageCheck> {
  const { data, error } = await supabase.rpc('find_station_for_point', {
    p_lat: lat,
    p_lng: lng,
    p_acres: acres,
    p_exclude_field: null,
  })
  if (error) throw error
  return data as CoverageCheck
}

/** Same question, but ignoring one field's own acreage — use when re-checking a
 *  field that is already assigned, so it does not count against itself. */
export async function checkPointForField(
  lat: number,
  lng: number,
  acres: number,
  excludeFieldId: number,
): Promise<CoverageCheck> {
  const { data, error } = await supabase.rpc('find_station_for_point', {
    p_lat: lat,
    p_lng: lng,
    p_acres: acres,
    p_exclude_field: excludeFieldId,
  })
  if (error) throw error
  return data as CoverageCheck
}

/** Every station with its service disc and how much of its capacity is spoken
 *  for. Admin-facing; farmers see only their own stations through RLS. */
export async function listStationCoverage(): Promise<StationCoverage[]> {
  return unwrap<StationCoverage[]>(
    await supabase.from('v_station_coverage').select('*').order('station_id'),
  ) ?? []
}

/** Fields that nobody serves yet, newest first — the admin's "areas people are
 *  asking for" queue. */
export async function listCoverageRequests(): Promise<CoverageRequest[]> {
  return unwrap<CoverageRequest[]>(
    await supabase.from('v_coverage_requests').select('*').order('created_at', { ascending: false }),
  ) ?? []
}

/**
 * Change what a station is willing to take on. Admin only.
 *
 * Widening the capacity (or the manual radius) immediately re-checks every
 * `Outside_Coverage` field and adopts the ones the bigger disc now reaches,
 * notifying those farmers — that is what `picked_up_count` reports.
 *
 * Pass `coverage_radius_m: null` to drop a manual override and go back to the
 * radius derived from the capacity.
 */
export async function setCapacity(input: {
  station_id: number
  service_capacity_acres?: number
  coverage_radius_m?: number | null
  accepts_new_fields?: boolean
}): Promise<SetCapacityResult> {
  return postAdmin<SetCapacityResult>('set_capacity', input)
}

/**
 * Move a field between stations by hand, or re-run the automatic rule for it.
 *
 * `station_id: null` re-runs the rule. A number pins the field to that station
 * even if it sits outside the disc — an admin override for a farmer the team
 * has agreed to serve.
 */
export async function reassignField(
  fieldId: number,
  stationId: number | null = null,
): Promise<ReassignResult> {
  return postAdmin<ReassignResult>('reassign_field', { field_id: fieldId, station_id: stationId })
}

/* ---------------------------------------------------------------- display */

/** One short sentence a farmer can act on, for any coverage verdict. */
export function coverageMessage(c: CoverageCheck): string {
  if (c.covered) {
    return `Served by base station ${c.station_serial_no}, ${Math.round(c.distance_m)} m away.`
  }
  switch (c.reason) {
    case 'outside_radius':
      return `We do not serve this area yet. The nearest base station is ${
        c.distance_m != null ? (c.distance_m / 1000).toFixed(1) : '?'
      } km away — about ${c.km_outside ?? '?'} km beyond its service area.`
    case 'station_at_capacity':
      return `Base station ${c.station_serial_no ?? ''} covers this spot but is already booked to its ${
        c.capacity_acres ?? '?'
      } acre limit.`.replace(/\s+/g, ' ')
    case 'station_closed_to_new_fields':
      return `Base station ${c.station_serial_no ?? ''} covers this spot but is not taking new fields at the moment.`.replace(/\s+/g, ' ')
    case 'no_active_station':
      return 'No base station is active right now.'
    case 'no_location':
      return 'Draw the field boundary so we can check which base station serves it.'
    default:
      return 'We could not work out which base station serves this area.'
  }
}

/** Short badge text for a stored field. */
export function coverageBadgeLabel(status: FieldCoverageStatus): string {
  if (status === 'Covered') return 'Covered'
  if (status === 'Outside_Coverage') return 'Not serviced yet'
  return 'Coverage pending'
}
