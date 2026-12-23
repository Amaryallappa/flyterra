import { forwardRef } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/utils/cn'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'
type Size = 'sm' | 'md' | 'lg'

const base =
  'inline-flex items-center justify-center gap-2 rounded-xl font-medium transition-all duration-200 ' +
  'active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed disabled:active:scale-100 ' +
  // A visible keyboard focus ring. The app previously had one on inputs but not
  // on buttons, so tabbing through a form lost the user halfway.
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-neutral-900'

const variants: Record<Variant, string> = {
  primary:   'bg-[#18181B] text-white hover:bg-[#27272A] shadow-sm',
  secondary: 'bg-neutral-100 text-neutral-900 border border-neutral-200 hover:bg-neutral-200',
  ghost:     'text-neutral-700 hover:bg-neutral-100 hover:text-neutral-900',
  danger:    'bg-rose-600 text-white hover:bg-rose-700 shadow-sm focus-visible:ring-rose-600',
}

const sizes: Record<Size, string> = {
  // 44px tall at md — the minimum comfortable touch target on a phone.
  sm: 'text-xs px-3 py-2 min-h-[36px]',
  md: 'text-sm px-5 py-2.5 min-h-[44px]',
  lg: 'text-base px-6 py-3 min-h-[48px]',
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
  loading?: boolean
  /** Shown instead of the children while `loading`. Keeps the button honest. */
  loadingText?: string
  icon?: React.ElementType
  fullWidth?: boolean
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', size = 'md', loading, loadingText, icon: Icon,
    fullWidth, className, children, disabled, type = 'button', ...rest }, ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(base, variants[variant], sizes[size], fullWidth && 'w-full', className)}
      {...rest}
    >
      {loading
        ? <Loader2 size={16} className="animate-spin" aria-hidden />
        : Icon && <Icon size={16} aria-hidden />}
      {loading ? (loadingText ?? children) : children}
    </button>
  )
})
