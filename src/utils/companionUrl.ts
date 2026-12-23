/**
 * The web address of a drone's on-board computer, or null if what is stored is
 * not one. Accepts the shapes admins have entered so far: with or without a
 * scheme, as a ws(s) address, and with a trailing `/ws` or slash. Anything that
 * is not http(s) in the end is refused.
 */
export function companionHttpUrl(raw: string | null | undefined): string | null {
  let s = (raw ?? '').trim()
  if (!s) return null
  s = s.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://')
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) || /^[^/:]+:\d+(\/|$)/.test(s)) {
    s = `${/^(localhost|127\.0\.0\.1)\b/i.test(s) ? 'http' : 'https'}://${s}`
  }
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    return (u.origin + u.pathname).replace(/\/ws\/?$/, '').replace(/\/+$/, '')
  } catch {
    return null
  }
}
