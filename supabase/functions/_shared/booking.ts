/** Job length, distance rule and booking rules shared by slots, quote, payment and webhook. */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2'

export type OpParams = {
  minutes_per_acre: number
  station_refill_time_mins: number
  base_setup_time_mins: number
  price_per_acre: number
  daily_start_time: string
  daily_end_time: string
  area_per_refill: number
}

/** The station's figures, or the drone's own where the station has none. */
export function opParams(station: any, drone: any): OpParams {
  const pick = (k: string) => station?.[k] ?? drone?.[k]
  return {
    minutes_per_acre: Number(pick('minutes_per_acre')),
    station_refill_time_mins: Number(pick('station_refill_time_mins')),
    base_setup_time_mins: Number(pick('base_setup_time_mins')),
    price_per_acre: Number(pick('price_per_acre')),
    daily_start_time: String(pick('daily_start_time')),
    daily_end_time: String(pick('daily_end_time')),
    area_per_refill: Number(pick('area_per_refill') ?? 10) || 10,
  }
}

/** T_req = area x minutes per acre + setup + refills x refill time. */
export function jobTime(acres: number, p: OpParams) {
  let nRefills = Math.floor(acres / p.area_per_refill)
  if (acres % p.area_per_refill <= 0.1) nRefills -= 1 // the last 0.1 acre needs no extra trip
  if (nRefills < 0) nRefills = 0
  const sprayTime = acres * p.minutes_per_acre
  const setupTime = p.base_setup_time_mins
  const refillTime = nRefills * p.station_refill_time_mins
  return { totalMins: sprayTime + setupTime + refillTime, nRefills, sprayTime, refillTime, setupTime }
}

const IST_MS = 5.5 * 3600_000
const minuteOfDay = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

/** "YYYY-MM-DDTHH:mm:ss" in India time -> the instant, or null. */
export function parseIst(value: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?)$/.exec(String(value))
  const t = m ? Date.parse(`${m[1]}Z`) : NaN
  return Number.isFinite(t) ? new Date(t - IST_MS) : null
}

export function withinWorkingDay(start: Date, p: OpParams): boolean {
  const ist = new Date(start.getTime() + IST_MS)
  const at = ist.getUTCHours() * 60 + ist.getUTCMinutes()
  return at >= minuteOfDay(p.daily_start_time) && at < minuteOfDay(p.daily_end_time)
}

/** When the job ends, carrying over to the next working day at the station's hours (India time). */
export function jobEnd(start: Date, mins: number, p: OpParams): Date {
  const open = minuteOfDay(p.daily_start_time)
  const close = minuteOfDay(p.daily_end_time)
  if (!(close > open)) return new Date(start.getTime() + mins * 60_000)
  const DAY = 86_400_000
  let cursor = start.getTime() + IST_MS // India wall clock, held in UTC fields
  let left = mins * 60_000
  for (;;) {
    const midnight = Math.floor(cursor / DAY) * DAY
    const room = midnight + close * 60_000 - cursor
    if (left <= room) return new Date(cursor + left - IST_MS)
    if (room > 0) left -= room
    cursor = midnight + DAY + open * 60_000
  }
}

/** Fields further from their station than a drone may fly, measured now. Null if it could not be checked. */
export async function fieldsOutOfRange(db: SupabaseClient, fieldIds: number[]) {
  const { data, error } = await db.rpc('fields_station_range', { p_field_ids: fieldIds })
  if (error || !data) {
    console.error('distance check failed:', error?.message)
    return null
  }
  return (data as Array<{ field_id: number; distance_m: number | null; max_distance_m: number; in_range: boolean }>)
    .filter((r) => !r.in_range)
}

export type Finalised = { ok: boolean; booking_id?: number; farmer_id?: string; reason?: string; repeat?: boolean }

/** Turn a proven payment into a booking. One transaction in the database, safe to repeat. */
export async function finalisePaidBooking(
  db: SupabaseClient, orderId: string, paymentId: string, paidPaise: number, source: 'browser' | 'webhook',
): Promise<Finalised | null> {
  const { data, error } = await db.rpc('finalise_paid_booking', {
    p_order_id: orderId, p_payment_id: paymentId, p_paid_paise: paidPaise, p_source: source,
  })
  if (error) {
    console.error(`finalise failed for ${orderId}:`, error.message)
    return null
  }
  return data as Finalised
}
