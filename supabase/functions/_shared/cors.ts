/**
 * CORS for the HecTerra Edge Functions.
 *
 * The browser calls these functions directly, so the site's own address must be
 * listed here. The origin is echoed back only when it is one of ours: the
 * listed addresses, plus this project's own Netlify site and its deploy
 * previews (only the site's owner can publish under those names).
 */

export const ALLOWED_ORIGINS: readonly string[] = [
  'https://hecterra.in',
  'https://www.hecterra.in',
  // local development
  'http://localhost:5173', // vite dev (vite.config.ts)
  'http://localhost:4173', // vite preview
  'http://localhost:8888',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:4173',
  'http://127.0.0.1:8888',
  'http://127.0.0.1:3000',
]

/** Headers a browser is allowed to send us. `apikey` and `x-client-info` are
 *  added because supabase-js sends them. */
const ALLOW_HEADERS = 'Content-Type, Authorization, apikey, x-client-info, x-requested-with'

/** flyterra.netlify.app and its previews, e.g. 6b2c…--flyterra.netlify.app */
const NETLIFY_SITE = /^https:\/\/([a-z0-9-]+--)?flyterra\.netlify\.app$/

export function isAllowedOrigin(origin: string | null): boolean {
  return !!origin && (ALLOWED_ORIGINS.includes(origin) || NETLIFY_SITE.test(origin))
}

/**
 * CORS headers for one request.
 *
 * An unknown origin gets no `Access-Control-Allow-Origin` at all, which is what
 * makes the browser refuse to hand the response to the calling page. Requests
 * with no Origin header (curl, the base station)
 * are unaffected — CORS is a browser rule, not an authorization one.
 */
export function corsHeaders(origin: string | null, methods = 'GET, POST, OPTIONS'): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': ALLOW_HEADERS,
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Max-Age': '86400',
    // the answer differs per origin, so it must not be cached across origins
    'Vary': 'Origin',
  }
  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin as string
    headers['Access-Control-Allow-Credentials'] = 'true'
  }
  return headers
}
