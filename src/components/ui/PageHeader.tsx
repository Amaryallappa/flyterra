import { cn } from '@/utils/cn'

/**
 * The single `<h1>` for a screen, plus an optional sentence of context and a
 * slot for the page's main action. Several pages had no `h1` at all and the
 * landing page had three; this keeps it to exactly one per screen.
 */
export function PageHeader({
  title, description, actions, className,
}: {
  title: string
  description?: string
  actions?: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-4 mb-6', className)}>
      <div className="min-w-0">
        <h1 className="text-2xl font-bold text-neutral-900 tracking-tight">{title}</h1>
        {description && (
          <p className="text-sm text-neutral-600 mt-1 max-w-2xl">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  )
}
