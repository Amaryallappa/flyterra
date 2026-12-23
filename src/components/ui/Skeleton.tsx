import { cn } from '@/utils/cn'

/**
 * A grey block the shape of the thing that is loading.
 *
 * This exists to replace bare spinners. On the booking page a farmer with no
 * verified fields watched an unexplained spinner for four to six seconds before
 * anything appeared; a content-shaped placeholder at least looks like it is
 * going somewhere.
 */
export function Skeleton({ className, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      aria-hidden
      className={cn('animate-pulse rounded-md bg-neutral-200/70', className)}
      {...rest}
    />
  )
}

/** Wraps a skeleton group so screen readers announce the wait instead of silence. */
export function LoadingRegion({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">{label}</span>
      {children}
    </div>
  )
}

export function TableSkeleton({ rows = 5, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <LoadingRegion label="Loading table…">
      <div className="space-y-3">
        <div className="flex gap-3">
          {Array.from({ length: cols }).map((_, i) => (
            <Skeleton key={i} className="h-4 flex-1" />
          ))}
        </div>
        {Array.from({ length: rows }).map((_, r) => (
          <div key={r} className="flex gap-3">
            {Array.from({ length: cols }).map((_, c) => (
              <Skeleton key={c} className="h-9 flex-1" />
            ))}
          </div>
        ))}
      </div>
    </LoadingRegion>
  )
}

export function CardListSkeleton({ count = 3 }: { count?: number }) {
  return (
    <LoadingRegion label="Loading…">
      <div className="space-y-3">
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} className="bg-white rounded-2xl border border-neutral-200/80 p-5 space-y-3">
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-3 w-2/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        ))}
      </div>
    </LoadingRegion>
  )
}

export function DashboardSkeleton() {
  return (
    <LoadingRegion label="Loading dashboard…">
      <div className="space-y-6">
        <Skeleton className="h-8 w-48" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="bg-white rounded-2xl border border-neutral-200/80 p-6 space-y-3">
              <Skeleton className="h-10 w-10 rounded-lg" />
              <Skeleton className="h-7 w-16" />
              <Skeleton className="h-3 w-20" />
            </div>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Skeleton className="h-32 rounded-2xl" />
          <Skeleton className="h-32 rounded-2xl" />
        </div>
      </div>
    </LoadingRegion>
  )
}

/** Full-height placeholder for a route that is still being fetched. */
export function PageLoader() {
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3" role="status" aria-live="polite">
      <div className="h-8 w-8 rounded-full border-[3px] border-neutral-900 border-t-transparent animate-spin" aria-hidden />
      <p className="text-sm text-neutral-600">Loading…</p>
    </div>
  )
}
