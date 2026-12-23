import { cn } from '@/utils/cn'

/**
 * A button that is only an icon. The label is read out by a screen reader and
 * shown on hover, and the button is big enough for a thumb on a phone.
 */
export function IconButton({
  icon: Icon, label, danger, className, ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: React.ElementType
  label: string
  danger?: boolean
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        'inline-flex items-center justify-center h-11 w-11 sm:h-9 sm:w-9 rounded-lg text-neutral-500 transition-colors disabled:opacity-50',
        danger ? 'hover:text-rose-600 hover:bg-rose-50' : 'hover:text-neutral-900 hover:bg-neutral-100',
        className,
      )}
      {...rest}
    >
      <Icon size={16} aria-hidden />
    </button>
  )
}
