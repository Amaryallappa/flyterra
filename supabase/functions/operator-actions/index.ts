/**
 * POST /functions/v1/operator-actions
 * (was POST /api/operator-actions → netlify/functions/operator-actions.ts)
 *
 * Operator service-role endpoint for field verification and booking state changes.
 *
 * Actions:
 *   verify_field     → set fields.is_verified = true
 *   complete_booking → set bookings.service_status = 'Completed', actual_end = now
 *   abort_booking    → set bookings.service_status = 'Cancelled', operations status = 'Failed'
 *
 * Ported from Netlify unchanged except for the Edge wrapper,
 * SUPABASE_SERVICE_ROLE_KEY, origin-restricted CORS, and the role check moving
 * to the shared `requireOperator` (which additionally refuses a deactivated
 * account). The operator/admin gate this function already had is kept.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { json, requireOperator, serviceClient } from '../_shared/auth.ts'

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
