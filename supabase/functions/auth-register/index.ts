/**
 * POST /functions/v1/auth-register     [verify_jwt: false — public by design]
 * (was POST /api/auth-register → netlify/functions/auth-register.ts)
 *
 * Self-service sign-up. Creates a Supabase Auth user; handle_new_user() creates
 * the `accounts` and `farmers` rows from app_metadata.
 *
 * Body: { email, password, username, full_name, mobile_number, address? }
 *
 * PRIVILEGE ESCALATION THIS FIXES — finding C6 / patch P4 of
 * docs/SECURITY_AUDIT.md.
 *
 * On Netlify this endpoint took `role: 'Farmer' | 'Operator'` from the request
 * body of an *unauthenticated* caller and created the user with the service
 * key. Anyone who could reach the URL could mint themselves an Operator
 * account — and operator-actions, operations-launch and the operator dashboards
 * all trust `accounts.role === 'Operator'`. So a stranger could verify fields,
 * complete and abort other people's bookings, and launch drone missions.
 *
 * The role parameter is gone. It is not read, not validated, not forwarded:
 * this endpoint creates Farmers and nothing else, with `app_metadata.role`
 * hardcoded — the only source handle_new_user() trusts since migration
 * `security_block_self_assigned_roles_at_signup`, and one a client cannot set.
 * A body that still carries `role: 'Admin'` is ignored, not refused, so an old
 * client keeps working and gets a Farmer.
 *
 * Operators and admins are created only through admin-users, which requires an
 * Admin caller and sets app_metadata.role itself.
 *
 * ALSO FIXED: the Netlify version `insert`ed into `accounts` after
 * handle_new_user() had already inserted the same row, so every call hit a
 * duplicate-key error, rolled the auth user back and answered 500 — the
 * endpoint could not create anybody. Those duplicate inserts are gone; the
 * trigger owns both rows. What remains is a check that the trigger really did
 * its work, with the rollback kept around that.
 *
 * Why verify_jwt must stay false: a farmer signing themselves up has no JWT.
 * Note the live UI signs up through /register; this is kept for the older flow.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { serviceClient } from '../_shared/auth.ts'

const supabase = serviceClient()

const corsHeaders: Record<string, string> = { 'Content-Type': 'application/json' }

const json = (statusCode: number, payload: unknown) => ({
  statusCode,
  headers: corsHeaders,
  body: JSON.stringify(payload),
})

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders, body: '' }
  if (event.httpMethod !== 'POST') {
    return json(405, { detail: 'Method not allowed' })
  }

  let body: {
    email: string
    password: string
    username: string
    full_name: string
    mobile_number: string
    address?: string
  }

  try {
    body = JSON.parse(event.body ?? '{}')
  } catch {
    return json(400, { detail: 'Invalid JSON' })
  }

  // No `role` here, deliberately. Whatever the body says about a role is not
  // read at all.
  const { email, password, username, full_name, mobile_number, address } = body

  if (!email || !password || !username || !full_name || !mobile_number) {
    return json(422, { detail: 'Missing required fields' })
  }

  // 1. Create Supabase Auth user.
  //    app_metadata.role is the trusted source handle_new_user() reads, and is
  //    hardcoded: self-service sign-up creates Farmers only.
  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,            // auto-confirm so user can log in immediately
    user_metadata: { username, full_name, mobile_number, address },
    app_metadata:  { role: 'Farmer' },
  })
  if (authError) {
    return json(400, { detail: authError.message })
  }

  const userId = authData.user.id

  // 2. handle_new_user() created the accounts + farmers rows. Confirm it, and
  //    roll the auth user back if the trigger is missing or failed — an auth
  //    user with no account row can sign in and then find nothing works.
  const { data: account } = await supabase
    .from('accounts')
    .select('account_id, role')
    .eq('account_id', userId)
    .maybeSingle()

  if (!account) {
    await supabase.auth.admin.deleteUser(userId)
    return json(500, { detail: 'Account could not be created. Please contact support.' })
  }

  // 3. The trigger writes full_name/mobile_number from user_metadata; `address`
  //    is not one of the columns it fills, so set it here when given.
  if (address) {
    const { error: addrErr } = await supabase
      .from('farmers')
      .update({ address })
      .eq('farmer_id', userId)
    // Non-fatal: the account exists and works without an address on file.
    if (addrErr) console.warn('could not store address for', userId, addrErr.message)
  }

  return {
    statusCode: 201,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Account created', account_id: userId, role: account.role }),
  }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
