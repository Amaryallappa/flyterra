/**
 * GET /functions/v1/booking-slots?field_ids=1,2&date=YYYY-MM-DD
 * (was GET /api/booking-slots → netlify/functions/booking-slots.ts)
 *
 * Slot availability and the quote for a set of fields on one day.
 *
 * Ported from Netlify unchanged except for:
 *   - the Deno/Edge wrapper (see _shared/netlify_shim.ts),
 *   - SUPABASE_SERVICE_KEY → SUPABASE_SERVICE_ROLE_KEY (platform-injected),
 *   - CORS restricted to our own origins instead of `*`,
 *   - authentication: the caller must be signed in, and a farmer may only ask
 *     about their own fields. On Netlify this endpoint was wide open — anyone
 *     could enumerate field ids and read back acreage, pricing and the
 *     station's working calendar.
 *
 * The response shape is unchanged: available_slots, t_req_mins,
 * t_req_breakdown, total_cost, drone_id, station_id, coverage.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { assertFieldsVisibleTo, denied, getCaller, json, serviceClient } from '../_shared/auth.ts'

const supabase = serviceClient()

const corsHeaders: Record<string, string> = {}

// ── T_req formula (User Provided) ──────────────────────────────────────────────
// T_req = (A_total * R) + T_setup + (N_refills * T_station)

function calculateTReq(totalAcres: number, drone: DroneRow) {
  const areaPerRefill = drone.area_per_refill || 10

  // Calculate refills with 0.1 acre tolerance
  // If remainder is <= 0.1, we don't count an extra refill trip.
  let nRefills = Math.floor(totalAcres / areaPerRefill)
  if (totalAcres % areaPerRefill <= 0.1) {
    nRefills -= 1
  }
  if (nRefills < 0) nRefills = 0

  const sprayTime = totalAcres * drone.minutes_per_acre
  const setupTime = drone.base_setup_time_mins // Setup is only once per booking
  const refillTime = nRefills * drone.station_refill_time_mins

  const totalMins = sprayTime + setupTime + refillTime
  return { totalMins, nRefills, sprayTime, refillTime, setupTime }
}

function findAvailableSlots(
  targetDate: string,
  drone: DroneRow,
  existingBookings: Array<{ scheduled_start: string; scheduled_end: string }>,
  tReqMins: number,
  slotIntervalMins = 30,
): string[] {
  const IST_OFFSET = 5.5 * 60 * 60 * 1000
  // Robust parse for ISO or Suapbase format "YYYY-MM-DD HH:mm:ss+00"
  const parse = (d: string) => {
    if (!d) return 0
    const iso = d.replace(' ', 'T')
    return new Date(iso).getTime()
  }

  // Base day absolute timestamps at 00:00:00 UTC
  const base1 = new Date(`${targetDate}T00:00:00Z`).getTime()
  const nextDate = new Date(base1 + 86400000).toISOString().split('T')[0]
  const base2 = new Date(`${nextDate}T00:00:00Z`).getTime()

  const [sH, sM] = drone.daily_start_time.split(':').map(Number)
  const [eH, eM] = drone.daily_end_time.split(':').map(Number)

  // Work windows in absolute UTC
  const workStart1 = base1 + (sH * 3600000) + (sM * 60000) - IST_OFFSET
  const workEnd1   = base1 + (eH * 3600000) + (eM * 60000) - IST_OFFSET
  const workStart2 = base2 + (sH * 3600000) + (sM * 60000) - IST_OFFSET
  const workEnd2   = base2 + (eH * 3600000) + (eM * 60000) - IST_OFFSET

  const tReqMs = tReqMins * 60000
  const slotMs = slotIntervalMins * 60000

  // Buffering now to avoid past slots
  const now = Date.now()
  const bufferMins = 15
  const nowWithBuffer = now + (bufferMins * 60000)

  // Mapping occupied blocks precisely
  const occupied = existingBookings
    .map(b => ({ start: parse(b.scheduled_start), end: parse(b.scheduled_end) }))
    .filter(b => b.start > 0 && b.end > 0)
    .sort((a, b) => a.start - b.start)

  const isFree = (start: number, end: number) => {
    // If ANY part of our window overlaps with an occupied block, it's not free
    return !occupied.some(b => (start < b.end && end > b.start))
  }

  const slots: string[] = []
  // Align cursor to exact interval boundaries
  let cursor = workStart1

  while (cursor + (tReqMins > 120 ? slotMs : tReqMs) <= workEnd1) {
    // Only show slots that are in the future
    if (cursor >= nowWithBuffer) {
      if (tReqMins <= 120) {
        if (isFree(cursor, cursor + tReqMs)) {
          const d = new Date(cursor + IST_OFFSET)
          slots.push(`${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`)
        }
      } else {
        const timeOnDay1 = workEnd1 - cursor
        // Must be free for the rest of Day 1
        if (isFree(cursor, workEnd1)) {
          if (timeOnDay1 >= tReqMs) {
            const d = new Date(cursor + IST_OFFSET)
            slots.push(`${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`)
          } else {
            // Check overflow into Day 2
            const remainingMs = tReqMs - timeOnDay1
            if (isFree(workStart2, workStart2 + remainingMs)) {
              const d = new Date(cursor + IST_OFFSET)
              slots.push(`${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`)
            }
          }
        }
      }
    }
    cursor += slotMs
  }
  return slots
}

type DroneRow = {
  drone_id: number
  minutes_per_acre: number
  base_setup_time_mins: number
  max_acres_per_tank: number
  station_refill_time_mins: number
  area_per_refill: number
  daily_start_time: string
  daily_end_time: string
  price_per_acre: number
}

// ── Handler ───────────────────────────────────────────────────────────────────

/** A field nobody serves has no station, so there is no calendar to offer and
 *  no price to quote. Answer with the coverage facts the farmer needs rather
 *  than a bare error, so the UI can say "we're working on your area" and name
 *  the distance. */
