/**
 * POST /functions/v1/operator-actions
 *
 * Operator service-role endpoint for field verification and booking state changes.
 *
 * Actions:
 *   verify_field     → set fields.is_verified = true
 *   confirm_booking  → Pending booking becomes Confirmed, if it can still be flown
 *   complete_booking → set bookings.service_status = 'Completed', actual_end = now
 *   abort_booking    → set bookings.service_status = 'Cancelled', operations status = 'Failed'
 *
 * Operator or Admin only, and the account must be active.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { callerSeesStation, json, NOT_YOUR_STATION, requireOperator, serviceClient } from '../_shared/auth.ts'
import { fieldsOutOfRange } from '../_shared/booking.ts'

const corsHeaders: Record<string, string> = { 'Content-Type': 'application/json' }

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders, body: '' }
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ error: 'Method not allowed' }) }
  }

  const operator = await requireOperator(event.headers['authorization'])
  if (!operator) {
    return json(403, { error: 'Forbidden — Operator only' }, corsHeaders)
  }
  const operatorId = operator.id

  let body: Record<string, unknown>
  try {
    body = JSON.parse(event.body || '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'Invalid JSON body' }) }
  }

  const supabase = serviceClient()
  const { action } = body

  // An operator acts only on the base stations assigned to them.
  if (['confirm_booking', 'complete_booking', 'abort_booking'].includes(String(action))) {
    const { data: bk } = await supabase.from('bookings').select('station_id')
      .eq('booking_id', Number(body.booking_id)).maybeSingle()
    if (bk && !(await callerSeesStation(supabase, operator, bk.station_id))) {
      return json(403, { error: NOT_YOUR_STATION, reason: 'not_your_station' })
    }
  }
  if (action === 'verify_field') {
    const { data: f } = await supabase.from('fields').select('station_id, nearest_station_id')
      .eq('field_id', Number(body.field_id)).maybeSingle()
    const target = body.station_id != null ? Number(body.station_id) : (f?.station_id ?? f?.nearest_station_id ?? null)
    const current = f?.station_id ?? f?.nearest_station_id ?? null
    if (!(await callerSeesStation(supabase, operator, target)) ||
        (current != null && !(await callerSeesStation(supabase, operator, current)))) {
      return json(403, { error: NOT_YOUR_STATION, reason: 'not_your_station' })
    }
  }

  // ── VERIFY FIELD ──────────────────────────────────────────────────────────
  if (action === 'verify_field') {
    const {
      field_id,
      station_id,
      base_to_field_file_path,
      field_to_base_file_path,
      mission_file_path,
      exclusion_file_path
    } = body as {
      field_id: number;
      station_id?: number;
      base_to_field_file_path?: string;
      field_to_base_file_path?: string;
      mission_file_path?: string;
      exclusion_file_path?: string;
    }

    if (!field_id) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'field_id required' }) }

    const updateData: any = {
      is_verified: true,
      verification_date: new Date().toISOString(),
    }

    if (station_id) updateData.station_id = station_id
    if (base_to_field_file_path) updateData.base_to_field_file_path = base_to_field_file_path
    if (field_to_base_file_path) updateData.field_to_base_file_path = field_to_base_file_path
    if (mission_file_path) updateData.mission_file_path = mission_file_path
    if (exclusion_file_path) updateData.exclusion_file_path = exclusion_file_path

    const { error } = await supabase
      .from('fields')
      .update(updateData)
      .eq('field_id', field_id)

    if (error) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: error.message }) }
    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true }) }
  }

  // ── CONFIRM BOOKING ───────────────────────────────────────────────────────
  if (action === 'confirm_booking') {
    const bookingId = Number(body.booking_id)
    if (!Number.isSafeInteger(bookingId) || bookingId <= 0) return json(400, { error: 'booking_id required' })

    const { data: b } = await supabase
      .from('bookings')
      .select('booking_id, station_id, drone_id, service_status, scheduled_start, scheduled_end, booking_fields(field_id, fields(field_name, is_verified, coverage_status, station_id))')
      .eq('booking_id', bookingId)
      .maybeSingle()
    if (!b) return json(404, { error: 'Booking not found' })
    if (b.service_status === 'Confirmed') return json(200, { success: true, already: true })
    if (b.service_status !== 'Pending') return json(409, { error: `Only a pending booking can be confirmed. This one is ${b.service_status}.` })
    if (!b.station_id || !b.drone_id) return json(409, { error: 'Assign a base station and a drone first.' })
    if (!b.scheduled_end || new Date(b.scheduled_end).getTime() < Date.now()) {
      return json(409, { error: 'The booked time has passed. Give it a new time first.' })
    }

    const rows = (b.booking_fields ?? []) as any[]
    if (!rows.length) return json(409, { error: 'This booking has no fields.' })
    const bad = rows.find((r) => !r.fields?.is_verified || r.fields.coverage_status !== 'Covered' || Number(r.fields.station_id) !== Number(b.station_id))
    if (bad) return json(409, { error: `"${bad.fields?.field_name ?? `Field #${bad.field_id}`}" is not verified, or is not served by this base station.` })
    const far = await fieldsOutOfRange(supabase, rows.map((r) => Number(r.field_id)))
    if (!far) return json(500, { error: 'Could not check the distance to the base station. Please try again.' })
    if (far.length) return json(409, { error: `Field #${far[0].field_id} is too far from the base station for a drone to reach.` })

    const { data: clashes, error: clashErr } = await supabase
      .from('bookings').select('booking_id')
      .eq('drone_id', b.drone_id).neq('booking_id', bookingId)
      .in('service_status', ['Confirmed', 'In_Progress', 'On_Hold'])
      .lt('scheduled_start', b.scheduled_end).gt('scheduled_end', b.scheduled_start)
    if (clashErr) return json(500, { error: 'Could not check the drone calendar. Please try again.' })
    if (clashes.length) return json(409, { error: `The drone is already booked at that time (booking #${clashes[0].booking_id}).` })

    // The status filter makes two operators pressing the button at once safe.
    const { data: done, error } = await supabase
      .from('bookings').update({ service_status: 'Confirmed' })
      .eq('booking_id', bookingId).eq('service_status', 'Pending').select('booking_id')
    if (error) return json(400, { error: error.message })
    if (!done.length) return json(409, { error: 'This booking was just changed by someone else. Refresh and try again.' })
    return json(200, { success: true })
  }

  // ── COMPLETE BOOKING ──────────────────────────────────────────────────────
  if (action === 'complete_booking') {
    const { booking_id } = body as { booking_id: number }
    if (!booking_id) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'booking_id required' }) }

    const { error } = await supabase
      .from('bookings')
      .update({
        service_status: 'Completed',
        actual_end: new Date().toISOString(),
      })
      .eq('booking_id', booking_id)

    if (error) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: error.message }) }
    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true }) }
  }

  // ── ABORT BOOKING ─────────────────────────────────────────────────────────
  if (action === 'abort_booking') {
    const { booking_id } = body as { booking_id: number }
    if (!booking_id) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'booking_id required' }) }

    // Mark all active operations as Failed
    await supabase
      .from('operations')
      .update({ status: 'Failed', notes: 'Aborted by operator' })
      .eq('booking_id', booking_id)
      .in('status', ['Pending', 'Queued', 'In_Progress', 'Paused_Refill'])

    const { error } = await supabase
      .from('bookings')
      .update({
        service_status: 'Cancelled',
        actual_end: new Date().toISOString(),
      })
      .eq('booking_id', booking_id)

    if (error) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: error.message }) }
    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true }) }
  }

  console.warn(`operator ${operatorId} asked for unknown action: ${String(action)}`)
  return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: `Unknown action: ${action}` }) }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
