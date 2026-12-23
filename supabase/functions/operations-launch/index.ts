/**
 * POST /functions/v1/operations-launch
 * (was POST /api/operations-launch → netlify/functions/operations-launch.ts)
 *
 * Confirms a booking and creates operation rows for each field.
 * Called by the operator when they are ready to start the mission.
 *
 * Body: { booking_id }
 *
 * This updates:
 *   bookings.service_status → In_Progress
 *   operations rows → one per booking_field (Queued)
 *   bookings.actual_start → now
 *
 * Supabase Realtime then notifies:
 *   - Web dashboards (operations table subscription)
 *   - Base station (polls GET /rest/v1/operations?station_id=eq.X&status=eq.Queued)
 *
 * WHAT CHANGED FROM THE NETLIFY VERSION
 * This endpoint had no authentication of any kind. Anyone who knew the URL
 * could launch any booking's operations — send a drone out, flip a stranger's
 * booking to In_Progress — by POSTing a booking_id. It is now operator-or-admin
 * only (checked in code, on top of verify_jwt at the gateway), and it answers
 * CORS from our origins only.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { json, requireOperator, serviceClient } from '../_shared/auth.ts'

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

  const { error: opErr } = await supabase.from('operations').insert(operationRows)
  if (opErr) {
    return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ detail: opErr.message }) }
  }

  // 4. Update booking status → In_Progress + set actual_start
  await supabase
    .from('bookings')
    .update({ service_status: 'In_Progress', actual_start: new Date().toISOString() })
    .eq('booking_id', booking_id)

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
