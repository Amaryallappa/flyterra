/**
 * Bookings API — uses Supabase client for reads, Edge Functions for slots, quotes and payment.
 */
import { fetchFunction } from './functions'
import { supabase } from './supabase'
import type { Quote } from './chemicals'

// ── Types ──────────────────────────────────────────────────────────────────────

export interface TReqBreakdown {
  total_acres:      number
  minutes_per_acre: number
  spray_time_mins:  number
  setup_time_mins:  number
  n_refills:        number
  refill_time_mins: number
  total_mins:       number
  total_hours:      string
}

export interface SlotResponse {
  date:            string
  t_req_breakdown: TReqBreakdown
  available_slots: string[]
  drone_id:        number
  station_id:      number
  /** Which base station the job was priced against. Present since coverage. */
  coverage?:       { covered: true; station_id: number; station_serial_no: string | null }
  /** Slot "HH:MM" -> the drone that is free for it. A station with several
   *  drones offers a slot when any one of them is free, so the drone depends
   *  on which slot the farmer picks. */
  slot_drones?:      Record<string, number>
  drones_at_station?: number
}

/** `booking-slots` answers 409 when the fields cannot be scheduled at all,
 *  with the facts needed to explain why. Thrown as this, rather than a bare
 *  Error, so the wizard can show the right panel instead of a red toast. */
export class SlotUnavailableError extends Error {
  readonly reason: 'uncovered' | 'mixed_stations' | 'other'
  readonly coverage_status?: string
  readonly nearest_station?: { station_id: number; station_serial_no: string } | null
  readonly distance_m?: number | null
  readonly km_outside?: number | null
  readonly groups?: Array<{
    station_id: number
    station_serial_no: string | null
    field_ids: number[]
    field_names: Array<string | null>
    total_acres: number
  }>

  constructor(detail: string, payload: Record<string, unknown>) {
    super(detail)
    this.name = 'SlotUnavailableError'
    this.reason = payload.reason === 'mixed_stations'
      ? 'mixed_stations'
      : payload.coverage_status !== undefined ? 'uncovered' : 'other'
    this.coverage_status = payload.coverage_status as string | undefined
    this.nearest_station = payload.nearest_station as SlotUnavailableError['nearest_station']
    this.distance_m = payload.distance_m as number | null | undefined
    this.km_outside = payload.km_outside as number | null | undefined
    this.groups = payload.groups as SlotUnavailableError['groups']
  }
}

/** The price moved between showing it and paying. Nothing was charged; `quote`
 *  is the new price, which the farmer has to accept. */
export class PriceChangedError extends Error {
  constructor(detail: string, readonly quote: Quote) {
    super(detail)
    this.name = 'PriceChangedError'
  }
}

export interface CartridgeConfig {
  cartridge_1_ml_per_acre: number
  cartridge_2_ml_per_acre: number
  cartridge_3_ml_per_acre: number
  cartridge_4_ml_per_acre: number
  cartridge_5_ml_per_acre: number
}

export interface BookingCreatePayload {
  field_ids:        number[]
  cartridge_config: CartridgeConfig
  scheduled_start:  string
  drone_id:         number
  station_id:       number
  /** What to spray and how much. The server works out volumes and prices. */
  chemicals:        Array<{ chemical_id: number; ml_per_acre: number }>
  /** The total the farmer was shown. The server refuses if it has changed. */
  quoted_total_paise: number
  /** Crop variety and date of plantation for every field. */
  field_details:    Array<{ field_id: number; crop_variety: string; planting_date: string }>
}

export interface RazorpayOrder {
  razorpay_order_id: string
  razorpay_key_id:   string
  amount_paise:      number
  currency:          string
}

export interface BookingFieldItem {
  field_id:    number
  field_name:  string
  area_acres:  number
  spray_order: number
}

