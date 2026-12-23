/**
 * Every price an admin sets, and where it lives:
 *   - price per acre  → base_stations.price_per_acre
 *   - price per litre → chemicals.price_per_litre
 *   - GST, minimums and markup → the global row of pricing_rules
 *
 * The farmer's price is always worked out by `quote_spray_job` in the database.
 * Nothing here repeats that sum. Row-level security lets only an admin write.
 */
import { supabase } from './supabase'
import type { PricingRules } from './chemicals'

export interface StationPrice {
  station_id: number
  station_serial_no: string
  status: string
  price_per_acre: number | null
}

export interface ChemicalPrice {
  chemical_id: number
  chemical_name: string
  chemical_type: string
  price_per_litre: number
  default_ml_per_acre: number
  min_ml_per_acre: number | null
  max_ml_per_acre: number | null
  updated_at: string
}

export interface ExampleField {
  field_id: number
  field_name: string
  area_acres: number
}

export type Charges = Pick<PricingRules, 'gst_percent' | 'min_charge' | 'min_billable_acres' | 'chemical_markup_pct'>

export const pricesApi = {
  async stations(): Promise<StationPrice[]> {
    const { data, error } = await supabase.from('base_stations')
      .select('station_id, station_serial_no, status, price_per_acre').order('station_id')
    if (error) throw error
    return data
  },

  async chemicals(): Promise<ChemicalPrice[]> {
    const { data, error } = await supabase.from('chemicals')
      .select('chemical_id, chemical_name, chemical_type, price_per_litre, default_ml_per_acre, min_ml_per_acre, max_ml_per_acre, updated_at')
      .eq('is_active', true).order('chemical_type').order('chemical_name')
    if (error) throw error
    return data
  },

  /** Any registered fields: the worked example needs one, because the database
   *  prices a field, not a typed-in number of acres. */
  async exampleFields(): Promise<ExampleField[]> {
    const { data, error } = await supabase.from('fields')
      .select('field_id, field_name, area_acres').gt('area_acres', 0).order('area_acres').limit(200)
    if (error) throw error
    return data
  },

  // `.single()` makes a write that row-level security ignored an error, rather
  // than a "saved" message for something that did not change.
  async saveStation(id: number, price: number): Promise<void> {
    const { error } = await supabase.from('base_stations')
      .update({ price_per_acre: price }).eq('station_id', id).select('station_id').single()
    if (error) throw error
  },

  async saveChemical(id: number, price: number): Promise<void> {
    const { error } = await supabase.from('chemicals')
      .update({ price_per_litre: price }).eq('chemical_id', id).select('chemical_id').single()
    if (error) throw error
  },

  async saveCharges(pricingId: number, patch: Partial<Charges>): Promise<void> {
    const { error } = await supabase.from('pricing_rules')
      .update(patch).eq('pricing_id', pricingId).select('pricing_id').single()
    if (error) throw error
  },
}
