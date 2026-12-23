import { cn } from '@/utils/cn'

export type BadgeTone = 'neutral' | 'green' | 'amber' | 'red' | 'blue' | 'orange'

const tones: Record<BadgeTone, string> = {
  neutral: 'bg-neutral-100 text-neutral-700 border-neutral-200',
  green:   'bg-emerald-50 text-emerald-700 border-emerald-200',
  amber:   'bg-amber-50 text-amber-800 border-amber-200',
  red:     'bg-rose-50 text-rose-700 border-rose-200',
  blue:    'bg-sky-50 text-sky-800 border-sky-200',
  orange:  'bg-orange-50 text-orange-800 border-orange-200',
}

/**
 * Maps the status words used across bookings, drones, stations and fields to a
 * colour, so the same status never shows up green on one page and grey on the
 * next.
 */
export function toneForStatus(status: string | null | undefined): BadgeTone {
  const s = (status ?? '').toLowerCase().replace(/[\s-]/g, '_')
  if (['active', 'completed', 'verified', 'confirmed', 'online', 'ready', 'pass', 'passed'].includes(s)) return 'green'
  if (['pending', 'scheduled', 'awaiting_verification', 'on_hold', 'charging', 'warning'].includes(s)) return 'amber'
  if (['cancelled', 'failed', 'fault', 'offline', 'error', 'rejected', 'aborted'].includes(s)) return 'red'
  if (['in_progress', 'in_flight', 'flying', 'running', 'spraying'].includes(s)) return 'blue'
  if (['maintenance', 'retired', 'paused'].includes(s)) return 'orange'
  return 'neutral'
}

export function Badge({
  tone, status, className, children,
}: {
  tone?: BadgeTone
  /** Pass the raw status string and the colour is chosen for you. */
  status?: string | null
  className?: string
  children?: React.ReactNode
}) {
  const resolved = tone ?? toneForStatus(status)
  const label = children ?? (status ? status.replace(/_/g, ' ') : null)
  return (
    <span
      className={cn(
        'inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border whitespace-nowrap capitalize',
        tones[resolved], className,
      )}
    >
      {label}
    </span>
  )
}
