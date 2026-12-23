/**
 * Razorpay credentials and signatures, in one place.
 *
 * Keys live in Supabase: Project Settings > Edge Functions > Secrets.
 *   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET
 *
 * Until those are set, the TEST keys already stored in system_settings are used
 * so test payments keep working. A live key is never read from the database.
 * Nothing here returns the secret to a browser or writes it to a log.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2'

export type RazorpayKeys = { keyId: string; keySecret: string; source: 'secrets' | 'test_fallback' }

const env = (name: string) => (Deno.env.get(name) ?? '').trim()

export const webhookSecret = () => env('RAZORPAY_WEBHOOK_SECRET')

export async function razorpayKeys(db: SupabaseClient): Promise<RazorpayKeys | null> {
  const keyId = env('RAZORPAY_KEY_ID')
  const keySecret = env('RAZORPAY_KEY_SECRET')
  if (keyId && keySecret) return { keyId, keySecret, source: 'secrets' }
  if (keyId || keySecret) {
    console.error('razorpay: only one of RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET is set')
    return null
  }

  const { data } = await db.from('system_settings').select('key, value').in('key', ['razorpay_key_id', 'razorpay_key_secret'])
  const id = String(data?.find((r) => r.key === 'razorpay_key_id')?.value ?? '').trim()
  const secret = String(data?.find((r) => r.key === 'razorpay_key_secret')?.value ?? '').trim()
  return id.startsWith('rzp_test_') && secret ? { keyId: id, keySecret: secret, source: 'test_fallback' } : null
}

export const razorpayMode = (keyId: string): 'live' | 'test' | 'unknown' =>
  keyId.startsWith('rzp_live_') ? 'live' : keyId.startsWith('rzp_test_') ? 'test' : 'unknown'

/** Is `signature` the hex HMAC-SHA256 of `message`? crypto.subtle.verify compares in constant time. */
export async function signatureOk(message: string, signature: string, secret: string): Promise<boolean> {
  if (!secret || !/^[0-9a-f]{64}$/i.test(signature)) return false
  const bytes = (s: string) => new TextEncoder().encode(s)
  const key = await crypto.subtle.importKey('raw', bytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  const given = Uint8Array.from(signature.match(/../g)!, (h) => parseInt(h, 16))
  return crypto.subtle.verify('HMAC', key, given, bytes(message))
}

export async function razorpayApi(keys: RazorpayKeys, path: string, body?: unknown): Promise<Record<string, any> | null> {
  try {
    const res = await fetch(`https://api.razorpay.com/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Basic ${btoa(`${keys.keyId}:${keys.keySecret}`)}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (res.ok) return await res.json()
    console.error(`razorpay ${path.split('/')[0]} answered ${res.status}`)
  } catch (err) {
    console.error('razorpay unreachable:', err instanceof Error ? err.message : String(err))
  }
  return null
}
