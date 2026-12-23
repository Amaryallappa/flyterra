import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'

/**
 * The menu label of the page being shown, for the top bar and the browser tab.
 * Read from the menu itself, longest address first, so a page added to the menu
 * gets its title without anyone having to remember a second list.
 */
export function usePageTitle(nav: ReadonlyArray<{ to: string; label: string }>, fallback: string): string {
  const { pathname } = useLocation()
  const title = [...nav].sort((a, b) => b.to.length - a.to.length)
    .find((n) => pathname === n.to || pathname.startsWith(`${n.to}/`))?.label ?? fallback

  useEffect(() => {
    const before = document.title
    document.title = `${title} · HecTerra`
    return () => { document.title = before }
  }, [title])

  return title
}
