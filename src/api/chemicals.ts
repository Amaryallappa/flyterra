/**
 * Chemical dosing, station cartridges and dose verification.
 *
 * These go straight to Supabase (not through the Netlify functions) because
 * row-level security already restricts every one of these tables to the right
 * role: chemicals and rules are readable by any signed-in user and writable only
 * by Admin, tank contents and the dispense audit trail are staff-only.
 */
import { supabase } from './supabase'

/* ------------------------------------------------------------------ types */

export interface Chemical {
  chemical_id: number
  chemical_name: string
  trade_name: string | null
  chemical_type: string
  formulation: string | null
  /** Specific gravity. The base station divides the load-cell weight drop by
   *  this to work out how much it really dispensed, so a wrong value here
   *  silently corrupts the dose check. */
  density_kg_per_l: number
  density_source: string | null
  default_ml_per_acre: number
  min_ml_per_acre: number | null
  max_ml_per_acre: number | null
  price_per_litre: number
  /** False for dry powders (WP/WG/SP) that cannot go through a peristaltic
   *  pump undiluted and must be pre-slurried by hand. */
  is_pumpable: boolean
  reentry_hours: number | null
  phi_days: number | null
  hazard_class: string | null
  notes: string | null
  is_active: boolean
  updated_at: string
}

export interface StationTank {
  tank_id: number
  station_id: number
  tank_index: number
  chemical_id: number | null
  capacity_ml: number
  current_volume_ml: number
  low_level_ml: number
  pump_steps_per_ml: number
  pump_max_ml_per_min: number
  tare_weight_g: number
  scale_counts_per_g: number | null
  last_weight_g: number | null
  last_weight_at: string | null
  last_calibrated_at: string | null
  is_enabled: boolean
  notes: string | null
  chemicals?: Pick<Chemical, 'chemical_name' | 'density_kg_per_l' | 'is_pumpable'> | null
}

export type DispenseVerdict = 'Verified' | 'Deviation_Warning' | 'Failed' | 'Aborted'

export interface DispenseLog {
  dispense_id: number
  operation_id: number | null
  booking_id: number | null
  station_id: number
  tank_id: number | null
  chemical_id: number | null
  kind: 'Chemical' | 'Water' | 'Flush_Water'
  refill_cycle: number
  requested_ml: number
  steps_commanded: number | null
  steps_actual: number | null
  pump_steps_per_ml: number | null
  volume_by_steps_ml: number | null
  weight_before_g: number | null
  weight_after_g: number | null
  density_kg_per_l: number | null
  volume_by_weight_ml: number | null
  deviation_ml: number | null
  deviation_percent: number | null
  tolerance_percent: number
  hard_limit_percent: number
  verdict: DispenseVerdict
  failure_reason: string | null
  duration_ms: number | null
  started_at: string
  chemicals?: Pick<Chemical, 'chemical_name'> | null
  station_tanks?: Pick<StationTank, 'tank_index'> | null
}

export interface DroneRules {
  rule_id: number
  scope: string
  spray_altitude_m: number
  transit_altitude_m: number
  max_altitude_m: number
  spray_speed_mps: number
  transit_speed_mps: number
  swath_width_m: number
  swath_overlap_pct: number
  headland_m: number
  tank_capacity_l: number
  spray_rate_l_per_acre: number
  min_battery_pct_takeoff: number
  rtl_battery_pct: number
  max_wind_mps: number
  max_rain_mm_hr: number
  geofence_radius_m: number
  max_distance_from_base_m: number
  daylight_only: boolean
  require_operator_launch_approval: boolean
  updated_at: string
}

export interface PricingRules {
  pricing_id: number
  scope: string
  price_per_acre: number
  min_charge: number
  min_billable_acres: number
  chemical_markup_pct: number
  travel_charge_per_km: number
  gst_percent: number
  is_active: boolean
  updated_at: string
}

/** A chemical's density is only trustworthy once someone has checked it
 *  against the supplier's technical data sheet. Everything seeded by the
 *  migration is still carrying the placeholder note. */
export function densityUnconfirmed(c: Pick<Chemical, 'density_source'>): boolean {
  return /CONFIRM WITH SUPPLIER TDS/i.test(c.density_source ?? '')
}

/** Throw on a Supabase error, and on a null payload where a row was expected.
 *  Taking `data: T | null` (rather than widening T to include null) makes T
 *  infer as the row type itself, so callers get `Chemical`, not `Chemical | null`. */
function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw res.error
  if (res.data === null || res.data === undefined) {
    throw new Error('We could not find that record. It may have been removed.')
  }
  return res.data
}

/* ------------------------------------------------------------------- api */

export const chemicalsApi = {
  async list(includeInactive = false): Promise<Chemical[]> {
    let q = supabase.from('chemicals').select('*')
      .order('chemical_type').order('chemical_name')
    if (!includeInactive) q = q.eq('is_active', true)
    return unwrap<Chemical[]>(await q) ?? []
  },

  async create(row: Partial<Chemical>): Promise<Chemical> {
    return unwrap<Chemical>(await supabase.from('chemicals').insert(row).select().single())
  },

  async update(id: number, patch: Partial<Chemical>): Promise<Chemical> {
    return unwrap<Chemical>(await supabase.from('chemicals').update(patch)
      .eq('chemical_id', id).select().single())
  },

  async remove(id: number): Promise<void> {
    // Soft delete: a chemical referenced by a past booking must not vanish from
    // the audit trail, and booking_chemicals has ON DELETE RESTRICT.
    unwrap<Chemical[]>(await supabase.from('chemicals').update({ is_active: false })
      .eq('chemical_id', id).select())
  },
}

