import React from 'react'
import { AlertTriangle, RefreshCw, Home } from 'lucide-react'
import { PageLoadError } from '@/utils/lazyPage'
import { cn } from '@/utils/cn'

interface Props {
  children: React.ReactNode
  /** Inside a layout: fill the content area rather than the whole screen. */
  inPage?: boolean
}

interface State {
  error: Error | null
}

/**
 * Catches render errors so a single bad component cannot blank the whole app.
 *
 * Without this, any thrown error unmounts the entire React tree and the user is
 * left on a white page with no message, no reload button and no way to tell
 * whether it is them or us. On a phone, with no console to look at, that is
 * indistinguishable from the site being down.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // Kept as a console error on purpose: this is a genuine fault and whoever
    // is helping the user needs to be able to read it.
    console.error('[HecTerra] Unhandled render error:', error, info.componentStack)
  }

  reset = () => this.setState({ error: null })

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    // The page's code never arrived. Rendering again would hit the same stored
    // failure, so the only button that works is a full reload.
    const notDownloaded = error instanceof PageLoadError

    return (
      <div
        role="alert"
        className={cn(
          'flex items-center justify-center p-4',
          this.props.inPage ? 'min-h-[60vh]' : 'min-h-screen bg-[#F8F9FA]',
        )}
      >
        <div className="w-full max-w-md bg-white rounded-2xl shadow-sm border border-neutral-200/80 p-8 text-center">
          <div className="w-12 h-12 rounded-full bg-rose-50 border border-rose-100 flex items-center justify-center mx-auto mb-5">
            <AlertTriangle size={22} className="text-rose-600" aria-hidden />
          </div>

          <h1 className="text-lg font-semibold text-neutral-900">
            {notDownloaded ? 'This page did not load' : 'This page ran into a problem'}
          </h1>
          <p className="text-sm text-neutral-600 mt-2 leading-relaxed">
            {notDownloaded
              ? 'The connection may have dropped, or the site was updated while you had it open. Reload to get the latest version.'
              : 'Sorry — something on this screen stopped working. Nothing you entered has been sent. Try again, and if it keeps happening please tell us what you were doing.'}
          </p>

          <div className="flex flex-col sm:flex-row gap-3 mt-6">
            <button
              type="button"
              onClick={notDownloaded ? () => window.location.reload() : this.reset}
              className="flex-1 inline-flex items-center justify-center gap-2 min-h-[44px] px-5 rounded-xl bg-[#18181B] text-white text-sm font-medium hover:bg-[#27272A] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-neutral-900"
            >
              <RefreshCw size={16} aria-hidden /> {notDownloaded ? 'Reload' : 'Try again'}
            </button>
            <a
              href="/"
              className="flex-1 inline-flex items-center justify-center gap-2 min-h-[44px] px-5 rounded-xl bg-neutral-100 text-neutral-900 border border-neutral-200 text-sm font-medium hover:bg-neutral-200 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-neutral-900"
            >
              <Home size={16} aria-hidden /> Go to home page
            </a>
          </div>

          <details className="mt-6 text-left">
            <summary className="text-xs text-neutral-500 cursor-pointer hover:text-neutral-700 select-none">
              Technical details
            </summary>
            <pre className="mt-2 text-[11px] leading-relaxed text-neutral-600 bg-neutral-50 border border-neutral-200 rounded-lg p-3 overflow-auto max-h-40 whitespace-pre-wrap">
              {error.message}
            </pre>
          </details>
        </div>
      </div>
    )
  }
}
