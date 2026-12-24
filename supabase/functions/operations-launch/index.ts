/**
 * POST /functions/v1/operations-launch
 *
 * Starts a booking: creates one queued operation per field.
 * Operator or Admin only. Refused (409, reason launch_blocked) while
 * booking_launch_check() reports any problem.
 *
 * Body: { booking_id }
 *
 * This updates:
 *   bookings.service_status → In_Progress
 *   operations rows → one per booking_field (Queued)
 *   bookings.actual_start → now
 *
 * Supabase Realtime then tells the dashboards, and the base station picks the
 * queued work up.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { callerSeesStation, json, NOT_YOUR_STATION, requireOperator, serviceClient } from '../_shared/auth.ts'

const supabase = serviceClient()

const corsHeaders: Record<string, string> = { 'Content-Type': 'application/json' }

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ detail: 'Method not allowed' }) }
  }

  // Launching a mission is an operator's job. A farmer cannot start their own
  // spray, and an anonymous caller cannot start anybody's.
  const operator = await requireOperator(event.headers['authorization'])
  if (!operator) {
    return json(403, { detail: 'Forbidden — Operator or Admin only' }, corsHeaders)
  }

  let body: { booking_id: number }
  try {
    body = JSON.parse(event.body ?? '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Invalid JSON' }) }
  }

  const { booking_id } = body
  if (!booking_id) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'booking_id required' }) }
  }

  // 1. Fetch booking with fields
  const { data: booking, error: bookingErr } = await supabase
    .from('bookings')
    .select('booking_id, drone_id, station_id, service_status')
    .eq('booking_id', booking_id)
    .single()

  if (bookingErr || !booking) {
    return { statusCode: 404, headers: corsHeaders, body: JSON.stringify({ detail: 'Booking not found' }) }
  }
  if (!(await callerSeesStation(supabase, operator, booking.station_id))) {
    return json(403, { detail: NOT_YOUR_STATION, reason: 'not_your_station' }, corsHeaders)
  }

  // Every mismatch (chemical not loaded, time passed, station or drone
  // offline, ...) stops the launch. The Jobs page shows the problems and the
  // fixes: change chemical, new time, hold or cancel.
  const { data: check, error: checkErr } = await supabase.rpc('booking_launch_check', { p_booking_id: booking_id })
  if (checkErr || !check) {
    return json(500, { detail: 'Could not check the booking before launch. Please try again.' }, corsHeaders)
  }
  if (!check.ok) {
    const problems = (check.problems ?? []) as Array<{ message: string }>
    return json(409, {
      detail: `Cannot launch: ${problems.map((p) => p.message).join(' ')}`,
      reason: 'launch_blocked',
      problems,
    }, corsHeaders)
  }

  if (!['Confirmed', 'Pending'].includes(booking.service_status)) {
    return {
      statusCode: 409,
      headers: corsHeaders,
      body: JSON.stringify({ detail: `Cannot launch booking in status: ${booking.service_status}` }),
    }
  }

  // 2. Fetch booking fields with spray order
  const { data: bookingFields } = await supabase
    .from('booking_fields')
    .select('field_id, spray_order')
    .eq('booking_id', booking_id)
    .order('spray_order', { ascending: true })

  if (!bookingFields?.length) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'No fields in booking' }) }
  }

  // 3. Create operation rows (one per field, all Queued)
  const operationRows = bookingFields.map((bf) => ({
    booking_id:   booking_id,
    field_id:     bf.field_id,
    drone_id:     booking.drone_id,
    station_id:   booking.station_id,
    status:       'Queued',
    current_phase:'Idle',
    spray_order:  bf.spray_order,
    scheduled_at: new Date().toISOString(),
  }))

  // 4. Claim the booking first: the status filter means a second click (or a
  // second operator) cannot queue the same fields twice.
  const { data: claimed, error: claimErr } = await supabase
    .from('bookings')
    .update({ service_status: 'In_Progress', actual_start: new Date().toISOString() })
    .eq('booking_id', booking_id)
    .in('service_status', ['Confirmed', 'Pending'])
    .select('booking_id')
  if (claimErr) return json(500, { detail: claimErr.message }, corsHeaders)
  if (!claimed?.length) {
    return json(409, { detail: 'This booking was just launched or changed by someone else. Refresh the page.' }, corsHeaders)
  }

  const { error: opErr } = await supabase.from('operations').insert(operationRows)
  if (opErr) {
    // Put the booking back so it can be launched again.
    await supabase.from('bookings')
      .update({ service_status: booking.service_status, actual_start: null })
      .eq('booking_id', booking_id)
    return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ detail: opErr.message }) }
  }

  console.log(`operator ${operator.id} launched booking ${booking_id}`)

  return {
    statusCode: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message:         'Operations queued',
      booking_id,
      operations_count: operationRows.length,
    }),
  }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