export const tanksApi = {
  async listByStation(stationId: number): Promise<StationTank[]> {
    return unwrap<StationTank[]>(await supabase.from('station_tanks')
      .select('*, chemicals(chemical_name, density_kg_per_l, is_pumpable)')
      .eq('station_id', stationId).order('tank_index')) ?? []
  },

  async update(tankId: number, patch: Partial<StationTank>): Promise<StationTank> {
    return unwrap<StationTank>(await supabase.from('station_tanks').update(patch)
      .eq('tank_id', tankId).select().single())
  },
}

export const verificationApi = {
  async list(opts: { stationId?: number; verdict?: DispenseVerdict; limit?: number } = {}): Promise<DispenseLog[]> {
    let q = supabase.from('dispense_logs')
      .select('*, chemicals(chemical_name), station_tanks(tank_index)')
      .order('started_at', { ascending: false })
      .limit(opts.limit ?? 300)
    if (opts.stationId) q = q.eq('station_id', opts.stationId)
    if (opts.verdict) q = q.eq('verdict', opts.verdict)
    return unwrap<DispenseLog[]>(await q) ?? []
  },
}

export const rulesApi = {
  /** The global row: the starting values a new drone copies. */
  async get(): Promise<DroneRules | null> {
    const rows = unwrap<DroneRules[]>(await supabase.from('drone_rules').select('*')
      .eq('scope', 'global').limit(1))
    return rows?.[0] ?? null
  },
  /** One drone's own rules (Admin -> Drones -> edit), else the global row. */
  async forDrone(droneId: number | null | undefined): Promise<DroneRules | null> {
    if (droneId != null) {
      const rows = unwrap<DroneRules[]>(await supabase.from('drone_rules').select('*')
        .eq('scope', 'drone').eq('drone_id', droneId).limit(1))
      if (rows?.[0]) return rows[0]
    }
    return rulesApi.get()
  },
  /** The rules of the first active drone at a station, else the global row. */
  async forStation(stationId: number | null | undefined): Promise<DroneRules | null> {
    if (stationId != null) {
      const drones = unwrap<Array<{ drone_id: number }>>(await supabase.from('drones').select('drone_id')
        .eq('station_id', stationId).eq('status', 'Active').order('drone_id').limit(1))
      if (drones?.[0]) return rulesApi.forDrone(drones[0].drone_id)
    }
    return rulesApi.get()
  },
  /** Save one drone's rules (creates its row if it has none). */
  async saveForDrone(droneId: number, patch: Partial<DroneRules>): Promise<void> {
    const existing = unwrap<Array<{ rule_id: number }>>(await supabase.from('drone_rules').select('rule_id')
      .eq('scope', 'drone').eq('drone_id', droneId).limit(1))
    if (existing?.[0]) {
      unwrap(await supabase.from('drone_rules').update(patch).eq('rule_id', existing[0].rule_id).select())
    } else {
      unwrap(await supabase.from('drone_rules').insert({ ...patch, scope: 'drone', drone_id: droneId }).select())
    }
  },
  async save(id: number, patch: Partial<DroneRules>): Promise<DroneRules> {
    return unwrap<DroneRules>(await supabase.from('drone_rules').update(patch)
      .eq('rule_id', id).select().single())
  },
  async getPricing(): Promise<PricingRules | null> {
    const rows = unwrap<PricingRules[]>(await supabase.from('pricing_rules').select('*')
      .eq('scope', 'global').eq('is_active', true)
      .order('effective_from', { ascending: false }).limit(1))
    return rows?.[0] ?? null
  },
}

/* ------------------------------------------------------- booking helpers */

export interface QuoteLine {
  chemical_id: number
  chemical_name: string
  ml_per_acre: number
  total_ml: number
  total_litres: number
  price_per_litre: number
  line_cost: number
  is_pumpable: boolean
  within_label_rate: boolean
}

export interface Quote {
  error?: string
  total_acres: number
  billable_acres: number
  price_per_acre: number
  /** Billable acres x price per acre, before the minimum charge. */
  area_cost: number
  min_charge: number
  /** True when `service_cost` is the minimum charge, not `area_cost`. */
  min_charge_applied: boolean
  min_billable_acres: number
  /** True when the job is smaller than `min_billable_acres` and billed as that. */
  min_acres_applied: boolean
  service_cost: number
  chemical_cost: number
  chemical_lines: QuoteLine[]
  subtotal: number
  gst_percent: number
  gst_amount: number
  total_cost: number
  /** `total_cost` in paise. This is exactly what the farmer is charged. */
  total_paise: number
  spray_volume_litres: number
  tank_capacity_litres: number
  tankfuls_needed: number
  refill_trips: number
  estimated_minutes: number
}

export async function quoteSprayJob(
  fieldIds: number[],
  selections: { chemical_id: number; ml_per_acre: number }[],
  stationId?: number | null,
): Promise<Quote> {
  const { data, error } = await supabase.rpc('quote_spray_job', {
    p_field_ids: fieldIds,
    p_selections: selections,
    p_station_id: stationId ?? null,
  })
  if (error) throw error
  return data as Quote
}