type UncoveredField = {
  field_id: number
  field_name: string | null
  coverage_status: string
  nearest_station_id: number | null
  distance_to_station_m: number | null
}

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders }

  // ── Who is asking ───────────────────────────────────────────────────────
  // verify_jwt already rejected callers with no token at the gateway, but the
  // anon key is itself a valid JWT, so there may still be no user behind it.
  const caller = await getCaller(event.headers['authorization'])
  if (!caller) return json(401, { detail: 'Sign in to check availability' }, corsHeaders)
  if (!caller.isActive) return json(403, { detail: 'Account is inactive' }, corsHeaders)

  const fieldIdsStr = event.queryStringParameters?.field_ids || ''
  const fieldIds = fieldIdsStr.split(',').map(Number).filter(id => !isNaN(id))
  const date = event.queryStringParameters?.date // YYYY-MM-DD

  if (!fieldIds.length || !date) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'field_ids and date required' }) }
  }

  // ── Whose fields ────────────────────────────────────────────────────────
  // A farmer may only price their own land; operators and admins may price
  // anyone's, because that is their job.
  const ownership = await assertFieldsVisibleTo(supabase, caller, fieldIds)
  if (ownership) return denied(ownership, corsHeaders)

  const { data: fields, error: fieldsErr } = await supabase
    .from('fields')
    .select(`
      field_id, field_name, area_acres, station_id,
      coverage_status, nearest_station_id, distance_to_station_m,
      base_stations!fields_station_id_fkey(status, minutes_per_acre, station_refill_time_mins, base_setup_time_mins, price_per_acre, daily_start_time, daily_end_time, area_per_refill, station_serial_no)
    `)
    .in('field_id', fieldIds)

  if (fieldsErr || !fields?.length) {
    return { statusCode: 404, headers: corsHeaders, body: JSON.stringify({ detail: 'Fields not found' }) }
  }

  // Asking for a field that does not exist (or was deleted) must not silently
  // price only the fields that do.
  const foundIds = new Set(fields.map((f: any) => Number(f.field_id)))
  const missing = fieldIds.filter(id => !foundIds.has(id))
  if (missing.length) {
    return {
      statusCode: 404,
      headers: corsHeaders,
      body: JSON.stringify({ detail: `Field${missing.length > 1 ? 's' : ''} ${missing.join(', ')} not found` }),
    }
  }

  // ── Coverage gate ───────────────────────────────────────────────────────
  // A field is only schedulable once a base station has taken it on. The
  // BEFORE INSERT trigger on `fields` decides that; we only report it here.
  const uncovered: UncoveredField[] = (fields as any[])
    .filter(f => f.coverage_status !== 'Covered' || !f.station_id)
    .map(f => ({
      field_id: Number(f.field_id),
      field_name: f.field_name ?? null,
      coverage_status: String(f.coverage_status ?? 'Pending'),
      nearest_station_id: f.nearest_station_id == null ? null : Number(f.nearest_station_id),
      distance_to_station_m: f.distance_to_station_m == null ? null : Number(f.distance_to_station_m),
    }))

  if (uncovered.length) {
    const first = uncovered[0]

    // Name the station they are closest to, so support can see who to send.
    let nearestStation: { station_id: number; station_serial_no: string } | null = null
    if (first.nearest_station_id) {
      const { data: ns } = await supabase
        .from('base_stations')
        .select('station_id, station_serial_no')
        .eq('station_id', first.nearest_station_id)
        .single()
      if (ns) nearestStation = { station_id: Number(ns.station_id), station_serial_no: String(ns.station_serial_no) }
    }

    const radius = first.nearest_station_id
      ? (await supabase.rpc('station_coverage_radius_m', { p_station_id: first.nearest_station_id })).data
      : null
    const kmOutside = first.distance_to_station_m != null && radius != null
      ? Math.max(0, Math.round(((Number(first.distance_to_station_m) - Number(radius)) / 1000) * 100) / 100)
      : null

    const label = first.field_name ? `"${first.field_name}"` : `#${first.field_id}`
    const detail = first.coverage_status === 'Pending'
      ? `We have not finished checking which base station serves ${label}. Please try again in a moment, or contact support.`
      : `We do not operate in the area around ${label} yet. Your field is saved and our team has been notified — we will get in touch as soon as a base station covers you.`

    return {
      statusCode: 409,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        detail,
        coverage_status: first.coverage_status,
        nearest_station: nearestStation,
        distance_m: first.distance_to_station_m,
        km_outside: kmOutside,
        uncovered_fields: uncovered,
      }),
    }
  }

  // ── One station per booking ─────────────────────────────────────────────
  // A booking is one drone flying out of one base station. Fields spread over
  // two stations need two bookings, and quietly pricing them against whichever
  // station happened to come first would be wrong in both directions.
  const stationIds = [...new Set((fields as any[]).map(f => Number(f.station_id)))]
  if (stationIds.length > 1) {
    const byStation = stationIds.map(sid => {
      const group = (fields as any[]).filter(f => Number(f.station_id) === sid)
      return {
        station_id: sid,
        station_serial_no: group[0]?.base_stations?.station_serial_no ?? null,
        field_ids: group.map(f => Number(f.field_id)),
        field_names: group.map(f => f.field_name),
        total_acres: Math.round(group.reduce((s, f) => s + Number(f.area_acres), 0) * 100) / 100,
      }
    })
    return {
      statusCode: 409,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        detail: `These fields are served by ${stationIds.length} different base stations, so they cannot share one spray slot. Please book each group separately.`,
        reason: 'mixed_stations',
        groups: byStation,
      }),
    }
  }

  const firstField = fields[0] as any
  const stationId = stationIds[0]
  const stationStatus = firstField.base_stations?.status

  if (!stationId) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'These fields are not assigned to a base station yet' }) }
  if (stationStatus !== 'Active') return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: `Base Station is ${stationStatus}` }) }

  // Every active drone at this station, not just one. A station with three
  // drones can fly three jobs at once; offering slots from a single drone while
  // blocking them against the whole station's bookings sold a third of capacity.
  const { data: droneRows, error: droneErr } = await supabase
    .from('drones')
    .select('*')
    .eq('station_id', stationId)
    .eq('status', 'Active')
    .order('drone_id')

  const drones = droneRows ?? []
  if (droneErr || drones.length === 0) {
    return { statusCode: 404, headers: corsHeaders, body: JSON.stringify({ detail: 'No active drone' }) }
  }
  const drone = drones[0]

  const station = firstField.base_stations
  const totalAcres = fields.reduce((sum, f) => sum + Number(f.area_acres), 0)

  // Fetch 2 days of bookings for multi-day support
  const dayStart = `${date}T00:00:00Z`
  const nextDay = new Date(new Date(date).getTime() + 86400000).toISOString().split('T')[0]
  const dayEnd = `${nextDay}T23:59:59Z`

  // Fetch bookings that could possibly overlap with our 2-day window
  // Filter by station_id to ensure the entire base station resource is checked
  const { data: existing } = await supabase
    .from('bookings')
    .select('drone_id, scheduled_start, scheduled_end')
    .eq('station_id', stationId)
    .in('service_status', ['Pending', 'Confirmed', 'In_Progress', 'On_Hold']) // Excludes 'Cancelled', releasing those slots
    .gt('scheduled_end',   dayStart)
    .lt('scheduled_start', dayEnd)

  // Operational Params (Prefer station, fallback to drone if needed)
  const opParams = {
    minutes_per_acre:         Number(station?.minutes_per_acre ?? drone.minutes_per_acre),
    station_refill_time_mins: Number(station?.station_refill_time_mins ?? drone.station_refill_time_mins),
    base_setup_time_mins:     Number(station?.base_setup_time_mins ?? drone.base_setup_time_mins),
    price_per_acre:           Number(station?.price_per_acre ?? drone.price_per_acre),
    daily_start_time:         station?.daily_start_time ?? drone.daily_start_time,
    daily_end_time:           station?.daily_end_time ?? drone.daily_end_time,
    area_per_refill:          Number(station?.area_per_refill ?? drone.area_per_refill ?? 10),
    max_acres_per_tank:       Number(drone.max_acres_per_tank), // still from drone hardware
  }

  // 6. Calculate Duration and find Slots
  const { totalMins, nRefills, sprayTime, refillTime, setupTime } = calculateTReq(totalAcres, opParams as any)
  // A slot is offered when AT LEAST ONE drone is free for it, and it is tagged
  // with the lowest-numbered drone that is. Each drone is tested only against
  // its OWN bookings; a booking with no drone_id recorded is treated as
  // blocking every drone, which errs toward not double-selling a slot.
  const bookings = (existing ?? []) as Array<{ drone_id: number | null; scheduled_start: string; scheduled_end: string }>
  const unassigned = bookings.filter((b) => b.drone_id == null)
  const slotDrones: Record<string, number> = {}
  for (const d of drones) {
    const mine = bookings.filter((b) => b.drone_id === d.drone_id).concat(unassigned)
    for (const slot of findAvailableSlots(date, opParams as any, mine, totalMins)) {
      if (!(slot in slotDrones)) slotDrones[slot] = d.drone_id
    }
  }
  const slots = Object.keys(slotDrones).sort()

  const totalCost = Math.round(totalAcres * opParams.price_per_acre * 100) / 100
  const hours = Math.floor(totalMins / 60)
  const mins  = Math.round(totalMins % 60)

  return {
    statusCode: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      date,
      available_slots: slots,
      t_req_mins: totalMins,
      t_req_breakdown: {
        total_acres:       totalAcres,
        minutes_per_acre:  opParams.minutes_per_acre,
        spray_time_mins:   sprayTime,
        setup_time_mins:   setupTime,
        n_refills:         nRefills,
        refill_time_mins:  refillTime,
        total_mins:        totalMins,
        total_hours:       hours ? `${hours}h ${mins}m` : `${mins}m`,
        price_per_acre:    opParams.price_per_acre,
      },
      total_cost: totalCost,
      // Kept for callers that book the first offered slot. Prefer slot_drones.
      drone_id: slots.length ? slotDrones[slots[0]] : drone.drone_id,
      slot_drones: slotDrones,
      drones_at_station: drones.length,
      station_id: stationId,
      coverage: {
        covered: true,
        station_id: stationId,
        station_serial_no: station?.station_serial_no ?? null,
      },
    }),
  }
}

serveNetlify(handler, { methods: 'GET, OPTIONS' })
