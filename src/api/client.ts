/**
 * Error formatting for every data call in the app.
 *
 * This file used to hold an axios instance pointed at a FastAPI backend, with a
 * refresh-token interceptor against `POST /api/v1/auth/refresh`. None of that is
 * live any more:
 *
 *   - the axios instance was imported by nothing;
 *   - `/api/v1/auth/refresh` is not served by anything in this repo;
 *   - `setAuth` / `clearAuth` were never called — Supabase keeps its own session;
 *   - the base URL came from `localStorage['drone_backend_url']`, a key the app
 *     never writes, read once at module load. Anything able to set that key in a
 *     user's browser would have silently redirected every request.
 *
 * So it is gone. What stayed is `apiErrorMsg`, which seven pages import — and it
 * was quietly broken: it only understood FastAPI's `response.data.detail` shape,
 * which neither Supabase nor the Netlify functions produce, so it returned its
 * generic fallback every single time. A farmer whose field failed to save was
 * told "Failed to add field" and never the reason.
 *
 * It now understands the error shapes this app actually throws.
 */

/** Postgres / PostgREST codes worth translating into something a user can act on. */
const FRIENDLY_BY_CODE: Record<string, string> = {
  '23505': 'That already exists. Please use a different value.',
  '23503': 'This is still linked to other records, so it cannot be changed yet.',
  '23502': 'A required field is missing.',
  '22P02': 'One of the values is not in the expected format.',
  '42501': 'You do not have permission to do that.',
  'PGRST116': 'We could not find that record.',
  'PGRST301': 'Your session has expired. Please sign in again.',
}

const FRIENDLY_BY_MESSAGE: Array<[RegExp, string]> = [
  [/failed to fetch|load failed|networkerror|network request failed/i,
   'We could not reach the server. Check your internet connection and try again.'],
  [/invalid login credentials/i, 'That email and password do not match an account.'],
  [/email not confirmed/i, 'Please confirm your email address before signing in.'],
  [/jwt expired|invalid refresh token|refresh_token_not_found/i,
   'Your session has expired. Please sign in again.'],
  [/rate limit|too many requests/i, 'Too many attempts. Please wait a moment and try again.'],
  [/\babort(ed)?\b|timeout/i, 'That took too long to respond. Please try again.'],
]

function friendly(message: string): string {
  for (const [pattern, text] of FRIENDLY_BY_MESSAGE) {
    if (pattern.test(message)) return text
  }
  return message
}

function firstString(...candidates: unknown[]): string | null {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim()
  }
  return null
}

/**
 * Pull a human-readable message out of whatever was thrown.
 *
 * Handles, in order: plain strings; Supabase `PostgrestError` and `AuthError`
 * (`{ message, code, details, hint }`); the `{ error }` / `{ detail }` bodies
 * the Netlify functions return; FastAPI's `detail` array, in case any of it is
 * still reachable; and a plain `Error`. Falls back to `fallback` only when there
 * genuinely is nothing to say.
 */
export function apiErrorMsg(err: unknown, fallback = 'Something went wrong'): string {
  if (!err) return fallback
  if (typeof err === 'string') return err.trim() ? friendly(err) : fallback

  const e = err as Record<string, any>

  // Supabase / PostgREST error codes we can phrase better than the raw text.
  const code = firstString(e.code, e.error_code, e.status?.toString?.())
  if (code && FRIENDLY_BY_CODE[code]) return FRIENDLY_BY_CODE[code]

  // Netlify function bodies, already parsed by the caller.
  const direct = firstString(
    e.message,
    e.error_description,
    e.detail,
    e.error,
    e.msg,
    e.hint,
  )

  // FastAPI-style `{ detail: [{ msg }] }`, including when nested under a
  // response body — kept so nothing regresses if such a path still exists.
  const detail = e.response?.data?.detail ?? e.data?.detail ?? e.body?.detail
  if (typeof detail === 'string' && detail.trim()) return friendly(detail)
  if (Array.isArray(detail) && detail.length > 0) {
    const msg = firstString((detail[0] as Record<string, unknown>)?.msg)
    if (msg) return friendly(msg)
  }

  if (direct) return friendly(direct)
  if (err instanceof Error && err.message) return friendly(err.message)
  return fallback
}

/** Alias, so Supabase-specific call sites read naturally. */
export const supabaseErrorMsg = apiErrorMsg
