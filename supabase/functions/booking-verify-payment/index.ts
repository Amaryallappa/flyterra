/**
 * POST /functions/v1/booking-verify-payment
 * (was POST /api/booking-verify-payment → netlify/functions/booking-verify-payment.ts)
 *
 * Checks the Razorpay payment, then creates the booking and its sub-records
 * (payments, booking_fields, job_configurations, wallet_transactions).
 *
 * WHAT CHANGED FROM THE NETLIFY VERSION  —  finding C4 / patch P2 of
 * docs/SECURITY_AUDIT.md.
 *
 * The old handler verified the HMAC signature and then wrote `booking_details`
 * from the request body straight into `bookings`: station_id, drone_id,
 * scheduled_start/end and total_cost all came from the client. The signature
 * covers only `order_id|payment_id`, so it proves *a* payment happened — not
 * what was bought, nor for how much, nor that the receipt had not been used
 * already. A signed-in farmer could pay for one acre and be sprayed for a
 * hundred, and could replay one receipt into unlimited bookings.
 *
 *   P2(a)  The order is fetched from Razorpay and that is what is trusted. It
 *          must be `status: 'paid'`, and the amount captured must cover the
 *          price this server derives itself — acreage of the verified fields
 *          actually being booked x the station's price_per_acre. `total_cost`
 *          from the body is never used.
 *   P2(b)  The payment id is single-use: checked against `payments` up front
 *          and then written there, where the partial unique index
 *          `payments_razorpay_payment_id_key` (migration
 *          `security_payment_id_single_use`) is the real guard against a race.
 *          If that index refuses the row, the booking just created is rolled
 *          back.
 *   P2(c)  The sub-record inserts are checked instead of being fired into a
 *          bare `Promise.all`, so a failed `wallet_transactions` or
 *          `booking_fields` write can no longer pass silently (finding R2).
 *          `cartridge_config` is read defensively — it used to be
 *          dereferenced unconditionally and threw on a body that omitted it.
 *
 * On top of P2, and because the function runs with the service key:
 *   - the caller must be signed in, and a farmer may only use their own fields
 *     (the field lookup is scoped by farmer_id for non-staff, so a message can
 *     never name another customer's field);
 *   - station_id and drone_id are re-derived from the fields, not taken from
 *     the body, and the drone must belong to that station;
 *   - scheduled_end is recomputed from scheduled_start + T_req;
 *   - orders carry `notes` stamped by booking-create, pinning them to a
 *     farmer, station, drone, field set and slot; the order is checked
 *     against them.
 *
 * Only the cartridge doses are taken as given — the farmer's own instruction to
 * the sprayer, carrying no money and no scheduling.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { assertFieldsVisibleTo, denied, getCaller, isStaff, json, serviceClient } from '../_shared/auth.ts'
import crypto from 'node:crypto'

const supabase = serviceClient()

const corsHeaders: Record<string, string> = {}

/** T_req, identical to booking-create / booking-slots. */
function calculateTReqMins(
  totalAcres: number,
  params: { minutes_per_acre: number; base_setup_time_mins: number; station_refill_time_mins: number; area_per_refill: number },
) {
  const areaPerRefill = params.area_per_refill || 10
  let nRefills = Math.floor(totalAcres / areaPerRefill)
  if (totalAcres % areaPerRefill <= 0.1) nRefills -= 1
  if (nRefills < 0) nRefills = 0

  const sprayTime = totalAcres * params.minutes_per_acre
  const setupTime = params.base_setup_time_mins
  const refillTime = nRefills * params.station_refill_time_mins
  return { totalMins: sprayTime + setupTime + refillTime, nRefills, sprayTime, refillTime, setupTime }
}

