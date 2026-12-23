/**
 * A Netlify-shaped `event` on top of Deno's `Request`, so the handler bodies
 * ported out of `netlify/functions/` keep working unchanged.
 *
 * Each function's `index.ts` ends with:
 *
 *     serveNetlify(handler, { methods: 'GET, POST, OPTIONS' })
 *
 * and the shim:
 *   - answers the `OPTIONS` preflight itself (204 + CORS),
 *   - builds `event` from the Request (`httpMethod`, `path`,
 *     `queryStringParameters`, lowercase `headers`, `body`),
 *   - turns the returned `{ statusCode, headers, body }` into a `Response`,
 *   - stamps the real CORS origin onto every answer, so no handler can leak a
 *     wildcard,
 *   - turns an uncaught throw into a 500 with no internals in the body.
 */
import { corsHeaders } from './cors.ts'

export type NetlifyEvent = {
  httpMethod: string
  path: string
  rawUrl: string
  queryStringParameters: Record<string, string>
  /** header names are lowercased, as Netlify delivers them */
  headers: Record<string, string>
  body: string | null
}

export type NetlifyResult = {
  statusCode: number
  headers?: Record<string, string>
  body?: string | null
}

export type NetlifyHandler = (event: NetlifyEvent) => Promise<NetlifyResult> | NetlifyResult

async function toEvent(req: Request): Promise<NetlifyEvent> {
  const url = new URL(req.url)

  const headers: Record<string, string> = {}
  for (const [k, v] of req.headers.entries()) headers[k.toLowerCase()] = v

  const queryStringParameters: Record<string, string> = {}
  for (const [k, v] of url.searchParams.entries()) queryStringParameters[k] = v

  let body: string | null = null
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await req.text()
    if (body === '') body = null
  }

  return {
    httpMethod: req.method,
    path: url.pathname,
    rawUrl: req.url,
    queryStringParameters,
    headers,
    body,
  }
}

/** 204/205/304 must not carry a body, or Deno throws when constructing it. */
const BODYLESS = new Set([204, 205, 304])

export function serveNetlify(handler: NetlifyHandler, opts: { methods?: string } = {}) {
  const methods = opts.methods ?? 'GET, POST, OPTIONS'

  Deno.serve(async (req: Request) => {
    const origin = req.headers.get('origin')
    const cors = corsHeaders(origin, methods)

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors })
    }

    let result: NetlifyResult
    try {
      const event = await toEvent(req)
      result = await handler(event)
    } catch (err) {
      console.error('unhandled error in handler:', err instanceof Error ? err.message : String(err))
      result = { statusCode: 500, body: JSON.stringify({ detail: 'Internal error' }) }
    }

    const headers = new Headers(result.headers ?? {})
    // The handler must not be able to widen CORS: ours win.
    headers.delete('access-control-allow-origin')
    headers.delete('access-control-allow-credentials')
    for (const [k, v] of Object.entries(cors)) headers.set(k, v)
    if (!headers.has('content-type') && result.body) headers.set('Content-Type', 'application/json')

    const status = result.statusCode ?? 200
    const body = BODYLESS.has(status) ? null : (result.body ?? null)
    return new Response(body, { status, headers })
  })
}
