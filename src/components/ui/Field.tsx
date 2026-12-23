import { forwardRef, useId } from 'react'
import { cn } from '@/utils/cn'

const control =
  'w-full px-3.5 py-2.5 bg-white border border-neutral-300 text-neutral-900 rounded-xl text-sm ' +
  'placeholder-neutral-500 transition-all min-h-[44px] ' +
  'focus:outline-none focus:ring-2 focus:ring-neutral-900 focus:border-transparent ' +
  'disabled:bg-neutral-50 disabled:text-neutral-500 disabled:cursor-not-allowed ' +
  'aria-[invalid=true]:border-rose-400 aria-[invalid=true]:focus:ring-rose-500'

interface FieldShellProps {
  label: string
  /** Supply when the control is rendered by the caller (e.g. a date picker). */
  htmlFor?: string
  hint?: string
  error?: string
  required?: boolean
  className?: string
  children: React.ReactNode
  describedBy?: string
}

/**
 * Label + control + hint + error, wired together.
 *
 * The app's forms looked labelled but were not: plain `<label>` elements with no
 * `htmlFor`, so tapping a label did nothing and a screen reader announced an
 * unnamed box. This ties the three together properly, once.
 */
export function FieldShell({
  label, htmlFor, hint, error, required, className, children, describedBy,
}: FieldShellProps) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <label
        htmlFor={htmlFor}
        className="block text-xs font-semibold uppercase tracking-wider text-neutral-700"
      >
        {label}
        {required && <span className="text-rose-600 ml-0.5" aria-hidden>*</span>}
        {required && <span className="sr-only"> (required)</span>}
      </label>
      {children}
      {hint && !error && (
        <p id={describedBy} className="text-xs text-neutral-600">{hint}</p>
      )}
      {error && (
        <p id={describedBy} role="alert" className="text-xs font-medium text-rose-600">
          {error}
        </p>
      )}
    </div>
  )
}

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string
  hint?: string
  error?: string
  /** Rendered inside the field on the left — pass a lucide icon component. */
  icon?: React.ElementType
  /** Rendered inside the field on the right (e.g. a show-password toggle). */
  trailing?: React.ReactNode
  containerClassName?: string
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { label, hint, error, icon: Icon, trailing, className, containerClassName,
    id, required, ...rest }, ref,
) {
  const autoId = useId()
  const inputId = id ?? autoId
  const descId = hint || error ? `${inputId}-desc` : undefined

  const field = (
    <div className="relative">
      {Icon && (
        <Icon
          size={17}
          aria-hidden
          className="absolute left-3.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none"
        />
      )}
      <input
        ref={ref}
        id={inputId}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={descId}
        className={cn(control, Icon && 'pl-10', trailing && 'pr-11', className)}
        {...rest}
      />
      {trailing && (
        <div className="absolute right-3 top-1/2 -translate-y-1/2 flex items-center">
          {trailing}
        </div>
      )}
    </div>
  )

  if (!label) return field
  return (
    <FieldShell
      label={label} htmlFor={inputId} hint={hint} error={error}
      required={required} className={containerClassName} describedBy={descId}
    >
      {field}
    </FieldShell>
  )
})

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  label?: string
  hint?: string
  error?: string
  containerClassName?: string
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { label, hint, error, className, containerClassName, id, required, children, ...rest }, ref,
) {
  const autoId = useId()
  const selectId = id ?? autoId
  const descId = hint || error ? `${selectId}-desc` : undefined

  const field = (
    <select
      ref={ref}
      id={selectId}
      required={required}
      aria-invalid={error ? true : undefined}
      aria-describedby={descId}
      className={cn(control, 'appearance-none bg-no-repeat pr-9', className)}
      style={{
        backgroundImage:
          "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%23525252' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
        backgroundPosition: 'right 0.75rem center',
      }}
      {...rest}
    >
      {children}
    </select>
  )

  if (!label) return field
  return (
    <FieldShell
      label={label} htmlFor={selectId} hint={hint} error={error}
      required={required} className={containerClassName} describedBy={descId}
    >
      {field}
    </FieldShell>
  )
})

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string
  hint?: string
  error?: string
  containerClassName?: string
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { label, hint, error, className, containerClassName, id, required, ...rest }, ref,
) {
  const autoId = useId()
  const areaId = id ?? autoId
  const descId = hint || error ? `${areaId}-desc` : undefined

  const field = (
    <textarea
      ref={ref}
      id={areaId}
      required={required}
      aria-invalid={error ? true : undefined}
      aria-describedby={descId}
      className={cn(control, 'min-h-[88px] resize-y', className)}
      {...rest}
    />
  )

  if (!label) return field
  return (
    <FieldShell
      label={label} htmlFor={areaId} hint={hint} error={error}
      required={required} className={containerClassName} describedBy={descId}
    >
      {field}
    </FieldShell>
  )
})
