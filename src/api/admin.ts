/**
 * Admin API — uses Supabase client for reads, Edge Functions for service-role writes.
 * All mutation helpers use the same auth pattern as OperatorsPage.adminPost():
 *   fetch(url) + Authorization: Bearer <supabase session token>
 */
import { isInRange, istDate, istThisMonth, istThisWeek, istToday, type TimeRange } from '@/utils/istRange'
import { fetchFunction } from './functions'
import { supabase } from './supabase'

// ── Auth helper ───────────────────────────────────────────────────────────────

async function authPost(endpoint: string, body: any) {
  const res = await fetchFunction(endpoint, { body })
  
  const text = await res.text()
  let data: any
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`The server did not answer properly (${res.status}). Please try again shortly.`)
  }

  if (!res.ok) {
    throw new Error(data.error || `Request failed with status ${res.status}`)
  }
  return data
}

// ── Row shapes ────────────────────────────────────────────────────────────────

interface Profile { full_name: string | null; mobile_number: string | null }

export interface UserRow extends Profile {
  account_id: string
  username: string
  role: 'Farmer' | 'Operator' | 'Admin'
  is_active: boolean
  created_at: string
}

export interface FarmerRow extends Profile {
  farmer_id: string
  is_active: boolean
  created_at: string | null
}

/** A linked row arrives as an object or as a list of one, depending on how the
 *  database describes the link. */
function one<T>(linked: unknown): T | null {
  return ((Array.isArray(linked) ? linked[0] : linked) as T | undefined) ?? null
}

// ── Booking notes ─────────────────────────────────────────────────────────────

/** On a paid booking `notes` holds the payment receipt as JSON, with the reason
 *  an admin gave added to it. On any other booking it is just that reason. */
export function readBookingNotes(notes: string | null): { receipt?: Record<string, string>; reason?: string } {
  if (!notes) return {}
  try {
    const receipt = JSON.parse(notes)
    if (receipt?.razorpay_order_id) return { receipt, reason: receipt.reason }
  } catch {
    // Not JSON, so somebody typed it.
  }
  return { reason: notes }
}

/** What to save as `notes` without losing the receipt a refund would need. */
function notesWithReason(notes: string | null, reason: string): string {
  const { receipt } = readBookingNotes(notes)
  return receipt ? JSON.stringify({ ...receipt, reason }) : reason
}

export interface PaymentStatus {
  configured: boolean
  source: 'secrets' | 'test_fallback' | null
  mode: 'live' | 'test' | 'unknown' | null
  webhook_configured: boolean
  payments_needing_attention: number
}

// ── Dashboard ─────────────────────────────────────────────────────────────────

/** Asks how many rows there are, without downloading them. */
const rowsIn = (table: string, idColumn: string) =>
  supabase.from(table).select(idColumn, { count: 'exact', head: true })

const bookingsIn = ({ start, end }: TimeRange) =>
  rowsIn('bookings', 'booking_id').gte('scheduled_start', start).lt('scheduled_start', end)

/** Throws when no count came back, so a failed request never reads as 0. */
async function countOf(query: PromiseLike<{ count: number | null; error: unknown }>): Promise<number> {
  const { count, error } = await query
  if (error || count === null) throw error ?? new Error('The server did not return a count.')
  return count
}

/** Revenue is a sum, so it needs the rows. Read in pages: one request returns
 *  at most 1000 of them. */
async function completedBookings({ start, end }: TimeRange) {
  const rows: Array<{ total_cost: number; scheduled_start: string }> = []
  for (;;) {
    const { data, count, error } = await supabase
      .from('bookings')
      .select('total_cost, scheduled_start', { count: 'exact' })
      .eq('service_status', 'Completed')
      .gte('scheduled_start', start)
      .lt('scheduled_start', end)
      .order('booking_id')
      .range(rows.length, rows.length + 999)
    if (error) throw error
    rows.push(...data)
    if (data.length === 0 || rows.length >= (count ?? 0)) return rows
  }
}

