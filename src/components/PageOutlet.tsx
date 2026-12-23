import { Suspense } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { PageLoader } from '@/components/ui'

/**
 * The scrolling content area of a signed-in layout, and the page inside it.
 *
 * Waiting for a page and failing to show one both happen in here, so the menu
 * stays usable either way. Keyed by address: every page starts at the top with
 * its own loader, instead of the previous page lingering until the next arrives.
 */
export function PageOutlet() {
  const { pathname } = useLocation()
  return (
    <main key={pathname} className="flex-1 overflow-y-auto p-4 lg:p-6 page-enter">
      <ErrorBoundary inPage>
        <Suspense fallback={<PageLoader />}>
          <Outlet />
        </Suspense>
      </ErrorBoundary>
    </main>
  )
}
