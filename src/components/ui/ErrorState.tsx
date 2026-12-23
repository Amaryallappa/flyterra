import { AlertTriangle, RefreshCw } from 'lucide-react'
import { Button } from './Button'
import { apiErrorMsg } from '@/api/client'
import { cn } from '@/utils/cn'

/**
 * What a screen shows when a request fails.
 *
 * Before this, most pages had no `isError` branch at all: a failed query left a
 * blank table, or `return null` and a white page. Where an error *was* shown it
 * was the raw database text. This says something a farmer can act on and gives
 * them a way to try again.
 *
 * Pass the `error` a query gave you and it is put into plain words; `message`
 * is for when you know better than that.
 */
export function ErrorState({
  title = 'Something went wrong',
  message,
  error,
  onRetry,
  retryLabel = 'Try again',
  className,
  compact,
}: {
  title?: string
  message?: string
  error?: unknown
  onRetry?: () => void
  retryLabel?: string
  className?: string
  compact?: boolean
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col items-center justify-center text-center px-6',
        compact ? 'py-8' : 'py-12',
        className,
      )}
    >
      <div className="w-12 h-12 rounded-full bg-rose-50 border border-rose-100 flex items-center justify-center mb-4">
        <AlertTriangle size={22} className="text-rose-600" aria-hidden />
      </div>
      <h3 className="text-base font-semibold text-neutral-900">{title}</h3>
      <p className="text-sm text-neutral-600 mt-1.5 max-w-md leading-relaxed">
        {message ?? apiErrorMsg(error, 'We could not load this just now. Check your internet connection and try again.')}
      </p>
      {onRetry && (
        <Button variant="secondary" size="sm" icon={RefreshCw} onClick={onRetry} className="mt-5">
          {retryLabel}
        </Button>
      )}
    </div>
  )
}