export interface BookingListItem {
  booking_id:      number
  service_status:  string
  scheduled_start: string
  scheduled_end:   string
  total_cost:      number
  total_acres:     number
  field_count:     number
  created_at:      string
  booking_fields:  Array<{ spray_order: number; crop_variety?: string | null; planting_date?: string | null; fields: { field_id: number; field_name: string; area_acres: number } | null }>
}

export interface BookingDetail {
  booking_id:      number
  service_status:  string
  scheduled_start: string
  scheduled_end:   string
  actual_start:    string | null
  actual_end:      string | null
  total_cost:      number
  price_per_acre:  number
  /** The quote that was paid. Null on bookings made before full pricing. */
  price_breakdown: Quote | null
  total_acres:     number
  notes:           string | null
  created_at:      string
  fields:          Array<{ field_id: number; field_name: string; area_acres: number; crop_variety?: string | null; planting_date?: string | null }>
  drones:          { drone_serial_no: string; price_per_acre: number } | null
  base_stations:   { station_serial_no: string } | null
  t_req_breakdown: {
    spray_time_mins:  number
    setup_time_mins:  number
    refill_time_mins: number
    n_refills:        number
    total_hours:      string
  }
  cartridges?: Array<{ label: string; ml_per_acre: number; total_ml: number }>
}

// ── API ────────────────────────────────────────────────────────────────────────

