/**
 * POST /api/booking-create
 * Validates a time slot and creates a booking with all sub-records atomically.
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
 * Response: { booking_id, scheduled_start, scheduled_end, total_cost }
 */
import type { Handler } from '@netlify/functions'
import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!,
)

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

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
}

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
 * The same three questions are asked again in booking-verify-payment.ts, after
 * the money has moved — the client is never the authority on which station
 * serves a field, and the answer can change between quote and payment if an
 * admin narrows a station in the meantime.
 *
 * (Deliberately duplicated rather than shared: every function in this directory
 * is self-contained, and Netlify treats loose files in `netlify/functions/` as
 * functions in their own right.)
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

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: corsHeaders }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ detail: 'Method not allowed' }) }
  }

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
    return { statusCode: 400, body: JSON.stringify({ detail: 'Invalid JSON' }) }
  }

  const { farmer_id, drone_id, station_id, scheduled_start, field_ids, spray_order, cartridge_config } = body

  if (!farmer_id || !drone_id || !station_id || !scheduled_start || !field_ids?.length) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'Missing required fields' }) }
  }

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

  // 2. Sum field areas
  const { data: fields } = await supabase
    .from('fields')
    .select('field_id, field_name, area_acres, station_id, coverage_status, nearest_station_id, distance_to_station_m')
    .in('field_id', field_ids)
    .eq('is_verified', true)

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

  // 3. Conflict check — no overlapping bookings for this drone/station
  const { data: conflicts } = await supabase
    .from('bookings')
    .select('booking_id, drone_id')
    .eq('station_id', station_id)
    .in('service_status', ['Pending', 'Confirmed', 'In_Progress', 'On_Hold'])
    .lt('scheduled_start', endDt.toISOString())
    .gt('scheduled_end',   startDt.toISOString())

  // Per drone, like booking-slots: another drone's job does not take this slot.
  // A booking with no drone recorded blocks every drone.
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
    const auth = Buffer.from(`${rzpKeyId}:${rzpKeySecret}`).toString('base64')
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
