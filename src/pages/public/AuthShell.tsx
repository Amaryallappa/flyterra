import { Link } from 'react-router-dom'
import { cn } from '@/utils/cn'

/**
 * The frame shared by every sign-in and sign-up screen.
 *
 * The three sign-in pages were the same 125-line file copied three times,
 * differing only in a handful of strings — so any fix had to be made three
 * times, and already hadn't been: only the farmer page linked on to the other
 * two. None of the four had an `<h1>` at all.
 */
export function AuthShell({
  title, subtitle, eyebrow, children, footer, className,
}: {
  title: string
  subtitle?: string
  /** Small label above the title, e.g. the portal name for staff. */
  eyebrow?: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
  className?: string
}) {
  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col items-center justify-center p-4 py-10 selection:bg-neutral-900 selection:text-white">
      <main className={cn('w-full max-w-md', className)}>
        <div className="text-center mb-7">
          <Link
            to="/"
            className="inline-flex items-center gap-3 group rounded-xl"
            aria-label="HecTerra home"
          >
            <img
              src="/hecterra logo.svg"
              alt=""
              className="h-10 sm:h-11 w-auto object-contain group-hover:scale-105 transition-transform"
            />
            <span className="text-neutral-900 font-bold text-2xl tracking-wider">HecTerra</span>
          </Link>
        </div>

        <div className="bg-white rounded-3xl shadow-xl shadow-neutral-200/60 border border-neutral-200/80 p-7 sm:p-9">
          <div className="mb-6 text-center">
            {eyebrow && <div className="mb-2 flex justify-center">{eyebrow}</div>}
            <h1 className="text-xl font-semibold text-neutral-900">{title}</h1>
            {subtitle && <p className="text-sm text-neutral-600 mt-1.5">{subtitle}</p>}
          </div>

          {children}

          {footer && (
            <div className="mt-7 pt-6 border-t border-neutral-200/80">{footer}</div>
          )}
        </div>
      </main>
    </div>
  )
}

/** The row of links to the other portals, identical on all three sign-in pages. */
export function PortalLinks({ exclude }: { exclude: 'farmer' | 'operator' | 'admin' }) {
  const links = [
    { key: 'farmer', to: '/login', label: 'Farmer sign-in' },
    { key: 'operator', to: '/operator/login', label: 'Operator portal' },
    { key: 'admin', to: '/admin/login', label: 'Admin console' },
  ].filter((l) => l.key !== exclude)

  return (
    <div className="flex items-center justify-center gap-4 text-xs text-neutral-600">
      {links.map((l, i) => (
        <span key={l.key} className="flex items-center gap-4">
          {i > 0 && <span aria-hidden className="text-neutral-300">•</span>}
          <Link to={l.to} className="hover:text-neutral-900 hover:underline transition-colors rounded">
            {l.label}
          </Link>
        </span>
      ))}
    </div>
  )
}
