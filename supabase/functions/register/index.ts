/**
 * POST /functions/v1/register          [verify_jwt: false — public by design]
 * (was POST /api/register → netlify/functions/register.ts)
 *
 * Self-service farmer sign-up. This is the one the live site uses
 * (src/pages/public/RegisterPage.tsx), and a signed-out visitor has no JWT to
 * present, so it must stay reachable without one.
 *
 * Why that is safe: the role is not taken from the request at all — it is
 * hardcoded to Farmer here, and handle_new_user() reads the role only from
 * `app_metadata` (migration `security_block_self_assigned_roles_at_signup`),
 * which a client cannot set. The only thing an anonymous caller can create is
 * a Farmer.
 *
 * Ported from Netlify unchanged except for the Edge wrapper,
 * SUPABASE_SERVICE_ROLE_KEY, origin-restricted CORS, and `app_metadata.role`
 * now being set explicitly to 'Farmer' (it was already the trigger's default;
 * stating it keeps the intent on the page).
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { serviceClient } from '../_shared/auth.ts'

// Consistent with working auth-login
const supabase = serviceClient()

const corsHeaders: Record<string, string> = { 'Content-Type': 'application/json' }

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders, body: '' }
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: corsHeaders, body: JSON.stringify({ error: 'Method not allowed' }) }
  }

  let body: any
  try {
    body = JSON.parse(event.body || '{}')
  } catch {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'Invalid JSON body' }) }
  }

  const { email, password, full_name, mobile_number } = body

  if (!email || !password || !full_name || !mobile_number) {
    return { statusCode: 400, headers: corsHeaders, body: JSON.stringify({ error: 'Missing required fields' }) }
  }

  // 1. Create Auth User — Farmer, always. Never read from the body.
  const username = email.split('@')[0] + Math.floor(Math.random() * 1000)
  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name, mobile_number, role: 'Farmer', username },
    // The trusted source handle_new_user() reads. A client cannot set this.
    app_metadata: { role: 'Farmer' },
  })

  if (authError) {
    console.error('Registration: Auth Error', authError.message)
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: authError.message })
    }
  }

  const userId = authData.user.id

  // 2. Fallback DB inserts (in case trigger is disabled)
  try {
    await supabase.from('accounts').upsert({
      account_id: userId,
      username,
      role: 'Farmer',
      is_active: true
    }, { onConflict: 'account_id' })

    await supabase.from('farmers').upsert({
      farmer_id: userId,
      full_name,
      mobile_number
    }, { onConflict: 'farmer_id' })
  } catch (err) {
    console.warn('Registration: Trigger may be missing, using fallback inserts failed', err)
  }

  return {
    statusCode: 200,
    headers: corsHeaders,
    body: JSON.stringify({ success: true, user_id: userId })
  }
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
