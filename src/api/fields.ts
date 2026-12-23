import { supabase } from './supabase'
import type { FieldCoverageStatus } from './coverage'

export interface FieldCreate {
  field_name: string
  crop_type: string
  boundary_coordinates: Array<{ lat: number; lng: number }> // Supabase stores JSONB
  area_acres: number
}

export interface Field {
  field_id: number
  field_name: string
  crop_type: string
  area_acres: number
  boundary_coordinates: Array<{ lat: number; lng: number }>
  is_verified: boolean
  verification_date?: string
  station_id: number | null
  created_at: string
  /** Set by the BEFORE INSERT trigger on `fields`, not by the client: which
   *  base station took this field on, if any. A field outside every station's
   *  service area is still stored — it just cannot be scheduled. */
  coverage_status: FieldCoverageStatus
  nearest_station_id: number | null
  distance_to_station_m: number | null
  coverage_checked_at: string | null
  /** Only present on reads that join the station in. */
  base_stations?: { station_serial_no?: string; status?: string } | null
}

/** A field can only be booked once a base station serves it AND an operator has
 *  been out to verify it. Both gates, in one place, so the dashboard, the field
 *  list and the booking wizard cannot disagree. */
export function isBookable(f: Pick<Field, 'is_verified' | 'coverage_status' | 'station_id'>): boolean {
  return f.is_verified && f.coverage_status === 'Covered' && f.station_id != null
}

/** Why `isBookable` said no, phrased for the farmer. Null when it said yes. */
export function notBookableReason(
  f: Pick<Field, 'is_verified' | 'coverage_status' | 'station_id'>,
): string | null {
  if (f.coverage_status === 'Outside_Coverage' || (f.coverage_status === 'Covered' && f.station_id == null)) {
    return 'We do not serve this area yet — our team has been notified and will contact you.'
  }
  if (f.coverage_status === 'Pending') {
    return 'We are still working out which base station serves this field.'
  }
  if (!f.is_verified) {
    return 'Waiting for our operator to visit and verify this field.'
  }
  return null
}

export const fieldsApi = {
  list: async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')
    const { data, error } = await supabase
      .from('fields')
      .select('*')
      .eq('farmer_id', session.user.id) // Only show the logged-in user's fields
      .order('created_at', { ascending: false })
    if (error) throw error
    return data as Field[]
  },

  /** Fields the farmer can actually book: verified, inside a station's service
   *  area, and that station currently Active. The coverage filter is what stops
   *  the booking wizard offering a field the drone has no base to fly from. */
  listVerified: async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')

    // We use !inner join to filter the fields themselves by the station's status
    const { data, error } = await supabase
      .from('fields')
      .select('*, base_stations!fields_station_id_fkey!inner(station_serial_no, status)')
      .eq('farmer_id', session.user.id) // Only show the logged-in user's fields
      .eq('is_verified', true)
      .eq('coverage_status', 'Covered')
      .eq('base_stations.status', 'Active')
      .order('created_at', { ascending: false })
    if (error) throw error
    return data as Field[]
  },

  get: async (id: number) => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')

    const { data, error } = await supabase
      .from('fields')
      .select('*')
      .eq('field_id', id)
      .eq('farmer_id', session.user.id) // Security: verify ownership
      .single()
    if (error) throw error
    return data as Field
  },

  create: async (payload: FieldCreate) => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')
    const { data, error } = await supabase
      .from('fields')
      .insert({ ...payload, farmer_id: session.user.id })
      .select()
      .single()
    if (error) throw error
    return data as Field
  },

  delete: async (id: number) => {
    const { error } = await supabase
      .from('fields')
      .delete()
      .eq('field_id', id)
    if (error) throw error
  },
}

