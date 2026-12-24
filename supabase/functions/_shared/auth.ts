/**
 * Who is calling, and may they touch this row?
 *
 * Every function here runs with SUPABASE_SERVICE_ROLE_KEY, which bypasses
 * row-level security, so RLS protects nothing inside these handlers. Two
 * separate things therefore have to be checked, and `verify_jwt: true` only
 * covers the first:
 *
 *   1. Is the caller signed in?          ← the platform checks this (verify_jwt)
 *   2. Is the caller allowed this row?   ← only this file checks this
 *
 * Point 2 splits in two again: the caller's *role* (`requireAdmin`,
 * `requireOperator`) and the *ownership* of the specific ids in the request
 * (`assertFieldsVisibleTo`, `assertBookingVisibleTo`). A signed-in farmer
 * passing someone else's field_id is an authenticated caller with a valid JWT,
 * so only the ownership checks stop them.
 *
 * Note on `verify_jwt: true`: the anon key is itself a valid JWT, so passing
 * the gateway does not even prove there is a user behind the call. Everything
 * below works from `auth.getUser(token)`, which does.
 */
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'

export type Role = 'Farmer' | 'Operator' | 'Admin'

export type Caller = {
  id: string
  role: Role
  isActive: boolean
}

/** Service-role client. The key is injected by the platform — it is never
 *  copied into an environment file, which is the point of the move. */
export function serviceClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

/** Reads with the signed-in person's own access, not the server's. */
export function callerClient(authHeader: string | null | undefined) {
  return createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: authHeader ?? '' } },
  })
}

/** Anon client, for the sign-in path only. */
export function anonClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )
}

export function bearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
  return m ? m[1].trim() : null
}

/**
 * Resolve the caller from their bearer token: who they are *and* what role the
 * database says they have. The role is never read from the token's claims or
 * from the request body — always from `accounts` with the service client.
 */
export async function getCaller(authHeader: string | undefined): Promise<Caller | null> {
  const token = bearerToken(authHeader)
  if (!token) return null

  const supabase = serviceClient()
  const { data: { user }, error } = await supabase.auth.getUser(token)
  if (error || !user) return null

  const { data } = await supabase
    .from('accounts')
    .select('role, is_active')
    .eq('account_id', user.id)
    .single()

  if (!data?.role) return null
  return { id: user.id, role: data.role as Role, isActive: data.is_active !== false }
}

/** True for Operator and Admin — the people who act on other people's jobs. */
export function isStaff(caller: Caller | null): boolean {
  return caller?.role === 'Operator' || caller?.role === 'Admin'
}

async function requireRole(authHeader: string | undefined, roles: Role[]): Promise<Caller | null> {
  const caller = await getCaller(authHeader)
  if (!caller || !caller.isActive) return null
  return roles.includes(caller.role) ? caller : null
}

/** Operator or Admin, and the account must still be active. */
export function requireOperator(authHeader: string | undefined): Promise<Caller | null> {
  return requireRole(authHeader, ['Operator', 'Admin'])
}

/** Admin, and the account must still be active. */
export function requireAdmin(authHeader: string | undefined): Promise<Caller | null> {
  return requireRole(authHeader, ['Admin'])
}

/**
 * The caller is the subject themselves, or staff acting on the subject.
 * Use wherever the request body names a user id (farmer_id, operator_id, the
 * `id` of an account) that is not necessarily the caller's own.
 */
export async function requireSelfOrStaff(
  authHeader: string | undefined,
  subjectId: string | null | undefined,
): Promise<Caller | null> {
  const caller = await getCaller(authHeader)
  if (!caller || !caller.isActive) return null
  if (isStaff(caller)) return caller
  if (subjectId && String(subjectId) === caller.id) return caller
  return null
}

// ── Ownership ────────────────────────────────────────────────────────────────

export type Denial = { statusCode: number; payload: Record<string, unknown> }

/**
 * Every one of `fieldIds` must belong to the caller, unless they are staff.
 * Returns null when the caller may proceed, or the refusal to send back.
 *
 * A field id that does not exist is reported as "not yours" rather than
 * "missing", so the endpoint cannot be used to enumerate which field ids are
 * real. The handlers' own 404s still fire for the caller's own fields.
 */
export async function assertFieldsVisibleTo(
  supabase: SupabaseClient,
  caller: Caller,
  fieldIds: number[],
): Promise<Denial | null> {
  if (isStaff(caller)) return null
  if (!fieldIds.length) return null

  const { data, error } = await supabase
    .from('fields')
    .select('field_id, farmer_id')
    .in('field_id', fieldIds)

  if (error) return { statusCode: 500, payload: { detail: 'Could not check field ownership' } }

  const mine = new Set(
    (data ?? []).filter((f) => String(f.farmer_id) === caller.id).map((f) => Number(f.field_id)),
  )
  const notMine = fieldIds.filter((id) => !mine.has(Number(id)))

  if (notMine.length) {
    return {
      statusCode: 403,
      payload: {
        detail: `Field${notMine.length > 1 ? 's' : ''} ${notMine.join(', ')} ${notMine.length > 1 ? 'do' : 'does'} not belong to you.`,
        reason: 'not_your_field',
      },
    }
  }
  return null
}

/** The booking must belong to the caller, unless they are staff. */
export async function assertBookingVisibleTo(
  supabase: SupabaseClient,
  caller: Caller,
  bookingId: number,
): Promise<Denial | null> {
  if (isStaff(caller)) return null

  const { data, error } = await supabase
    .from('bookings')
    .select('booking_id, farmer_id')
    .eq('booking_id', bookingId)
    .maybeSingle()

  if (error) return { statusCode: 500, payload: { detail: 'Could not check booking ownership' } }
  if (!data || String(data.farmer_id) !== caller.id) {
    return { statusCode: 403, payload: { detail: 'This booking does not belong to you.', reason: 'not_your_booking' } }
  }
  return null
}

// ── Stations an operator works at ─────────────────────────────────────────────

/**
 * True when the caller may act on this base station: an admin, a device
 * login, or an operator assigned to it (table operator_stations).
 * These functions run with the service key, which RLS does not limit, so the
 * check has to be made here.
 */
export async function callerSeesStation(
  supabase: SupabaseClient,
  caller: Caller,
  stationId: number | null | undefined,
): Promise<boolean> {
  if (caller.role === 'Admin') return true
  const { data: acc } = await supabase.from('accounts').select('is_device').eq('account_id', caller.id).maybeSingle()
  if (acc?.is_device) return true
  if (stationId == null) return false
  const { data } = await supabase.from('operator_stations').select('station_id')
    .eq('operator_id', caller.id).eq('station_id', stationId).maybeSingle()
  return !!data
}

export const NOT_YOUR_STATION = 'This is not one of your base stations. Ask an admin to assign it to you.'

// ── Small response helpers ───────────────────────────────────────────────────

export const json = (statusCode: number, payload: unknown, headers: Record<string, string> = {}) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(payload),
})

export const denied = (d: Denial, headers: Record<string, string> = {}) => json(d.statusCode, d.payload, headers)
