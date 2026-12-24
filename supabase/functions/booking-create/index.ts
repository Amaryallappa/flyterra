/**
 * POST /functions/v1/booking-create
 *
 * Checks a slot, prices the job and opens a Razorpay order. No booking is made
 * here. What was quoted is stored in `booking_intents`, and the booking is built
 * from that once the payment is proven (booking-verify-payment, razorpay-webhook).
 *
 * Body: {
 *   station_id, drone_id, scheduled_start ("YYYY-MM-DDTHH:mm:ss", India time),
 *   field_ids: number[],
 *   chemicals: { chemical_id, ml_per_acre }[],
 *   quoted_total_paise,             // the total the farmer was shown
 *   cartridge_config?: { c1_ml_per_acre ... c5_ml_per_acre },
 *   field_details: { field_id, crop_variety, planting_date ("YYYY-MM-DD") }[],  // one per field
 *   farmer_id?                      // staff only, when quoting for a customer
 * }
 * Response: { temp_ref_id, scheduled_start, scheduled_end, total_cost, razorpay }
 *
 * The price is quote_spray_job() in the database, the same answer the page shows:
 * service + chemicals + GST. If it no longer matches quoted_total_paise, nothing
 * is opened and the new quote is returned (409, price_changed) to be accepted.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { assertFieldsVisibleTo, denied, getCaller, isStaff, json, callerClient, serviceClient } from '../_shared/auth.ts'
import { fieldsOutOfRange, jobEnd, jobTime, opParams, parseIst, withinWorkingDay } from '../_shared/booking.ts'
import { razorpayApi, razorpayKeys } from '../_shared/razorpay.ts'

const supabase = serviceClient()

/** Far above any real dose; keeps every stored number inside its column. */
const MAX_ML_PER_ACRE = 10_000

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
 */
