/**
 * POST /functions/v1/admin-users
 *
 * Admin-only endpoint for operator / admin account management.
 * Body: { action, ...payload }
 *
 * action = 'create'  → create operator account (trigger handles accounts + operators rows)
 * action = 'update'  → update operator profile / station assignment
 *
 * Stations: `station_ids: number[]` assigns one operator to many base
 * stations (table operator_stations). The operator then sees and acts on only
 * those stations. `assigned_base_station_id` (one station) still works and
 * keeps the first station for older pages.
 * action = 'delete'  → delete user (removes auth + DB rows via cascade)
 * action = 'toggle'  → toggle is_active on accounts row
 *
 * Admin only, and the account must be active.
 *
 * `create` already sets BOTH user_metadata.role and app_metadata.role, so it
 * stays correct under the `security_block_self_assigned_roles_at_signup`
 * migration, where handle_new_user() reads the role from app_metadata only.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { requireAdmin, serviceClient } from '../_shared/auth.ts'

const corsHeaders: Record<string, string> = { 'Content-Type': 'application/json' }

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders, body: '' }
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ error: 'Method not allowed' }) }
  }

  const admin = await requireAdmin(event.headers['authorization'])
  if (!admin) {
    return { statusCode: 403, headers: corsHeaders, body: JSON.stringify({
      error: 'Only an admin can do this. If you signed in to another account in a different tab, sign in again as admin.' }) }
  }
  const adminId = admin.id

  let body: Record<string, unknown>
  try {
    body = JSON.parse(event.body || '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'Invalid JSON body' }) }
  }

  const supabase = serviceClient()
  const { action } = body

  /** The stations asked for: `station_ids`, or the older single `assigned_base_station_id`. */
  const wantedStations = (): number[] | undefined => {
    if (Array.isArray(body.station_ids)) {
      return [...new Set((body.station_ids as unknown[]).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
    }
    if (body.assigned_base_station_id !== undefined) {
      const n = Number(body.assigned_base_station_id)
      return Number.isSafeInteger(n) && n > 0 ? [n] : []
    }
    return undefined
  }

  /** Replace the operator's stations. Returns an error text, or null. */
  const setStations = async (operatorId: string, ids: number[]): Promise<string | null> => {
    const { error: delErr } = await supabase.from('operator_stations').delete().eq('operator_id', operatorId)
    if (delErr) return delErr.message
    if (ids.length) {
      const { error: insErr } = await supabase.from('operator_stations')
        .insert(ids.map((station_id) => ({ operator_id: operatorId, station_id })))
      if (insErr) return insErr.message
    }
    const { error: opErr } = await supabase.from('operators')
      .update({ assigned_base_station_id: ids[0] ?? null }).eq('operator_id', operatorId)
    return opErr ? opErr.message : null
  }

  // ── CREATE OPERATOR ────────────────────────────────────────────────────────
  if (action === 'create') {
    const { email, password, username, full_name, mobile_number, address, assigned_base_station_id } = body as {
      email: string; password: string; username: string; full_name: string
      mobile_number: string; address?: string; assigned_base_station_id?: number | null
    }

    if (!email || !password || !username || !full_name || !mobile_number) {
      return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'Missing required fields' }) }
    }

    // Pass metadata so the handle_new_user trigger creates accounts + operators rows correctly
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        username,
        role: 'Operator',
        full_name,
        mobile_number,
      },
      app_metadata: {
        role: 'Operator'
      }
    })
    if (authErr) {
      console.error('createUser error:', authErr.message)
      return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: authErr.message }) }
    }

    const userId = authData.user.id

    // Trigger created accounts + operators rows. Update address and station if provided.
    void assigned_base_station_id
    const stations = wantedStations()
    if (stations !== undefined) {
      const err = await setStations(userId, stations)
      if (err) console.error('Failed to set operator stations:', err)
    }
    if (address) {
      const patch: Record<string, unknown> = { address }

      const { error: updateErr } = await supabase
        .from('operators')
        .update(patch)
        .eq('operator_id', userId)

      if (updateErr) {
        // Non-fatal — log but don't fail the whole operation
        console.error('Failed to update operator extras:', updateErr.message)
      }
    }

    console.log(`admin ${adminId} created operator ${userId}`)
    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true, id: userId }) }
  }

  // ── UPDATE OPERATOR ────────────────────────────────────────────────────────
  if (action === 'update') {
    const { id, full_name, mobile_number, email, address, assigned_base_station_id, password } = body as {
      id: string; full_name?: string; mobile_number?: string
      email?: string | null; address?: string | null; assigned_base_station_id?: number | null
      password?: string
    }
    if (!id) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'id required' }) }

    // 1. Update Auth password if provided
    if (password && password.length >= 8) {
      const { error: authErr } = await supabase.auth.admin.updateUserById(id, { password })
      if (authErr) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: `Auth Error: ${authErr.message}` }) }
    }

    const patch: Record<string, unknown> = {}
    if (full_name     !== undefined) patch.full_name = full_name
    if (mobile_number !== undefined) patch.mobile_number = mobile_number
    if (email         !== undefined) patch.email = email || null
    if (address       !== undefined) patch.address = address || null
    void assigned_base_station_id

    if (Object.keys(patch).length) {
      const { error } = await supabase.from('operators').update(patch).eq('operator_id', id)
      if (error) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: error.message }) }
    }
    const stations = wantedStations()
    if (stations !== undefined) {
      const err = await setStations(id, stations)
      if (err) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: err }) }
    }

    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true }) }
  }

  // ── DELETE USER ────────────────────────────────────────────────────────────
  if (action === 'delete') {
    const { id } = body as { id: string }
    if (!id) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'id required' }) }

    // Deleting auth user cascades to accounts → operators/farmers (DB cascade)
    const { error } = await supabase.auth.admin.deleteUser(id)
    if (error) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: error.message }) }

    console.log(`admin ${adminId} deleted user ${id}`)
    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true }) }
  }

  // ── TOGGLE ACTIVE ──────────────────────────────────────────────────────────
  if (action === 'toggle') {
    const { id, is_active } = body as { id: string; is_active: boolean }
    if (!id || is_active === undefined) {
      return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'id and is_active required' }) }
    }

    const { error } = await supabase
      .from('accounts')
      .update({ is_active: !is_active })
      .eq('account_id', id)
    if (error) return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: error.message }) }

    return { statusCode: 200, headers: corsHeaders, body: JSON.stringify({ success: true }) }
  }

  return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'Unknown action' }) }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
