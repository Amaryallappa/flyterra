/**
 * POST /functions/v1/booking-create
 * (was POST /api/booking-create → netlify/functions/booking-create.ts)
 *
 * Validates a time slot and returns the quote + a Razorpay order. Nothing is
 * written to the database here; booking-verify-payment does that once the money
 * has moved.
 *
 * Body: {
 *   farmer_id, drone_id, station_id, date (YYYY-MM-DD),
 *   scheduled_start (ISO), field_ids: number[],
 *   spray_order: number[],        // must match field_ids length
 *   cartridge_config: {           // optional
 *     c1_ml_per_acre, c2_ml_per_acre, c3_ml_per_acre, c4_ml_per_acre, c5_ml_per_acre
 *   }
 * }
 *
 * Response: { temp_ref_id, scheduled_start, scheduled_end, total_cost, razorpay }
 *
 * Ported from Netlify unchanged except for: the Edge wrapper,
 * SUPABASE_SERVICE_ROLE_KEY, origin-restricted CORS, `Buffer.from(...)` →
 * `btoa(...)` (Node → Web API), and the authentication below. On Netlify the
 * `farmer_id` in the body was accepted without proof and the field ids were
 * never checked against the caller.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { assertFieldsVisibleTo, denied, getCaller, isStaff, json, serviceClient } from '../_shared/auth.ts'

const supabase = serviceClient()

function calculateTReqMins(
  totalAcres: number,
  params: { minutes_per_acre: number; base_setup_time_mins: number; station_refill_time_mins: number; area_per_refill: number },
): { totalMins: number; nRefills: number; sprayTime: number; refillTime: number; setupTime: number } {
  const areaPerRefill = params.area_per_refill || 10

  let nRefills = Math.floor(totalAcres / areaPerRefill)
  if (totalAcres % areaPerRefill <= 0.1) {
    nRefills -= 1
  }
  if (nRefills < 0) nRefills = 0

  const sprayTime = totalAcres * params.minutes_per_acre
  const setupTime = params.base_setup_time_mins
  const refillTime = nRefills * params.station_refill_time_mins

  return {
    totalMins: sprayTime + setupTime + refillTime,
    nRefills,
    sprayTime,
    refillTime,
    setupTime
  }
}

function calculateEndTime(
  start: Date,
  tReqMins: number,
  dailyStart: string,
  dailyEnd: string
): Date {
  const [sH, sM] = dailyStart.split(':').map(Number)
  const [eH, eM] = dailyEnd.split(':').map(Number)

  let current = new Date(start)
  let remainingMins = tReqMins

  while (remainingMins > 0) {
    const dayEnd = new Date(current)
    dayEnd.setHours(eH, eM, 0, 0)

    // If current is after dayEnd (e.g. started late), move to next day start
    if (current >= dayEnd) {
      current.setDate(current.getDate() + 1)
      current.setHours(sH, sM, 0, 0)
      continue
    }

    const availableToday = (dayEnd.getTime() - current.getTime()) / 60000
    if (remainingMins <= availableToday) {
      return new Date(current.getTime() + remainingMins * 60000)
    } else {
      remainingMins -= availableToday
      current.setDate(current.getDate() + 1)
      current.setHours(sH, sM, 0, 0)
    }
  }
  return current
}

const corsHeaders: Record<string, string> = {}

type CoverageRow = {
  field_id: number
  field_name?: string | null
  area_acres: number
  station_id: number | null
  coverage_status: string
  nearest_station_id: number | null
  distance_to_station_m: number | null
}

/**
 * Refuse anything the coverage rules do not allow. Returns a response to send
 * back, or null when the fields are fine to book.
 *
 * The same three questions are asked again in booking-verify-payment, after
 * the money has moved — the client is never the authority on which station
 * serves a field, and the answer can change between quote and payment if an
 * admin narrows a station in the meantime.
 */