export const bookingsApi = {
  getSlots: async (params: { field_ids: number[]; date: string }): Promise<SlotResponse> => {
    const res = await fetchFunction('booking-slots', {
      query: { field_ids: params.field_ids.join(','), date: params.date },
    })
    if (!res.ok) {
      const json = await res.json().catch(() => ({} as Record<string, unknown>))
      if (res.status === 409) {
        throw new SlotUnavailableError(
          String(json.detail || 'These fields cannot be scheduled.'),
          json as Record<string, unknown>,
        )
      }
      throw new Error(String(json.detail || 'Failed to fetch slots'))
    }
    return res.json()
  },

  create: async (payload: BookingCreatePayload): Promise<{ 
    temp_ref_id: string; 
    scheduled_start: string; 
    scheduled_end: string; 
    total_cost: number;
    razorpay?: RazorpayOrder 
  }> => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')

    const res = await fetchFunction('booking-create', {
      body: {
        farmer_id: session.user.id,
        ...payload,
        cartridge_config: {
          c1_ml_per_acre: payload.cartridge_config.cartridge_1_ml_per_acre,
          c2_ml_per_acre: payload.cartridge_config.cartridge_2_ml_per_acre,
          c3_ml_per_acre: payload.cartridge_config.cartridge_3_ml_per_acre,
          c4_ml_per_acre: payload.cartridge_config.cartridge_4_ml_per_acre,
          c5_ml_per_acre: payload.cartridge_config.cartridge_5_ml_per_acre,
        },
      },
    })
    const json = await res.json()
    if (json.reason === 'price_changed' && json.quote) throw new PriceChangedError(json.detail, json.quote)
    if (!res.ok) throw new Error(json.detail || 'Failed to create booking')
    return json
  },

  verifyPayment: async (
    razorpayData: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string },
    bookingDetails: any
  ) => {
    const res = await fetchFunction('booking-verify-payment', {
      body: { ...razorpayData, booking_details: bookingDetails },
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.detail || 'Payment verification failed')
    return json
  },

  list: async (): Promise<BookingListItem[]> => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')
    const { data, error } = await supabase
      .from('bookings')
      .select(`
        booking_id, service_status, scheduled_start, scheduled_end,
        total_cost, created_at,
        booking_fields(spray_order, crop_variety, planting_date, fields(field_id, field_name, area_acres))
      `)
      .eq('farmer_id', session.user.id) // Only show the logged-in user's bookings
      .order('scheduled_start', { ascending: false })
    if (error) throw error
    return (data ?? []).map((b) => {
      const bfs = (b.booking_fields ?? []) as unknown as Array<{
        spray_order: number
        fields: { field_id: number; field_name: string; area_acres: number } | null
      }>
      return {
        ...b,
        booking_fields: bfs,
        field_count: bfs.length,
        total_acres: bfs.reduce((s, bf) => s + Number(bf.fields?.area_acres ?? 0), 0),
      }
    }) as BookingListItem[]
  },

  get: async (id: number): Promise<BookingDetail> => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')

    const { data, error } = await supabase
      .from('bookings')
      .select(`
        booking_id, service_status, scheduled_start, scheduled_end,
        actual_start, actual_end, total_cost, price_breakdown, notes, created_at,
        booking_fields(spray_order, crop_variety, planting_date, fields(field_id, field_name, area_acres)),
        drones(drone_serial_no, price_per_acre, minutes_per_acre, base_setup_time_mins, station_refill_time_mins),
        base_stations(station_serial_no, price_per_acre, minutes_per_acre, base_setup_time_mins, station_refill_time_mins),
        job_configurations(*)
      `)
      .eq('booking_id', id)
      .eq('farmer_id', session.user.id) // Security: verify ownership
      .single()
    if (error) throw error

    const bfs = (data.booking_fields as unknown as any[]) || []
    const fields = bfs.map(bf => ({
      field_id: bf.fields?.field_id,
      field_name: bf.fields?.field_name,
      area_acres: Number(bf.fields?.area_acres || 0),
      crop_variety: (bf.crop_variety ?? null) as string | null,
      planting_date: (bf.planting_date ?? null) as string | null,
    }))
    const totalAcres = fields.reduce((s, f) => s + f.area_acres, 0)
    const drone = data.drones as any
    const station = data.base_stations as any

    const mpa = Number(drone?.minutes_per_acre ?? station?.minutes_per_acre ?? 10)
    const setupNum = Math.ceil(totalAcres / mpa)
    const sprayTime = totalAcres * mpa
    const setupTimePerRefill = Number(drone?.base_setup_time_mins ?? station?.base_setup_time_mins ?? 15)
    const refillTimePerRefill = Number(drone?.station_refill_time_mins ?? station?.station_refill_time_mins ?? 5)
    
    const setupTime = setupTimePerRefill * setupNum
    const refillTime = refillTimePerRefill * setupNum
    const totalMins = sprayTime + setupTime + refillTime

    const config = data.job_configurations?.[0] as any
    const cartridges = config ? [
      { label: 'Cartridge 1', ml_per_acre: config.cartridge_1_ml_per_acre },
      { label: 'Cartridge 2', ml_per_acre: config.cartridge_2_ml_per_acre },
      { label: 'Cartridge 3', ml_per_acre: config.cartridge_3_ml_per_acre },
      { label: 'Cartridge 4', ml_per_acre: config.cartridge_4_ml_per_acre },
      { label: 'Cartridge 5', ml_per_acre: config.cartridge_5_ml_per_acre },
    ].filter(c => c.ml_per_acre > 0).map(c => ({
      ...c,
      total_ml: c.ml_per_acre * totalAcres
    })) : []

    return {
      ...data,
      fields,
      total_acres: totalAcres,
      price_per_acre: Number(drone?.price_per_acre ?? station?.price_per_acre ?? 0),
      t_req_breakdown: {
        spray_time_mins:  Number((data as any).total_spray_time_mins ?? sprayTime),
        setup_time_mins:  setupTime,
        refill_time_mins: refillTime,
        n_refills:        Number((data as any).refills_required ?? setupNum),
        total_hours:      `${Math.floor(totalMins/60)}h ${Math.round(totalMins%60)}m`
      },
      cartridges
    } as any
  },

  cancel: async (id: number) => {
    const { error } = await supabase
      .from('bookings')
      .update({ service_status: 'Cancelled' })
      .eq('booking_id', id)
    if (error) throw error
  },
}
