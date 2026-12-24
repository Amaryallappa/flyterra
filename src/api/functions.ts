/**
 * The one place the app talks to its server: Supabase Edge Functions.
 *
 * The address comes from VITE_SUPABASE_URL, which the app already needs, so
 * there is nothing extra to configure on the host and no proxy in between.
 */
import { supabase } from './supabase'

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL as string).replace(/\/+$/, '')
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string

/** Endpoints that a signed-out visitor may use. */
const PUBLIC_FUNCTIONS = new Set(['register'])

/**
 * Call an Edge Function as the signed-in user. Throws when nobody is signed in,
 * except for the public endpoints. The response is returned as is, because each
 * caller explains failures in its own words.
 */
export async function fetchFunction(
  name: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; query?: Record<string, string> } = {},
): Promise<Response> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session && !PUBLIC_FUNCTIONS.has(name)) {
    throw new Error('Your session has expired. Please sign in again.')
  }

  const headers: Record<string, string> = { apikey: SUPABASE_ANON_KEY }
  if (session) headers.Authorization = `Bearer ${session.access_token}`
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'

  const query = init.query ? `?${new URLSearchParams(init.query)}` : ''
  const res = await fetch(`${SUPABASE_URL}/functions/v1/${name}${query}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  // Refused: the login may have changed in another tab. Let the app re-read it.
  if (res.status === 403) window.dispatchEvent(new Event('ht-auth-recheck'))
  return res
}