async function assertCoverage(fields: CoverageRow[], claimedStationId: number) {
  const reject = (statusCode: number, payload: Record<string, unknown>) => ({
    statusCode,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  // 1. every field must actually be served by a station
  const uncovered = fields.filter((f) => f.coverage_status !== 'Covered' || !f.station_id)
  if (uncovered.length) {
    const f = uncovered[0]
    const label = f.field_name ? `"${f.field_name}"` : `#${f.field_id}`
    return reject(409, {
      detail: f.coverage_status === 'Pending'
        ? `We are still checking which base station serves ${label}. Please try again shortly.`
        : `We do not operate in the area around ${label} yet, so it cannot be scheduled. Your field is saved and our team has been notified.`,
      coverage_status: f.coverage_status,
      nearest_station: f.nearest_station_id,
      distance_m: f.distance_to_station_m,
      uncovered_fields: uncovered.map((u) => ({ field_id: u.field_id, field_name: u.field_name ?? null, coverage_status: u.coverage_status })),
    })
  }

  // 2. one booking, one base station
  const stationIds = [...new Set(fields.map((f) => Number(f.station_id)))]
  if (stationIds.length > 1) {
    return reject(409, {
      detail: 'These fields are served by different base stations and cannot share one spray slot. Please book each group separately.',
      reason: 'mixed_stations',
      station_ids: stationIds,
    })
  }

  // 3. the station the client named must be the one that actually serves them
  if (Number(claimedStationId) !== stationIds[0]) {
    return reject(409, {
      detail: 'These fields are served by a different base station than the one requested. Please start the booking again.',
      reason: 'station_mismatch',
      assigned_station_id: stationIds[0],
    })
  }

  // 4. the station must still be inside the acreage an admin signed it up for
  const { data: cov } = await supabase
    .from('v_station_coverage')
    .select('station_id, status, accepts_new_fields, assigned_acres, service_capacity_acres')
    .eq('station_id', stationIds[0])
    .single()

  if (!cov) return reject(404, { detail: 'Base station not found' })
  if (cov.status !== 'Active') return reject(409, { detail: `Base station is ${cov.status} and cannot take bookings right now.` })

  if (Number(cov.assigned_acres) > Number(cov.service_capacity_acres)) {
    return reject(409, {
      detail: `Base station ${cov.station_id} is carrying ${Number(cov.assigned_acres).toFixed(1)} acres against a ${Number(cov.service_capacity_acres).toFixed(0)} acre limit. Our team has to rebalance it before new sprays can be scheduled.`,
      reason: 'station_over_capacity',
      assigned_acres: Number(cov.assigned_acres),
      capacity_acres: Number(cov.service_capacity_acres),
    })
  }

  return null
}

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ detail: 'Method not allowed' }) }
  }

  const caller = await getCaller(event.headers['authorization'])
  if (!caller) return json(401, { detail: 'Sign in to create a booking' }, corsHeaders)
  if (!caller.isActive) return json(403, { detail: 'Account is inactive' }, corsHeaders)

  let body: {
    farmer_id: string
    drone_id: number
    station_id: number
    date: string
    scheduled_start: string
    field_ids: number[]
    spray_order?: number[]
    cartridge_config?: {
      c1_ml_per_acre?: number; c2_ml_per_acre?: number; c3_ml_per_acre?: number
      c4_ml_per_acre?: number; c5_ml_per_acre?: number
    }
  }

  try {
    body = JSON.parse(event.body ?? '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Invalid JSON' }) }
  }

  const { farmer_id, drone_id, station_id, scheduled_start, field_ids, spray_order, cartridge_config } = body

  if (!drone_id || !station_id || !scheduled_start || !field_ids?.length) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'Missing required fields' }) }
  }

  // ── Whose booking (patch P3) ─────────────────────────────────────────────
  // `farmer_id` arrives in the body. For a farmer it is ignored outright — the
  // only identity that counts is the one on the token. Staff may name a farmer,
  // because quoting on a customer's behalf is their job.
  // Non-staff are pinned to their own id; staff are scoped to the farmer they
  // name, or left unscoped when they name nobody.
  const scopeFarmerId: string | null = isStaff(caller)
    ? (farmer_id ? String(farmer_id) : null)
    : caller.id

  // Only the caller's own fields. The ownership check answers plainly, and the
  // lookups below are additionally scoped, so no later message can name a field
  // that is not theirs.
  const ownership = await assertFieldsVisibleTo(supabase, caller, field_ids.map(Number))
  if (ownership) return denied(ownership, corsHeaders)

  // 1. Fetch drone and station config
  const { data: droneData } = await supabase
    .from('drones')
    .select('*, base_stations(*)')
    .eq('drone_id', drone_id)
    .eq('status', 'Active')
    .single()

  if (!droneData) {
    return { statusCode: 404, headers: corsHeaders, body: JSON.stringify({ detail: 'Drone not found or inactive' }) }
  }

  // The drone has to fly out of the station the fields belong to. Without this
  // a caller could name a cheap station's drone for an expensive station's job.
  if (Number(droneData.station_id) !== Number(station_id)) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'That drone does not belong to this base station.', reason: 'drone_station_mismatch' }) }
  }

  const station = droneData.base_stations as any
  const opParams = {
    minutes_per_acre:         Number(station?.minutes_per_acre ?? droneData.minutes_per_acre),
    station_refill_time_mins: Number(station?.station_refill_time_mins ?? droneData.station_refill_time_mins),
    base_setup_time_mins:     Number(station?.base_setup_time_mins ?? droneData.base_setup_time_mins),
    price_per_acre:           Number(station?.price_per_acre ?? droneData.price_per_acre),
    daily_start_time:         station?.daily_start_time ?? droneData.daily_start_time,
    daily_end_time:           station?.daily_end_time ?? droneData.daily_end_time,
    area_per_refill:          Number(station?.area_per_refill ?? droneData.area_per_refill ?? 10),
  }

  // 2. Sum field areas.
  //    Scoped to the caller (P3): with this filter the "not verified" and
  //    `uncovered_fields` messages below can only ever describe the caller's
  //    own land, so they cannot be used to enumerate other customers' fields.
  let fieldQuery = supabase
    .from('fields')
    .select('field_id, field_name, area_acres, station_id, coverage_status, nearest_station_id, distance_to_station_m')
    .in('field_id', field_ids)
    .eq('is_verified', true)
  if (scopeFarmerId) fieldQuery = fieldQuery.eq('farmer_id', scopeFarmerId)

  const { data: fields } = await fieldQuery

  if (!fields?.length) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'No verified fields found' }) }
  }

  // Every id the client asked for must have come back verified — otherwise we
  // would price and schedule a smaller job than the farmer is about to pay for.
  const foundIds = new Set(fields.map((f) => Number(f.field_id)))
  const missing = field_ids.filter((id) => !foundIds.has(Number(id)))
  if (missing.length) {
    return {
      statusCode: 422,
      headers: corsHeaders,
      body: JSON.stringify({ detail: `Field${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not verified yet, so they cannot be booked.` }),
    }
  }

  // ── Coverage re-check (server-side, never trust the client) ──────────────
  const coverageCheck = await assertCoverage(fields, station_id)
  if (coverageCheck) return coverageCheck

  const totalAcres = fields.reduce((s, f) => s + Number(f.area_acres), 0)

  const { totalMins, nRefills } = calculateTReqMins(totalAcres, opParams)
  const tReqMins = totalMins

  // Fetch Razorpay keys from system_settings
  const { data: settings } = await supabase
    .from('system_settings')
    .select('key, value')
    .in('key', ['razorpay_key_id', 'razorpay_key_secret'])

  const rzpKeyId = settings?.find(s => s.key === 'razorpay_key_id')?.value
  const rzpKeySecret = settings?.find(s => s.key === 'razorpay_key_secret')?.value

  // Normalize input (which is in IST format "YYYY-MM-DDTHH:mm:ss") to absolute UTC
  const IST_OFFSET = 5.5 * 3600000
  const startDt    = new Date(`${scheduled_start}Z`)
  startDt.setTime(startDt.getTime() - IST_OFFSET)

  const endDt      = calculateEndTime(startDt, tReqMins, opParams.daily_start_time, opParams.daily_end_time)

  const totalCost = Math.round(totalAcres * opParams.price_per_acre * 100) / 100

  // 3. Conflict check — no overlapping bookings for this drone.
  //    Per drone, not per station: booking-slots offers a slot when at least
  //    one of the station's active drones is free for it (station 1 has three),
  //    so a station-wide check here would refuse slots the farmer was just
  //    shown. A booking with no drone_id recorded blocks every drone, matching
  //    booking-slots and erring toward not double-selling.
  const { data: conflicts } = await supabase
    .from('bookings')
    .select('booking_id, drone_id')
    .eq('station_id', station_id)
    .in('service_status', ['Pending', 'Confirmed', 'In_Progress', 'On_Hold'])
    .lt('scheduled_start', endDt.toISOString())
    .gt('scheduled_end',   startDt.toISOString())

  const blocking = (conflicts ?? []).filter(
    (c) => c.drone_id == null || Number(c.drone_id) === Number(drone_id),
  )

  if (blocking.length > 0) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'Slot no longer available. Please refresh.' }) }
  }

  // Generate a temporary reference ID for the Razorpay receipt
  const tempRefId = `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`

  // 4. Create Razorpay Order if keys exist (using temporary receipt)
  let razorpayOrder = null
  if (rzpKeyId && rzpKeySecret) {
    // btoa, not Buffer — Deno has no Node Buffer global.
    const auth = btoa(`${rzpKeyId}:${rzpKeySecret}`)
    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: Math.round(totalCost * 100), // paise
        currency: 'INR',
        receipt: tempRefId,
        // Carried so booking-verify-payment can check the order it is handed
        // really is the order we made, for this caller and these fields.
        notes: {
          farmer_id: String(farmer_id),
          station_id: String(station_id),
          drone_id: String(drone_id),
          field_ids: field_ids.map(Number).sort((a, b) => a - b).join(','),
          scheduled_start: startDt.toISOString(),
          scheduled_end: endDt.toISOString(),
        },
      }),
    })

    if (rzpRes.ok) {
      const rzpData = await rzpRes.json()
      razorpayOrder = {
        razorpay_order_id: rzpData.id,
        razorpay_key_id:   rzpKeyId,
        amount_paise:      rzpData.amount,
        currency:          rzpData.currency,
      }
    }
  }

  return {
    statusCode: 200, // Changed from 201 because we haven't created anything yet
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      temp_ref_id:     tempRefId,
      scheduled_start: startDt.toISOString(),
      scheduled_end:   endDt.toISOString(),
      total_cost:      totalCost,
      razorpay:        razorpayOrder,
    }),
  }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
