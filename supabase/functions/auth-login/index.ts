/**
 * POST /functions/v1/auth-login        [verify_jwt: false — public by design]
 * (was POST /api/auth-login → netlify/functions/auth-login.ts)
 *
 * Signs in via Supabase Auth and returns session + account role.
 *
 * Body: { email, password }
 * Response: { access_token, refresh_token, role, account_id, username }
 *
 * NOTE: The frontend can also call supabase.auth.signInWithPassword() directly
 * — and today it does (src/api/supabase.ts), so nothing in the live UI calls
 * this. It is kept for compatibility with the old login flow.
 *
 * Why verify_jwt must be false: a user signing in has no JWT yet. Signing in
 * is exactly how you get one.
 *
 * What makes it safe without one: the password itself. Sign-in goes through
 * the anon client (`signInWithPassword`), so GoTrue applies its own rate
 * limiting and lockout; the service key is used only to read the role of the
 * user who just proved their password. No branch of this function can be
 * reached without a correct password.
 *
 * Ported from Netlify unchanged except for the Edge wrapper,
 * SUPABASE_SERVICE_ROLE_KEY and origin-restricted CORS.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { anonClient, serviceClient } from '../_shared/auth.ts'

const supabase = serviceClient()

const corsHeaders: Record<string, string> = { 'Content-Type': 'application/json' }

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders, body: '' }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ detail: 'Method not allowed' }) }
  }

  let body: { email: string; password: string }
  try {
    body = JSON.parse(event.body ?? '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ detail: 'Invalid JSON' }) }
  }

  const { email, password } = body
  if (!email || !password) {
    return { statusCode: 422, headers: corsHeaders, body: JSON.stringify({ detail: 'email and password required' }) }
  }

  // Use the anon client for sign-in, so GoTrue's own rate limiting applies.
  const anon = anonClient()

  const { data: authData, error: authError } = await anon.auth.signInWithPassword({
    email,
    password,
  })

  if (authError || !authData.session) {
    return {
      statusCode: 401,
      headers: corsHeaders,
      body: JSON.stringify({ detail: authError?.message ?? 'Invalid credentials' }),
    }
  }

  // Fetch account role
  const { data: account, error: accError } = await supabase
    .from('accounts')
    .select('role, username, is_active')
    .eq('account_id', authData.user.id)
    .single()

  if (accError || !account) {
    return { statusCode: 500, headers: corsHeaders, body: JSON.stringify({ detail: 'Account not found' }) }
  }

  if (!account.is_active) {
    return { statusCode: 403, headers: corsHeaders, body: JSON.stringify({ detail: 'Account is inactive' }) }
  }

  return {
    statusCode: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      access_token:  authData.session.access_token,
      refresh_token: authData.session.refresh_token,
      account_id:    authData.user.id,
      role:          account.role,
      username:      account.username,
    }),
  }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
