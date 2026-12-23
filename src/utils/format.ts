/**
 * Mobile number formatting rules:
 * 1. Only digits allowed
 * 2. If first digit is '0', it is removed
 * 3. Maximum 10 digits
 */
export const formatMobileNumber = (value: string): string => {
  let cleaned = value.replace(/\D/g, '')
  if (cleaned.startsWith('0')) {
    cleaned = cleaned.substring(1)
  }
  return cleaned.substring(0, 10)
}

/**
 * Validation regex for 10-digit mobile number
 */
export const MOBILE_REGEX = /^[0-9]{10}$/

// ── Money, area, duration and dates ──────────────────────────────────────────
//
// Every screen must show the same number for the same value. Before these
// helpers existed the booking flow showed ₹11,915.86 while the bookings list and
// the booking detail page both showed ₹11916 for the same booking.
//
// Dates are pinned to India Standard Time on purpose. The database stores UTC;
// rendering with the device's own timezone means a phone with its clock set
// wrong shows a spray time that was never booked.

const IST = 'Asia/Kolkata'

const inrFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

const inrWholeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
})

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * Rupees with Indian digit grouping — `formatINR(11915.86)` → `₹11,915.86`.
 * Pass `{ whole: true }` for summary tiles where paise are noise.
 * Returns an em dash for anything that is not a usable number, so a missing
 * value never renders as `₹NaN`.
 */
export function formatINR(value: unknown, opts: { whole?: boolean } = {}): string {
  const n = toNumber(value)
  if (n === null) return '—'
  return (opts.whole ? inrWholeFormatter : inrFormatter).format(n)
}

/** `formatAcres(2.5)` → `2.50 acres`. Always two decimals; singular at exactly 1. */
export function formatAcres(value: unknown, opts: { unit?: boolean } = {}): string {
  const n = toNumber(value)
  if (n === null) return '—'
  const num = n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (opts.unit === false) return num
  return `${num} ${n === 1 ? 'acre' : 'acres'}`
}

/**
 * Minutes as human time — `formatDuration(119.7)` → `2h 0m`, not `1h 60m`.
 * The rounding is done once, up front, so the hours and the minutes can never
 * disagree with each other.
 */
export function formatDuration(minutes: unknown): string {
  const n = toNumber(minutes)
  if (n === null) return '—'
  const total = Math.max(0, Math.round(n))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h === 0) return `${m}m`
  return `${h}h ${m}m`
}

/** Litres — `formatLitres(1500, 'ml')` → `1.50 L`; small volumes stay in ml. */
export function formatLitres(value: unknown, unit: 'l' | 'ml' = 'l'): string {
  const n = toNumber(value)
  if (n === null) return '—'
  const ml = Math.round(unit === 'ml' ? n : n * 1000)
  return ml >= 1000 ? `${(ml / 1000).toFixed(2)} L` : `${ml} ml`
}

/**
 * Parse anything the database or the API might hand us.
 *
 * Supabase returns timestamptz as `2026-05-16 04:01:00+00` — a space instead of
 * `T`, and a two-digit offset. Neither `new Date()` nor Safari accepts that, so
 * both are normalised before parsing. A bare `YYYY-MM-DD` is read as that day
 * in IST rather than UTC, so a date picker never slips back a day.
 */
function parseTimestamp(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  if (typeof value !== 'string' || !value.trim()) return null

  let s = value.trim().replace(' ', 'T')
  // `+00` / `-05` → `+00:00` / `-05:00`, but only after a time: the `-16` that
  // ends a bare `2026-05-16` is a day, not an offset.
  s = s.replace(/(T.*[+-]\d{2})$/, '$1:00')
  // No timezone at all on a full timestamp → it came from us, and we speak IST.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    s = `${s}+05:30`
  }
  // Date only → midnight IST, not midnight UTC.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s = `${s}T00:00:00+05:30`

  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

function istParts(value: unknown): Intl.DateTimeFormatPart[] | null {
  const d = parseTimestamp(value)
  if (!d) return null
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: IST,
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(d)
}

function pick(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  return parts.find((p) => p.type === type)?.value ?? ''
}

/** `formatDateIST('2026-12-24T20:38:31Z')` → `25 Dec 2026` (the IST date). */
export function formatDateIST(value: unknown): string {
  const parts = istParts(value)
  if (!parts) return '—'
  return `${pick(parts, 'day')} ${pick(parts, 'month')} ${pick(parts, 'year')}`
}

interface TimeOptions {
  /** `false` drops the "IST" label. */
  suffix?: boolean
  /** For readings that change by the second. */
  seconds?: boolean
}

/** 24-hour clock in IST — `02:08 IST`. */
export function formatTimeIST(value: unknown, opts: TimeOptions = {}): string {
  const parts = istParts(value)
  if (!parts) return '—'
  const t = [pick(parts, 'hour'), pick(parts, 'minute'), ...(opts.seconds ? [pick(parts, 'second')] : [])].join(':')
  return opts.suffix === false ? t : `${t} IST`
}

/** `25 Dec 2026, 02:08 IST` — the one format for a date and a time together. */
export function formatDateTimeIST(value: unknown, opts: TimeOptions = {}): string {
  if (!istParts(value)) return '—'
  return `${formatDateIST(value)}, ${formatTimeIST(value, opts)}`
}

/** From and to in one line — `25 Dec 2026, 10:00 – 10:40 IST`. The second date
 *  is only spelled out when the job runs past midnight. */
export function formatTimeRangeIST(start: unknown, end: unknown): string {
  const sameDay = formatDateIST(start) === formatDateIST(end)
  return `${formatDateTimeIST(start, { suffix: false })} – ${
    sameDay ? formatTimeIST(end) : formatDateTimeIST(end)}`
}

/** `YYYY-MM-DD` for the IST day a timestamp falls on — safe for `<input type="date">`. */
export function toISTDateInput(value: unknown = new Date()): string {
  const d = parseTimestamp(value)
  if (!d) return ''
  // Not built from the displayed month: India English shortens September to
  // "Sept", so matching month names is not safe.
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10)
}