/** End time, identical to booking-create. */
function calculateEndTime(start: Date, tReqMins: number, dailyStart: string, dailyEnd: string): Date {
  const [sH, sM] = dailyStart.split(':').map(Number)
  const [eH, eM] = dailyEnd.split(':').map(Number)

  const current = new Date(start)
  let remainingMins = tReqMins

  while (remainingMins > 0) {
    const dayEnd = new Date(current)
    dayEnd.setHours(eH, eM, 0, 0)

    if (current >= dayEnd) {
      current.setDate(current.getDate() + 1)
      current.setHours(sH, sM, 0, 0)
      continue
    }

    const availableToday = (dayEnd.getTime() - current.getTime()) / 60000
    if (remainingMins <= availableToday) {
      return new Date(current.getTime() + remainingMins * 60000)
    }
    remainingMins -= availableToday
    current.setDate(current.getDate() + 1)
    current.setHours(sH, sM, 0, 0)
  }
  return current
}

type RazorpayOrder = {
  id: string
  amount: number
  amount_paid?: number
  currency: string
  status?: string
  receipt?: string | null
  notes?: Record<string, string> | null
}

async function fetchRazorpayOrder(orderId: string, keyId: string, keySecret: string): Promise<RazorpayOrder | null> {
  try {
    const res = await fetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`, {
      headers: { 'Authorization': `Basic ${btoa(`${keyId}:${keySecret}`)}` },
    })
    if (!res.ok) {
      console.error('razorpay order fetch failed with status', res.status)
      return null
    }
    return await res.json() as RazorpayOrder
  } catch (err) {
    console.error('razorpay order fetch threw:', err instanceof Error ? err.message : String(err))
    return null
  }
}

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders }
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ detail: 'Method not allowed' }) }

  const caller = await getCaller(event.headers['authorization'])
  if (!caller) return json(401, { detail: 'Sign in to complete payment' }, corsHeaders)
  if (!caller.isActive) return json(403, { detail: 'Account is inactive' }, corsHeaders)

  let bodyData: any
  try {
    bodyData = JSON.parse(event.body ?? '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Invalid JSON' }) }
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature, booking_details } = bodyData

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !booking_details) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'Missing required data' }) }
  }

  const bookedFieldIds: number[] = [...new Set((booking_details.field_ids ?? []).map(Number))]
    .filter((n) => Number.isFinite(n)) as number[]
  if (!bookedFieldIds.length) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'No fields in booking' }) }
  }

  // ── Ownership first (P3) ─────────────────────────────────────────────────
  // Checked before any Razorpay work: it is the cheapest question, it needs no
  // third party, and a farmer naming someone else's field must be refused
  // whether or not they also hold a valid signature.
  const ownership = await assertFieldsVisibleTo(supabase, caller, bookedFieldIds)
  if (ownership) return denied(ownership, corsHeaders)

  // 1. Fetch Razorpay credentials
  const { data: settings } = await supabase
    .from('system_settings')
    .select('key, value')
    .in('key', ['razorpay_key_id', 'razorpay_key_secret'])

  const secret = settings?.find((s) => s.key === 'razorpay_key_secret')?.value
  const keyId  = settings?.find((s) => s.key === 'razorpay_key_id')?.value
  if (!secret || !keyId) return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ detail: 'Razorpay config error' }) }

  // 2. Verify signature
  const hmacInput = razorpay_order_id + '|' + razorpay_payment_id
  const expectedSignature = crypto.createHmac('sha256', secret).update(hmacInput).digest('hex')

  if (expectedSignature !== razorpay_signature) {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Invalid payment signature' }) }
  }

  // ── P2(b) first half: has this receipt been used already? ────────────────
  // The unique index on payments.razorpay_payment_id is the guard that holds
  // under a race; this is the friendly answer for the ordinary case.
  const { data: seen } = await supabase
    .from('payments')
    .select('payment_id, booking_id')
    .eq('razorpay_payment_id', razorpay_payment_id)
    .maybeSingle()

  if (seen) {
    return {
      statusCode: 409,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        detail: 'This payment has already been used for a booking.',
        reason: 'payment_already_used',
        booking_id: seen.booking_id,
      }),
    }
  }

  // 3. Re-derive the job from the database. Nothing below reads a price, a
  //    schedule or an id out of `booking_details` and trusts it.
  //
  //    Ownership was settled above; the lookup is additionally scoped to the
  //    caller, so no message below can name another customer's field.
  let fieldQuery = supabase
    .from('fields')
    .select('field_id, field_name, farmer_id, area_acres, is_verified, station_id, coverage_status, nearest_station_id, distance_to_station_m')
    .in('field_id', bookedFieldIds)
  if (!isStaff(caller)) fieldQuery = fieldQuery.eq('farmer_id', caller.id)

  const { data: covFields } = await fieldQuery

  if (!covFields || covFields.length !== bookedFieldIds.length) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'One of the fields in this booking no longer exists. Payment was taken — please contact support.' }) }
  }

  // One booking belongs to one farmer. (For a farmer the scoping above already
  // guarantees this; it is staff who could otherwise mix two farmers' land.)
  const ownerIds = [...new Set(covFields.map((f) => String(f.farmer_id)))]
  if (ownerIds.length !== 1) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'These fields belong to more than one farmer and cannot share a booking.', reason: 'mixed_farmers' }) }
  }
  const farmerId = ownerIds[0]

  // 3b. Fields must still be verified — booking-create required it, and the
  //     price below is derived from verified acreage only.
  const unverified = covFields.filter((f) => f.is_verified !== true)
  if (unverified.length) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: `Field ${unverified.map((f) => f.field_id).join(', ')} is not verified, so this spray cannot be scheduled. Payment was taken — please contact support.` }) }
  }

  // 3c. Coverage re-check — the client is not the authority on which base
  //     station serves a field, and an admin may have narrowed a station while
  //     the farmer was on the Razorpay sheet. Checked before anything is
  //     written, so a field that lost coverage mid-payment never becomes a
  //     booking the drone cannot fly.
  const uncovered = covFields.filter((f) => f.coverage_status !== 'Covered' || !f.station_id)
  if (uncovered.length) {
    const f = uncovered[0]
    return {
      statusCode: 409,
      headers: corsHeaders,
      body: JSON.stringify({
        detail: `"${f.field_name ?? `Field #${f.field_id}`}" is no longer inside a base station's service area, so this spray cannot be scheduled. Payment was taken — please contact support for a refund.`,
        coverage_status: f.coverage_status,
        nearest_station: f.nearest_station_id,
        distance_m: f.distance_to_station_m,
      }),
    }
  }

  const bookedStationIds = [...new Set(covFields.map((f) => Number(f.station_id)))]
  if (bookedStationIds.length > 1) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'These fields are served by different base stations and cannot share one spray slot. Payment was taken — please contact support.', reason: 'mixed_stations' }) }
  }
  // The station is whatever the DB says serves these fields, not what the body
  // claims; the body is only checked for agreement.
  const stationId = bookedStationIds[0]
  if (booking_details.station_id !== undefined && Number(booking_details.station_id) !== stationId) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'These fields have moved to a different base station since the quote. Payment was taken — please contact support.', reason: 'station_mismatch', assigned_station_id: stationId }) }
  }

  const { data: stationCov } = await supabase
    .from('v_station_coverage')
    .select('station_id, status')
    .eq('station_id', stationId)
    .single()

  if (!stationCov || stationCov.status !== 'Active') {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: `The base station for these fields is ${stationCov?.status ?? 'unavailable'} and cannot take the job. Payment was taken — please contact support.` }) }
  }

  // 3d. The drone must be an active drone of that station.
  const { data: droneData } = await supabase
    .from('drones')
    .select('*, base_stations(*)')
    .eq('drone_id', booking_details.drone_id)
    .eq('status', 'Active')
    .maybeSingle()

  if (!droneData || Number(droneData.station_id) !== stationId) {
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'The drone for this booking is not available at that base station. Payment was taken — please contact support.', reason: 'drone_station_mismatch' }) }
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

  // 4. What this job actually costs and how long it actually takes — the
  //    server's own figures, from verified acreage x the station's price.
  const totalAcres = covFields.reduce((s, f) => s + Number(f.area_acres), 0)
  const { totalMins, nRefills } = calculateTReqMins(totalAcres, opParams)
  const serverCost = Math.round(totalAcres * opParams.price_per_acre * 100) / 100

  // ── P2(a): the Razorpay order is the record of what was paid for ─────────
  const order = await fetchRazorpayOrder(razorpay_order_id, keyId, secret)
  if (!order) {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Could not verify order', reason: 'order_lookup_failed' }) }
  }
  if (order.status !== 'paid') {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Order is not paid', reason: 'order_not_paid', order_status: order.status ?? null }) }
  }
  if (String(order.currency ?? 'INR') !== 'INR') {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Unexpected payment currency. Please contact support.', reason: 'currency_mismatch' }) }
  }

  // The amount actually captured must cover the server's own price.
  const serverPaise = Math.round(serverCost * 100)
  if (Number(order.amount) < serverPaise) {
    console.error(`amount short for order ${order.id}: paid ${order.amount} paise vs required ${serverPaise} paise`)
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ detail: 'Paid amount does not match the price of this booking.', reason: 'amount_mismatch' }),
    }
  }
  if (Number(order.amount) > serverPaise) {
    // Not a refusal — the farmer is not short-changing us — but somebody should
    // look at why the price moved between quote and payment.
    console.warn(`order ${order.id} paid ${order.amount} paise against a ${serverPaise} paise job`)
  }

  // Orders created by booking-create carry notes pinning them to a farmer,
  // station, drone, field set and slot. Orders made before this version (an
  // in-flight payment at cutover) have none; those fall back to the checks
  // above, which already re-derive everything but the slot.
  const notes = order.notes ?? null
  let startIso: string
  if (notes?.scheduled_start) {
    if (String(notes.farmer_id ?? farmerId) !== farmerId) {
      return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'This payment was made for a different account. Please contact support.', reason: 'order_farmer_mismatch' }) }
    }
    const orderFieldIds = String(notes.field_ids ?? '').split(',').filter(Boolean).map(Number).sort((a, b) => a - b).join(',')
    const askedFieldIds = [...bookedFieldIds].sort((a, b) => a - b).join(',')
    if (orderFieldIds && orderFieldIds !== askedFieldIds) {
      return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'This payment was made for a different set of fields. Nothing has been booked — please contact support.', reason: 'order_fields_mismatch' }) }
    }
    if (notes.station_id && Number(notes.station_id) !== stationId) {
      return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'This payment was made against a different base station. Please contact support.', reason: 'order_station_mismatch' }) }
    }
    if (notes.drone_id && Number(notes.drone_id) !== Number(droneData.drone_id)) {
      return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'This payment was made against a different drone. Please contact support.', reason: 'order_drone_mismatch' }) }
    }
    startIso = new Date(notes.scheduled_start).toISOString()
  } else {
    const parsed = new Date(booking_details.scheduled_start)
    if (isNaN(parsed.getTime())) {
      return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'Invalid scheduled_start' }) }
    }
    startIso = parsed.toISOString()
  }

  // The end time is ours to compute, never the client's to state.
  const endIso = calculateEndTime(new Date(startIso), totalMins, opParams.daily_start_time, opParams.daily_end_time).toISOString()

  // 5. Last-minute Conflict Check (to prevent double-booking), against the
  //    server's own window, and per drone rather than per station — see the
  //    same check in booking-create for why.
  const { data: conflicts } = await supabase
    .from('bookings')
    .select('booking_id, drone_id')
    .eq('station_id', stationId)
    .in('service_status', ['Pending', 'Confirmed', 'In_Progress', 'On_Hold'])
    .lt('scheduled_start', endIso)
    .gt('scheduled_end',   startIso)

  const blocking = (conflicts ?? []).filter(
    (c) => c.drone_id == null || Number(c.drone_id) === Number(droneData.drone_id),
  )

  if (blocking.length > 0) {
    // In a real high-scale system, we'd handle a refund here.
    // For now, we block the creation.
    return { statusCode: 409, headers: corsHeaders, body: JSON.stringify({ detail: 'Slot was taken during payment. Please contact support.' }) }
  }

  // 6. Perform the Inserts (Finally storing in the database)

  // A. Create main booking — every column from the server's own figures.
  const { data: booking, error: bErr } = await supabase
    .from('bookings')
    .insert({
      farmer_id:       farmerId,
      station_id:      stationId,
      drone_id:        Number(droneData.drone_id),
      service_status:  'Confirmed', // Since payment is already verified
      scheduled_start: startIso,
      scheduled_end:   endIso,
      total_cost:      serverCost,
      total_spray_time_mins: totalMins,
      refills_required: nRefills,
      notes: JSON.stringify({
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        verified_at: new Date().toISOString(),
      })
    })
    .select('booking_id, farmer_id')
    .single()

  if (bErr || !booking) {
    console.error('booking insert failed:', bErr?.message)
    return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ detail: bErr?.message ?? 'Creation failed' }) }
  }

  const bookingId = booking.booking_id

  // B. P2(b) second half: claim the payment id. The partial unique index
  //    `payments_razorpay_payment_id_key` is what actually stops two concurrent
  //    replays — if it refuses this row, the booking we just made is undone.
  const { error: payErr } = await supabase
    .from('payments')
    .insert({
      booking_id: bookingId,
      razorpay_order_id,
      razorpay_payment_id,
      transaction_id: razorpay_payment_id,
      amount: serverCost,
      status: 'Success',
    })

  if (payErr) {
    console.error('payment claim failed, rolling booking back:', payErr.message)
    await supabase.from('bookings').delete().eq('booking_id', bookingId)
    const duplicate = payErr.code === '23505' || /duplicate key/i.test(payErr.message ?? '')
    return {
      statusCode: duplicate ? 409 : 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(
        duplicate
          ? { detail: 'This payment has already been used for a booking.', reason: 'payment_already_used' }
          : { detail: 'Could not record the payment. Nothing has been booked — please contact support.' },
      ),
    }
  }

  // C. Create sub-records. P2(c): the results are checked. A failure here used
  //    to vanish into a bare Promise.all and the Payment_Hold ledger entry was
  //    simply lost.
  const fieldRows = bookedFieldIds.map((id: number, i: number) => ({
    booking_id: bookingId,
    field_id: id,
    spray_order: i + 1
  }))

  const cartridges = (booking_details.cartridge_config ?? {}) as Record<string, number>
  const dose = (n: number) => {
    const v = Number(cartridges[`cartridge_${n}_ml_per_acre`] ?? cartridges[`c${n}_ml_per_acre`] ?? 0)
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : 0
  }

  const results = await Promise.all([
    supabase.from('booking_fields').insert(fieldRows),
    supabase.from('job_configurations').insert({
      booking_id: bookingId,
      cartridge_1_ml_per_acre: dose(1),
      cartridge_2_ml_per_acre: dose(2),
      cartridge_3_ml_per_acre: dose(3),
      cartridge_4_ml_per_acre: dose(4),
      cartridge_5_ml_per_acre: dose(5),
    }),
    supabase.from('wallet_transactions').insert({
      farmer_id: farmerId,
      booking_id: bookingId,
      type: 'Payment_Hold',
      amount: -serverCost
    }),
  ])

  const failed = results.filter((r) => r.error)
  if (failed.length) {
    console.error('booking sub-records failed', failed.map((f) => f.error?.message))
    return {
      statusCode: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        detail: 'Booking was created but some records failed — contact support.',
        booking_id: bookingId,
      }),
    }
  }

  return {
    statusCode: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Booking completed', booking_id: bookingId }),
  }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
