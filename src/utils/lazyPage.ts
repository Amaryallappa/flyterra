import { lazy, type ComponentType } from 'react'

const RELOADED_AT_KEY = 'hecterra:page-reloaded-at'
const RELOAD_AGAIN_AFTER_MS = 10 * 60_000

/** The code for a page could not be downloaded. React remembers the failure, so only a full reload recovers. */
export class PageLoadError extends Error {
  name = 'PageLoadError'
}

/**
 * Whether a failed download may reload the page by itself.
 *
 * The usual cause is a tab left open while a new version went live: the files it
 * asks for are gone, and one reload fixes it. If it fails again straight after,
 * something else is wrong and reloading once more would only loop, so the error
 * is shown instead. Offline, a reload would replace the app with the browser's
 * own error page, so that is left to the person too.
 */
function mayReload(): boolean {
  if (!navigator.onLine) return false
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT_KEY))
    if (Date.now() - last < RELOAD_AGAIN_AFTER_MS) return false
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()))
    return true
  } catch {
    return false // Storage is blocked, so a loop could not be noticed.
  }
}

/** `React.lazy` for a routed page, able to survive a deploy that happened while the tab was open. */
export function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  return lazy(async () => {
    try {
      return await load()
    } catch (error) {
      if (mayReload()) {
        window.location.reload()
        // Never settles: the loading screen stays up until the browser has reloaded.
        return new Promise<never>(() => {})
      }
      throw new PageLoadError(error instanceof Error ? error.message : 'The page could not be downloaded.')
    }
  })
}
