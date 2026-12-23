import { cn } from '@/utils/cn'

/**
 * What a screen shows when there is genuinely nothing to show.
 *
 * An empty state has to answer three questions: what is missing, why, and what
 * to do next. The old ones answered the first and sometimes the second, and
 * never gave the user a button.
 */
export function EmptyState({
  icon: Icon, title, description, action, secondaryAction, className,
}: {
  icon?: React.ElementType
  title: string
  description?: string
  action?: React.ReactNode
  secondaryAction?: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center text-center py-12 px-6', className)}>
      {Icon && (
        <div className="w-12 h-12 rounded-full bg-neutral-100 flex items-center justify-center mb-4">
          <Icon size={22} className="text-neutral-500" aria-hidden />
        </div>
      )}
      <h3 className="text-base font-semibold text-neutral-900">{title}</h3>
      {description && (
        <p className="text-sm text-neutral-600 mt-1.5 max-w-sm leading-relaxed">{description}</p>
      )}
      {(action || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-3 mt-5">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  )
}