export const adminApi = {
  getDashboard: async () => {
    const now = new Date()
    const today = istToday(now)
    const week = istThisWeek(now)
    const month = istThisMonth(now)

    // A week can reach outside the month, so read both at once and split below.
    const completed = completedBookings({
      start: week.start < month.start ? week.start : month.start,
      end: week.end > month.end ? week.end : month.end,
    })

    const periodStats = async (period: TimeRange) => {
      const [bookings, cancelled, completedRows] = await Promise.all([
        countOf(bookingsIn(period)),
        countOf(bookingsIn(period).eq('service_status', 'Cancelled')),
        completed,
      ])
      const done = completedRows.filter((b) => isInRange(b.scheduled_start, period))
      return {
        bookings,
        completed: done.length,
        cancelled,
        revenue: done.reduce((sum, b) => sum + Number(b.total_cost), 0),
      }
    }

    const [
      total_stations, active_stations,
      total_drones, active_drones,
      total_batteries, total_farmers, total_operators,
      active_operations, in_progress_bookings,
      todayStats, weekStats, monthStats,
    ] = await Promise.all([
      countOf(rowsIn('base_stations', 'station_id')),
      countOf(rowsIn('base_stations', 'station_id').eq('status', 'Active')),
      countOf(rowsIn('drones', 'drone_id')),
      countOf(rowsIn('drones', 'drone_id').eq('status', 'Active')),
      countOf(rowsIn('batteries', 'battery_id')),
      countOf(rowsIn('farmers', 'farmer_id')),
      countOf(rowsIn('operators', 'operator_id')),
      countOf(rowsIn('operations', 'operation_id').eq('status', 'In_Progress')),
      // Whenever it was scheduled: a job stuck since last month is still running.
      countOf(rowsIn('bookings', 'booking_id').eq('service_status', 'In_Progress')),
      periodStats(today),
      periodStats(week),
      periodStats(month),
    ])

    return {
      total_stations, active_stations,
      total_drones, active_drones,
      total_batteries, total_farmers, total_operators,
      active_operations, in_progress_bookings,
      today: todayStats,
      this_week: weekStats,
      this_month: monthStats,
    }
  },

  // ── Stations ──────────────────────────────────────────────────────────────

  listStations: async () => {
    const { data, error } = await supabase
      .from('base_stations')
      .select('*')
      .order('station_id', { ascending: true })
    if (error) throw error
    return data ?? []
  },

  createStation: async (d: any) => {
    const { data, error } = await supabase.from('base_stations').insert({
      station_serial_no: d.station_serial_no,
      display_name: (d.display_name ?? '').trim() || null,
      active_date: d.active_date,
      status: d.status || 'Active',
      last_known_lat: d.last_known_lat === "" ? null : Number(d.last_known_lat),
      last_known_lng: d.last_known_lng === "" ? null : Number(d.last_known_lng),
      location_source: 'manual',
      location_updated_at: new Date().toISOString(),
      station_live_video_url: d.station_live_video_url || null,
      minutes_per_acre: Number(d.minutes_per_acre) || 10,
      station_refill_time_mins: Number(d.station_refill_time_mins) || 5,
      base_setup_time_mins: Number(d.base_setup_time_mins) || 15,
      operation_mode: d.operation_mode || 'Spray',
      price_per_acre: Number(d.price_per_acre) || 550,
      daily_start_time: d.daily_start_time || '06:00',
      daily_end_time: d.daily_end_time || '18:00',
      cover_open_time: d.cover_open_time || d.daily_start_time || '06:00',
      area_per_refill: Number(d.area_per_refill) || 10,
      pad_auto_charge: d.pad_auto_charge ?? true,
      pad_charge_start_delay_s: d.pad_charge_start_delay_s === undefined || d.pad_charge_start_delay_s === '' ? 10 : Number(d.pad_charge_start_delay_s),
      pad_charge_stop_before_arm_s: d.pad_charge_stop_before_arm_s === undefined || d.pad_charge_stop_before_arm_s === '' ? 10 : Number(d.pad_charge_stop_before_arm_s),
    }).select().single()
    if (error) {
      console.error('Supabase error creating station:', error)
      throw error
    }
    return data
  },

  updateStation: async (id: number, d: any) => {
    // Clean data: empty strings to null, strings to numbers for coords
    const patch: any = {}
    if (d.station_serial_no) patch.station_serial_no = d.station_serial_no
    if (d.display_name !== undefined) patch.display_name = String(d.display_name ?? '').trim() || null
    if (d.active_date) patch.active_date = d.active_date
    if (d.station_live_video_url !== undefined) patch.station_live_video_url = d.station_live_video_url || null
    
    // Status normalization
    if (d.status) {
      const s = d.status.charAt(0).toUpperCase() + d.status.slice(1).toLowerCase()
      patch.status = ['Maintenance', 'Offline', 'Inactive'].includes(s) ? s : 'Active'
    }

    // The station's GPS owns the location. A typed position is sent only when
    // the admin chose "Set by hand", and is then marked manual.
    if (d.location_manual) {
      if (d.last_known_lat !== undefined) patch.last_known_lat = d.last_known_lat === "" ? null : Number(d.last_known_lat)
      if (d.last_known_lng !== undefined) patch.last_known_lng = d.last_known_lng === "" ? null : Number(d.last_known_lng)
      patch.location_source = 'manual'
      patch.location_updated_at = new Date().toISOString()
    }

    // Operational params
    if (d.minutes_per_acre !== undefined) patch.minutes_per_acre = Number(d.minutes_per_acre)
    if (d.station_refill_time_mins !== undefined) patch.station_refill_time_mins = Number(d.station_refill_time_mins)
    if (d.base_setup_time_mins !== undefined) patch.base_setup_time_mins = Number(d.base_setup_time_mins)
    if (d.operation_mode !== undefined) patch.operation_mode = d.operation_mode
    if (d.price_per_acre !== undefined) patch.price_per_acre = Number(d.price_per_acre)
    if (d.daily_start_time !== undefined) patch.daily_start_time = d.daily_start_time
    if (d.daily_end_time !== undefined) patch.daily_end_time = d.daily_end_time
    if (d.cover_open_time) patch.cover_open_time = d.cover_open_time
    if (d.area_per_refill !== undefined) patch.area_per_refill = Number(d.area_per_refill)
    // Charging on the landing pad
    if (d.pad_auto_charge !== undefined) patch.pad_auto_charge = !!d.pad_auto_charge
    if (d.pad_charge_start_delay_s !== undefined && d.pad_charge_start_delay_s !== '')
      patch.pad_charge_start_delay_s = Number(d.pad_charge_start_delay_s)
    if (d.pad_charge_stop_before_arm_s !== undefined && d.pad_charge_stop_before_arm_s !== '')
      patch.pad_charge_stop_before_arm_s = Number(d.pad_charge_stop_before_arm_s)

    const { error } = await supabase.from('base_stations').update(patch).eq('station_id', id)
    if (error) throw error
  },

  deleteStation: async (id: number) => {
    const { error } = await supabase.from('base_stations').delete().eq('station_id', id)
    if (error) throw error
  },

  getStationHealth: async (id: number) => {
    const { data, error } = await supabase
      .from('station_health_logs')
      .select('*')
      .eq('station_id', id)
      .order('timestamp', { ascending: false })
      .limit(1)
      .single()

    if (error && error.code !== 'PGRST116') throw error

    // Also get station basic info
    const { data: station } = await supabase
      .from('base_stations')
      .select('station_id, station_serial_no, status')
      .eq('station_id', id)
      .single()

    if (!data) {
      return {
        station_id: id,
        station_serial_no: station?.station_serial_no ?? '',
        status: station?.status ?? 'Offline',
        last_health_ts: null,
        water_tank_empty: null,
        flow_rate_per_min: null,
        cartridge_levels: null,
        charging_slots: null,
        station_online: false,
      }
    }

    const lastTs = new Date(data.timestamp).getTime()
    const stationOnline = Date.now() - lastTs < 30_000  // online if last update < 30s ago

    return {
      station_id: data.station_id,
      station_serial_no: station?.station_serial_no ?? '',
      status: station?.status ?? 'Active',
      last_health_ts: data.timestamp,
      water_tank_empty: data.water_tank_empty,
      flow_rate_per_min: data.flow_rate_per_min,
      cartridge_levels: data.cartridge_levels_json,
      charging_slots: data.charging_slots_status,
      station_online: stationOnline,
    }
  },

  // ── Drones ────────────────────────────────────────────────────────────────

  listDrones: async () => {
    const { data, error } = await supabase
      .from('drones')
      .select('*')
      .order('drone_id', { ascending: true })
    if (error) throw error
    return data ?? []
  },

  createDrone: async (d: any) => {
    const { data, error } = await supabase.from('drones').insert(d).select().single()
    if (error) throw error
    return data
  },

  updateDrone: async (id: number, d: any) => {
    const { error } = await supabase.from('drones').update(d).eq('drone_id', id)
    if (error) throw error
  },

  deleteDrone: async (id: number) => {
    const { error } = await supabase.from('drones').delete().eq('drone_id', id)
    if (error) throw error
  },

  // ── Batteries ─────────────────────────────────────────────────────────────

  listBatteries: async () => {
    const { data, error } = await supabase
      .from('batteries')
      .select('*, base_stations(station_serial_no)')
      .order('battery_id', { ascending: true })
    if (error) throw error
    return data ?? []
  },

  createBattery: async (d: any) => {
    const { data, error } = await supabase.from('batteries').insert(d).select().single()
    if (error) throw error
    return data
  },

  updateBattery: async (id: number, d: any) => {
    const { error } = await supabase.from('batteries').update(d).eq('battery_id', id)
    if (error) throw error
  },

  deleteBattery: async (id: number) => {
    const { error } = await supabase.from('batteries').delete().eq('battery_id', id)
    if (error) throw error
  },

  getBatteryDetail: async (id: number) => {
    const { data, error } = await supabase
      .from('batteries')
      .select('*, base_stations(station_serial_no, status)')
      .eq('battery_id', id)
      .single()
    if (error) throw error
    return { ...data, station_serial_no: one<{ station_serial_no: string }>(data.base_stations)?.station_serial_no ?? null }
  },

  // ── Users ─────────────────────────────────────────────────────────────────

  /** Every account once, with the role it has today. The name and mobile number
   *  live in the profile for that role; an account that changed role has two. */
  listUsers: async (role?: string): Promise<UserRow[]> => {
    let query = supabase
      .from('accounts')
      .select(`
        account_id, username, role, is_active, created_at,
        farmers(full_name, mobile_number),
        operators(full_name, mobile_number)
      `)
    if (role) query = query.eq('role', role)

    const { data, error } = await query
    if (error) throw error
    return (data ?? [])
      .map(({ farmers, operators, ...account }) => {
        const profile = one<Profile>(account.role === 'Operator' ? operators : farmers)
        return {
          ...account,
          full_name: profile?.full_name ?? null,
          mobile_number: profile?.mobile_number ?? null,
        }
      })
      .sort((a, b) => (a.full_name || a.username).localeCompare(b.full_name || b.username))
  },

  listFarmers: async (): Promise<FarmerRow[]> => {
    const { data, error } = await supabase
      .from('farmers')
      .select('farmer_id, full_name, mobile_number, accounts(is_active, created_at)')
      .order('full_name', { ascending: true })
    if (error) throw error
    return (data ?? []).map(({ accounts, ...farmer }) => {
      const account = one<{ is_active: boolean; created_at: string }>(accounts)
      return {
        ...farmer,
        is_active: account?.is_active ?? true,
        created_at: account?.created_at ?? null,
      }
    })
  },

  deactivateUser: async (id: string) => {
    const { error } = await supabase.from('accounts').update({ is_active: false }).eq('account_id', id)
    if (error) throw error
  },

  activateUser: async (id: string) => {
    const { error } = await supabase.from('accounts').update({ is_active: true }).eq('account_id', id)
    if (error) throw error
  },

  createOperator: (d: unknown) =>
    authPost('admin-users', { action: 'create', ...(d as Record<string, unknown>) }),

  assignOperator: (d: { operator_id: string; station_id: number | null }) =>
    authPost('admin-users', { action: 'update',
      id: d.operator_id,
      assigned_base_station_id: d.station_id }),

  updateOperator: (id: string, d: {
    full_name?: string; mobile_number?: string; email?: string | null
    address?: string | null; assigned_base_station_id?: number | null
    station_ids?: number[]
    password?: string
  }) => authPost('admin-users', { action: 'update', id, ...d }),

  deleteOperator: (id: string) =>
    authPost('admin-users', { action: 'delete', id }),

  // ── Bookings ──────────────────────────────────────────────────────────────

  listBookings: async (params?: { service_status?: string; from_date?: string; to_date?: string }) => {
    let query = supabase
      .from('bookings')
      .select(`
        booking_id, station_id, drone_id, service_status, scheduled_start, scheduled_end,
        actual_start, actual_end, total_cost, created_at, notes,
        farmers(full_name, mobile_number),
        drones(drone_serial_no),
        base_stations(station_id, station_serial_no),
        booking_fields(spray_order, crop_variety, planting_date, fields(field_id, field_name, area_acres)),
        job_configurations(*)
      `)
      .order('scheduled_start', { ascending: false })

    if (params?.service_status) query = query.eq('service_status', params.service_status)
    if (params?.from_date) query = query.gte('scheduled_start', istDate(params.from_date).start)
    if (params?.to_date) query = query.lt('scheduled_start', istDate(params.to_date).end)

    const { data, error } = await query
    if (error) throw error
    
    return (data ?? []).map((b: any) => ({
      ...b,
      farmers:       one(b.farmers),
      drones:        one(b.drones),
      base_stations: one(b.base_stations),
    }))
  },

  cancelBooking: async (b: { booking_id: number; notes: string | null }, reason: string) => {
    const { error } = await supabase.from('bookings').update({
      service_status: 'Cancelled',
      ...(reason && { notes: notesWithReason(b.notes, reason) }),
    }).eq('booking_id', b.booking_id)
    if (error) throw error
  },

  holdBooking: async (b: { booking_id: number; notes: string | null }, reason: string) => {
    const { error } = await supabase.from('bookings').update({
      service_status: 'On_Hold',
      ...(reason && { notes: notesWithReason(b.notes, reason) }),
    }).eq('booking_id', b.booking_id)
    if (error) throw error
  },

  releaseBooking: async (id: number) => {
    const { error } = await supabase.from('bookings').update({ service_status: 'Confirmed' }).eq('booking_id', id)
    if (error) throw error
  },

  // ── Farmers ───────────────────────────────────────────────────────────────

  getFarmerDetail: async (id: string): Promise<any> => {
    const { data, error } = await supabase
      .from('farmers')
      .select(`
        farmer_id, full_name, mobile_number, email, address, wallet_balance,
        accounts(username, is_active, created_at),
        bookings(
          booking_id, station_id, drone_id, service_status, scheduled_start, scheduled_end, total_cost, notes,
          created_at, booking_fields(spray_order)
        ),
        fields(*, base_stations!fields_station_id_fkey(station_serial_no))
      `)
      .eq('farmer_id', id)
      .single()
    if (error) throw error

    const acc = one<{ username: string; is_active: boolean; created_at: string }>(data.accounts)

    return {
      farmer_id: data.farmer_id,
      full_name: data.full_name,
      mobile_number: data.mobile_number,
      email: data.email,
      address: data.address,
      wallet_balance: Number(data.wallet_balance),
      username: acc?.username ?? '',
      is_active: acc?.is_active ?? true,
      created_at: acc?.created_at ?? '',
      bookings: (data.bookings ?? []).map((b: any) => ({
        ...b,
        fields_count: b.booking_fields.length,
      })),
      fields: (data.fields ?? []).map((f: any) => {
        return {
          ...f,
          station_serial_no: one<{ station_serial_no: string }>(f.base_stations)?.station_serial_no ?? null,
          has_missions: !!(f.base_to_field_file_path && f.field_to_base_file_path && f.mission_file_path)
        }
      })
    }
  },

  updateFarmerWallet: async (id: string, newBalance: number) => {
    const { data: farmer, error: readError } = await supabase
      .from('farmers')
      .select('wallet_balance')
      .eq('farmer_id', id)
      .single()
    if (readError) throw readError

    const { error } = await supabase.from('farmers').update({ wallet_balance: newBalance }).eq('farmer_id', id)
    if (error) throw error

    const delta = newBalance - Number(farmer.wallet_balance)
    const { error: historyError } = await supabase.from('wallet_transactions').insert({
      farmer_id: id,
      type: delta >= 0 ? 'Deposit' : 'Withdrawal',
      amount: Math.abs(delta),
      reference_id: 'Admin adjustment',
    })
    if (historyError) {
      throw new Error("The balance was changed, but the change is missing from the farmer's transaction history.")
    }
  },

  // ── Field management ──────────────────────────────────────────────────────

  updateFieldStation: async (fieldId: number, stationId: number | null) => {
    const { error } = await supabase.from('fields').update({ station_id: stationId }).eq('field_id', fieldId)
    if (error) throw error
  },

  uploadFieldMissions: async (fieldId: number, fd: FormData) => {
    const patch: Record<string, string | null> = {}
    const keys = ['base_to_field', 'field_to_base', 'polygon_spray', 'exclusion']
    
    // Map of FormData keys to DB column names
    const colMap: Record<string, string> = {
      'base_to_field': 'base_to_field_file_path',
      'field_to_base': 'field_to_base_file_path',
      'polygon_spray': 'mission_file_path',
      'exclusion':     'exclusion_file_path'
    }

    for (const key of keys) {
      const file = fd.get(key) as File | null
      if (file && file.size > 0) {
        const ext = file.name.split('.').pop() || 'waypoints'
        const path = `field_${fieldId}/${key}_${Date.now()}.${ext}`
        
        const { error: uploadErr } = await supabase.storage
          .from('missions')
          .upload(path, file, { upsert: true })
        
        if (uploadErr) throw new Error(`Upload failed for ${key}: ${uploadErr.message}`)
        patch[colMap[key]] = path
      }
    }

    if (Object.keys(patch).length > 0) {
      const { error: updateErr } = await supabase
        .from('fields')
        .update(patch)
        .eq('field_id', fieldId)
      if (updateErr) throw new Error(`DB update failed: ${updateErr.message}`)
    }
  },

  getMissionDownloadUrl: async (path: string) => {
    // Return a signed URL valid for 1 hour
    const { data, error } = await supabase.storage
      .from('missions')
      .createSignedUrl(path, 3600)
    if (error) throw error
    return data.signedUrl
  },

  // ── Settings ──────────────────────────────────────────────────────────────

  /** Are the Razorpay secrets in place on the server? Their values are never sent. */
  getPaymentStatus: (): Promise<PaymentStatus> => authPost('admin-assets', { action: 'payment_status' }),
}
