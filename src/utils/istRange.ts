/**
 * Calendar periods as India sees them, for asking the database about "today".
 *
 * The database stores instants in UTC and the person's device may be set to any
 * timezone, so neither can say when a day starts here. India is +05:30 all year
 * with no daylight saving, which makes the arithmetic exact.
 *
 * Every range is `[start, end)`: use `>= start` and `< end`, so an instant
 * belongs to exactly one day, week or month.
 *
 * Tests: run `node --test` in the project folder (Node 22.18 or later).
 */
const IST_OFFSET_MS = 330 * 60_000

export interface TimeRange {
  /** ISO instant, included. */
  start: string
  /** ISO instant, not included. */
  end: string
}

function istCalendar(now: Date) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS)
  return {
    year: ist.getUTCFullYear(), month: ist.getUTCMonth(),
    day: ist.getUTCDate(), weekday: ist.getUTCDay(),
  }
}

/** Midnight in India on a calendar date. Day 0, day 32 or month 12 roll over. */
function istMidnight(year: number, month: number, day: number): string {
  return new Date(Date.UTC(year, month, day) - IST_OFFSET_MS).toISOString()
}

/** `count` whole days, the first of them `offset` days from today. */
export function istDays(offset: number, count: number, now = new Date()): TimeRange {
  const { year, month, day } = istCalendar(now)
  return {
    start: istMidnight(year, month, day + offset),
    end: istMidnight(year, month, day + offset + count),
  }
}

export function isInRange(instant: string, { start, end }: TimeRange): boolean {
  const at = Date.parse(instant)
  return at >= Date.parse(start) && at < Date.parse(end)
}

export function istToday(now = new Date()): TimeRange {
  return istDays(0, 1, now)
}

/** Sunday to Saturday. */
export function istThisWeek(now = new Date()): TimeRange {
  return istDays(-istCalendar(now).weekday, 7, now)
}

export function istThisMonth(now = new Date()): TimeRange {
  const { year, month } = istCalendar(now)
  return { start: istMidnight(year, month, 1), end: istMidnight(year, month + 1, 1) }
}

/** The one day a date picker's `YYYY-MM-DD` stands for. */
export function istDate(date: string): TimeRange {
  const [year, month, day] = date.split('-').map(Number)
  return { start: istMidnight(year, month - 1, day), end: istMidnight(year, month - 1, day + 1) }
}
