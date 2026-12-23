/**
 * POST /api/coverage-admin
 * Admin-only control over what each base station is willing to serve.
 *
 * Actions:
 *   set_capacity    → base_stations.service_capacity_acres / coverage_radius_m /
 *                     accepts_new_fields, then adopt any previously-uncovered
 *                     field the new, wider disc now reaches and tell those
 *                     farmers about it (notifications, kind 'Coverage_Opened').
 *   reassign_field  → re-run the automatic rule for one field, or pin it to a
 *                     station by hand (station_id null = re-run the rule).
 *
 * Runs with SUPABASE_SERVICE_KEY, which bypasses row-level security, so the
 * caller's role is checked here before anything is touched.
 */
import type { Handler } from '@netlify/functions'
import { createClient } from '@supabase/supabase-js'

function serviceClient() {
  return createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
}

const json = (statusCode: number, payload: unknown) => ({
  statusCode,
  headers: corsHeaders,
  body: JSON.stringify(payload),
})

/** Verify the caller is an authenticated, active Admin. Returns their id. */
async function requireAdmin(authHeader: string | undefined): Promise<string | null> {
  if (!authHeader?.startsWith('Bearer ')) return null
  const token = authHeader.slice(7)
  const supabase = serviceClient()
  const { data: { user }, error } = await supabase.auth.getUser(token)
  if (error || !user) return null
  const { data } = await supabase
    .from('accounts')
    .select('role, is_active')
    .eq('account_id', user.id)
    .single()
  return data?.role === 'Admin' && data?.is_active ? user.id : null
}

export const handler: Handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders, body: '' }
  if (event.httpMethod !== 'POST') return json(405, { detail: 'Method not allowed' })

  const adminId = await requireAdmin(event.headers['authorization'])
  if (!adminId) return json(403, { detail: 'Forbidden — Admin only' })

  let body: Record<string, unknown>
  try {
    body = JSON.parse(event.body || '{}')
  } catch {
    return json(400, { detail: 'Invalid JSON body' })
  }

  const supabase = serviceClient()
  const { action } = body

  // ── SET CAPACITY ──────────────────────────────────────────────────────────
  if (action === 'set_capacity') {
    const {
      station_id,
      service_capacity_acres,
      coverage_radius_m,
      accepts_new_fields,
    } = body as {
      station_id?: number
      service_capacity_acres?: number
      coverage_radius_m?: number | null
      accepts_new_fields?: boolean
    }

    if (!station_id) return json(422, { detail: 'station_id required' })

    const { data: before, error: beforeErr } = await supabase
      .from('base_stations')
      .select('station_id, service_capacity_acres, coverage_radius_m, accepts_new_fields')
      .eq('station_id', station_id)
      .single()

    if (beforeErr || !before) return json(404, { detail: 'Base station not found' })

    const patch: Record<string, unknown> = {}

    if (service_capacity_acres !== undefined) {
      const acres = Number(service_capacity_acres)
      if (!Number.isFinite(acres) || acres <= 0) {
        return json(422, { detail: 'service_capacity_acres must be a positive number of acres' })
      }
      patch.service_capacity_acres = acres
    }

    // null is meaningful here — it clears a manual override and goes back to the
    // radius derived from the capacity — so test for the key, not for falsiness.
    if ('coverage_radius_m' in body) {
      if (coverage_radius_m === null) {
        patch.coverage_radius_m = null
      } else {
        const r = Number(coverage_radius_m)
        if (!Number.isFinite(r) || r <= 0) {
          return json(422, { detail: 'coverage_radius_m must be a positive distance in metres, or null to clear the override' })
        }
        patch.coverage_radius_m = r
      }
    }

    if (accepts_new_fields !== undefined) patch.accepts_new_fields = !!accepts_new_fields

    if (!Object.keys(patch).length) return json(422, { detail: 'Nothing to change' })

    const { error: updErr } = await supabase
      .from('base_stations')
      .update(patch)
      .eq('station_id', station_id)

    if (updErr) return json(500, { detail: updErr.message })

    // Only a *wider* station can adopt new fields, and narrowing must never
    // silently strand fields that are already assigned and possibly booked —
    // so the resync runs on widening only, and is reported to the admin.
    const widened =
      (patch.service_capacity_acres !== undefined
        && Number(patch.service_capacity_acres) > Number(before.service_capacity_acres))
      || ('coverage_radius_m' in patch
        && Number(patch.coverage_radius_m ?? 0) > Number(before.coverage_radius_m ?? 0))
      || (patch.accepts_new_fields === true && before.accepts_new_fields === false)

    let picked: {
      picked_up_fields: unknown[]
      picked_up_count: number
      farmers_notified: number
    } = { picked_up_fields: [], picked_up_count: 0, farmers_notified: 0 }

    if (widened) {
      const { data: resync, error: resyncErr } = await supabase
        .rpc('coverage_resync_uncovered', { p_station_id: station_id })
      if (resyncErr) return json(500, { detail: `Capacity saved, but re-checking uncovered fields failed: ${resyncErr.message}` })
      picked = resync as typeof picked
    }

    const [{ data: after }, { data: row }] = await Promise.all([
      supabase.from('v_station_coverage').select('*').eq('station_id', station_id).single(),
      supabase.from('base_stations')
        .select('service_capacity_acres, coverage_radius_m, accepts_new_fields')
        .eq('station_id', station_id).single(),
    ])

    return json(200, {
      station_id,
      service_capacity_acres: Number(row?.service_capacity_acres ?? before.service_capacity_acres),
      coverage_radius_m: row?.coverage_radius_m == null ? null : Number(row.coverage_radius_m),
      accepts_new_fields: row?.accepts_new_fields ?? before.accepts_new_fields,
      radius_m: Number(after?.radius_m ?? 0),
      diameter_m: Number(after?.diameter_m ?? 0),
      assigned_acres: Number(after?.assigned_acres ?? 0),
      remaining_acres: Number(after?.remaining_acres ?? 0),
      ...picked,
    })
  }

  // ── REASSIGN FIELD ────────────────────────────────────────────────────────
  if (action === 'reassign_field') {
    const { field_id, station_id } = body as { field_id?: number; station_id?: number | null }
    if (!field_id) return json(422, { detail: 'field_id required' })

    const { data, error } = await supabase.rpc('coverage_reassign_field', {
      p_field_id: field_id,
      p_station_id: station_id ?? null,
    })

    if (error) return json(500, { detail: error.message })

    const result = data as Record<string, unknown>
    if (result?.error === 'field_not_found') return json(404, { detail: 'Field not found' })
    if (result?.error === 'station_not_found') return json(404, { detail: 'Base station not found' })

    return json(200, result)
  }

  return json(400, { detail: `Unknown action: ${String(action)}` })
}