async function assertCoverage(fields: CoverageRow[], claimedStationId: number) {
  const reject = (statusCode: number, payload: Record<string, unknown>) => ({
    statusCode,
    headers: { 'Content-Type': 'application/json' },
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

  // ... and be close enough to fly to, measured now rather than read off a label
  const tooFar = await fieldsOutOfRange(supabase, fields.map((f) => Number(f.field_id)))
  if (!tooFar) return reject(500, { detail: 'We could not check the distance to the base station. Please try again.' })
  if (tooFar.length) {
    const far = tooFar[0]
    const f = fields.find((x) => Number(x.field_id) === Number(far.field_id))!
    return reject(409, {
      detail: `"${f.field_name ?? `Field #${f.field_id}`}" is too far from its base station for a drone to reach, so it cannot be scheduled.`,
      coverage_status: 'Outside_Coverage',
      reason: 'too_far',
      nearest_station: f.nearest_station_id,
      distance_m: far.distance_m,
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
  if (event.httpMethod !== 'POST') return json(405, { detail: 'Method not allowed' })

  const caller = await getCaller(event.headers['authorization'])
  if (!caller) return json(401, { detail: 'Sign in to create a booking' })
  if (!caller.isActive) return json(403, { detail: 'Account is inactive' })

  let body: Record<string, any>
  try {
    body = JSON.parse(event.body ?? '{}')
  } catch {
    return json(400, { detail: 'Invalid JSON' })
  }

  // Pages from before full pricing show a lower total and do not send these.
  if (!Array.isArray(body.chemicals) || !Number.isSafeInteger(body.quoted_total_paise)) {
    return json(409, { detail: 'This page is out of date. Please refresh the page and book again. Nothing was charged.', reason: 'page_outdated' })
  }

  const droneId = Number(body.drone_id)
  const stationId = Number(body.station_id)
  const fieldIds = [...new Set((Array.isArray(body.field_ids) ? body.field_ids : []).map(Number))] as number[]
  if (!droneId || !stationId || !body.scheduled_start || !fieldIds.length || !fieldIds.every(Number.isSafeInteger)) {
    return json(422, { detail: 'Missing required fields' })
  }

  // Crop variety and date of plantation are required for every field.
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
  const details = new Map<number, { crop_variety: string; planting_date: string }>()
  for (const d of (Array.isArray(body.field_details) ? body.field_details : []) as Array<Record<string, unknown>>) {
    const id = Number(d?.field_id)
    const variety = String(d?.crop_variety ?? '').trim().slice(0, 60)
    const planted = String(d?.planting_date ?? '')
    if (fieldIds.includes(id) && variety.length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(planted) && planted <= today) {
      details.set(id, { crop_variety: variety, planting_date: planted })
    }
  }
  if (fieldIds.some((id) => !details.has(id))) {
    return json(422, {
      detail: 'Enter the crop variety and the date of plantation (not in the future) for every field.',
      reason: 'crop_details_missing',
    })
  }

  // A farmer is always the person on the token. Staff may quote for a customer.
  const ownership = await assertFieldsVisibleTo(supabase, caller, fieldIds)
  if (ownership) return denied(ownership)
  const scopeFarmerId = isStaff(caller) ? (body.farmer_id ? String(body.farmer_id) : null) : caller.id

  const { data: drone } = await supabase
    .from('drones').select('*, base_stations(*)').eq('drone_id', droneId).eq('status', 'Active').maybeSingle()
  if (!drone) return json(404, { detail: 'Drone not found or inactive' })
  if (Number(drone.station_id) !== stationId) {
    return json(409, { detail: 'That drone does not belong to this base station.', reason: 'drone_station_mismatch' })
  }
  const params = opParams(drone.base_stations, drone)

  let fieldQuery = supabase
    .from('fields')
    .select('field_id, field_name, farmer_id, area_acres, station_id, coverage_status, nearest_station_id, distance_to_station_m')
    .in('field_id', fieldIds)
    .eq('is_verified', true)
  if (scopeFarmerId) fieldQuery = fieldQuery.eq('farmer_id', scopeFarmerId)
  const { data: fields } = await fieldQuery

  const found = new Set((fields ?? []).map((f) => Number(f.field_id)))
  const missing = fieldIds.filter((id) => !found.has(id))
  if (!fields?.length || missing.length) {
    return json(422, { detail: `Field${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not verified yet, so they cannot be booked.` })
  }
  const owners = [...new Set(fields.map((f) => String(f.farmer_id)))]
  if (owners.length !== 1) {
    return json(409, { detail: 'These fields belong to more than one farmer and cannot share a booking.', reason: 'mixed_farmers' })
  }

  const coverage = await assertCoverage(fields, stationId)
  if (coverage) return coverage

  // ── Time ─────────────────────────────────────────────────────────────────
  const start = parseIst(body.scheduled_start)
  if (!start) return json(422, { detail: 'Invalid start time' })
  if (start.getTime() < Date.now() || !withinWorkingDay(start, params)) {
    return json(409, { detail: 'That time is no longer available. Please choose another slot.', reason: 'bad_slot' })
  }
  const acres = fields.reduce((s, f) => s + Number(f.area_acres), 0)
  const { totalMins, nRefills } = jobTime(acres, params)
  const end = jobEnd(start, totalMins, params)

  // Per drone, as in booking-slots. A booking with no drone blocks every drone.
  const { data: clashes, error: clashErr } = await supabase
    .from('bookings').select('drone_id').eq('station_id', stationId)
    .in('service_status', ['Pending', 'Confirmed', 'In_Progress', 'On_Hold'])
    .lt('scheduled_start', end.toISOString()).gt('scheduled_end', start.toISOString())
  if (clashErr) return json(500, { detail: 'We could not check that slot. Please try again.' })
  if (clashes.some((c) => c.drone_id == null || Number(c.drone_id) === droneId)) {
    return json(409, { detail: 'Slot no longer available. Please refresh.', reason: 'slot_taken' })
  }

  // ── Chemicals: ids and doses from the farmer, everything else from our tables
  const wanted = new Map<number, number>()
  for (const c of body.chemicals) {
    const id = Number(c?.chemical_id)
    const dose = Number(c?.ml_per_acre)
    if (!Number.isSafeInteger(id) || !(dose >= 0.01) || dose > MAX_ML_PER_ACRE || wanted.has(id)) {
      return json(422, { detail: 'One of the chemicals or doses is not valid.', reason: 'bad_chemicals' })
    }
    wanted.set(id, dose)
  }
  if (!wanted.size) return json(422, { detail: 'Choose at least one chemical for this job.', reason: 'no_chemicals' })

  const { data: limits, error: limitsErr } = await callerClient(event.headers.authorization).from('chemicals')
    .select('chemical_id, chemical_name, max_ml_per_acre').in('chemical_id', [...wanted.keys()])
  if (limitsErr) return json(500, { detail: 'We could not check the chemicals. Please try again.' })
  const over = limits.find(c => Number(c.max_ml_per_acre) > 0 && wanted.get(Number(c.chemical_id))! > Number(c.max_ml_per_acre))
  if (over) {
    return json(422, {
      detail: `${over.chemical_name}: the most allowed is ${Number(over.max_ml_per_acre)} ml per acre. Please lower the dose. Nothing was charged.`,
      reason: 'dose_too_high', chemical_id: Number(over.chemical_id), max_ml_per_acre: Number(over.max_ml_per_acre),
    })
  }

  // ── Price ────────────────────────────────────────────────────────────────
  const { data: quote, error: quoteErr } = await supabase.rpc('quote_spray_job', {
    p_field_ids: fieldIds,
    p_selections: [...wanted].map(([chemical_id, ml_per_acre]) => ({ chemical_id, ml_per_acre })),
    p_station_id: stationId,
  })
  if (quote?.reason === 'no_price') return json(409, { detail: quote.error, reason: 'no_price' })
  if (quoteErr || !quote || quote.error) {
    console.error('quote failed:', quoteErr?.message ?? quote?.error)
    return json(500, { detail: 'We could not price this job. Please try again.', reason: 'quote_failed' })
  }
  const chemicals = quote.chemical_lines as unknown[]
  if (chemicals.length !== wanted.size || limits.length !== wanted.size) {
    return json(409, { detail: 'One of the chosen chemicals is no longer available. Please choose again.', reason: 'bad_chemicals' })
  }
  const amount = Number(quote.total_paise)
  if (!Number.isSafeInteger(amount) || amount < 100) {
    return json(409, { detail: 'This job has no valid price. Please contact support.', reason: 'bad_price' })
  }
  if (amount !== body.quoted_total_paise) {
    return json(409, { detail: 'The price has changed. Please check the new total before you pay. Nothing was charged.', reason: 'price_changed', quote })
  }
  const doses: Record<string, number> = {}
  for (let n = 1; n <= 5; n++) {
    const v = Number(body.cartridge_config?.[`c${n}_ml_per_acre`] ?? 0)
    doses[n] = Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), MAX_ML_PER_ACRE) : 0
  }

  // ── Razorpay order ───────────────────────────────────────────────────────
  const keys = await razorpayKeys(supabase)
  if (!keys) return json(503, { detail: 'Online payment is not set up yet. Please contact support.', reason: 'payments_not_configured' })

  const tempRefId = `hec_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`
  const order = await razorpayApi(keys, 'orders', {
    amount, currency: 'INR', receipt: tempRefId, payment_capture: 1,
    notes: { station_id: String(stationId), field_ids: fieldIds.join(',').slice(0, 250) },
  })
  if (!order?.id) return json(502, { detail: 'We could not start the payment. Please try again in a moment.', reason: 'order_failed' })

  const { error: saveErr } = await supabase.from('booking_intents').insert({
    razorpay_order_id: order.id,
    farmer_id: owners[0],
    station_id: stationId,
    drone_id: droneId,
    field_ids: fieldIds,
    scheduled_start: start.toISOString(),
    scheduled_end: end.toISOString(),
    total_mins: totalMins,
    refills: nRefills,
    amount_paise: amount,
    cartridge_config: doses,
    chemicals,
    price_breakdown: quote,
    field_details: fieldIds.map((id) => ({ field_id: id, ...details.get(id)! })),
  })
  if (saveErr) {
    // Without the stored quote a payment could not become a booking, so do not offer to pay.
    console.error('booking intent not saved:', saveErr.message)
    return json(500, { detail: 'We could not start the booking. Nothing was charged. Please try again.' })
  }

  return json(200, {
    temp_ref_id: tempRefId,
    scheduled_start: start.toISOString(),
    scheduled_end: end.toISOString(),
    total_cost: quote.total_cost,
    razorpay: { razorpay_order_id: order.id, razorpay_key_id: keys.keyId, amount_paise: order.amount, currency: order.currency },
  })
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
