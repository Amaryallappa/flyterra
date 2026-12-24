/**
 * Flight rules of one drone (drone_rules, scope 'drone'), edited in
 * Admin -> Drones -> Add / Edit. Each drone has its own row; a new drone starts
 * from the global row.
 */
import type { DroneRules } from '@/api/chemicals'

export function num(v: number | string | null | undefined, fallback = 0): number {
  const x = typeof v === 'string' ? parseFloat(v) : v
  return x == null || !Number.isFinite(x) ? fallback : x
}

export interface RulesForm {
  spray_altitude_m: string
  transit_altitude_m: string
  max_altitude_m: string
  spray_speed_mps: string
  transit_speed_mps: string
  swath_width_m: string
  swath_overlap_pct: string
  headland_m: string
  tank_capacity_l: string
  spray_rate_l_per_acre: string
  min_battery_pct_takeoff: string
  rtl_battery_pct: string
  max_wind_mps: string
  max_rain_mm_hr: string
  geofence_radius_m: string
  max_distance_from_base_m: string
  daylight_only: boolean
  require_operator_launch_approval: boolean
}

export function rulesToForm(r: DroneRules): RulesForm {
  const s = (v: number | string) => String(num(v))
  return {
    spray_altitude_m: s(r.spray_altitude_m),
    transit_altitude_m: s(r.transit_altitude_m),
    max_altitude_m: s(r.max_altitude_m),
    spray_speed_mps: s(r.spray_speed_mps),
    transit_speed_mps: s(r.transit_speed_mps),
    swath_width_m: s(r.swath_width_m),
    swath_overlap_pct: s(r.swath_overlap_pct),
    headland_m: s(r.headland_m),
    tank_capacity_l: s(r.tank_capacity_l),
    spray_rate_l_per_acre: s(r.spray_rate_l_per_acre),
    min_battery_pct_takeoff: s(r.min_battery_pct_takeoff),
    rtl_battery_pct: s(r.rtl_battery_pct),
    max_wind_mps: s(r.max_wind_mps),
    max_rain_mm_hr: s(r.max_rain_mm_hr),
    geofence_radius_m: s(r.geofence_radius_m),
    max_distance_from_base_m: s(r.max_distance_from_base_m),
    daylight_only: r.daylight_only,
    require_operator_launch_approval: r.require_operator_launch_approval,
  }
}

/** Mirrors the `drone_rules_alt` CHECK constraint, plus the obvious physical
 *  sanity each field needs. Returns the first problem in plain words. */
export function validateRules(f: RulesForm): string | null {
  const fields: [keyof RulesForm, string, number, number][] = [
    ['spray_altitude_m', 'Spray altitude', 0.5, 400],
    ['transit_altitude_m', 'Transit altitude', 1, 400],
    ['max_altitude_m', 'Maximum altitude', 1, 400],
    ['spray_speed_mps', 'Spray speed', 0.1, 30],
    ['transit_speed_mps', 'Transit speed', 0.1, 40],
    ['swath_width_m', 'Swath width', 0.5, 30],
    ['swath_overlap_pct', 'Swath overlap', 0, 90],
    ['headland_m', 'Headland', 0, 50],
    ['tank_capacity_l', 'Tank capacity', 1, 200],
    ['spray_rate_l_per_acre', 'Spray rate', 0.5, 200],
    ['min_battery_pct_takeoff', 'Minimum battery to take off', 0, 100],
    ['rtl_battery_pct', 'Return-to-launch battery', 0, 100],
    ['max_wind_mps', 'Maximum wind', 0, 30],
    ['max_rain_mm_hr', 'Maximum rain', 0, 50],
    ['geofence_radius_m', 'Geofence radius', 1, 100_000],
    ['max_distance_from_base_m', 'Maximum distance from base', 1, 100_000],
  ]
  for (const [key, label, min, max] of fields) {
    const raw = String(f[key])
    const v = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(v)) return `${label} must be a number.`
    if (v < min || v > max) return `${label} of ${v} is outside the workable range ${min} – ${max}.`
  }

  const spray = Number(f.spray_altitude_m)
  const transit = Number(f.transit_altitude_m)
  const maxAlt = Number(f.max_altitude_m)
  if (!(spray < transit))
    return `Spray altitude (${spray} m) must be below transit altitude (${transit} m) — the drone climbs before it flies out.`
  if (!(transit <= maxAlt))
    return `Transit altitude (${transit} m) cannot be above the maximum altitude (${maxAlt} m).`

  for (const [key, label] of [['min_battery_pct_takeoff', 'Minimum battery to take off'], ['rtl_battery_pct', 'Return-to-launch battery']] as const) {
    const v = Number(f[key])
    if (!Number.isInteger(v)) return `${label} must be a whole percentage.`
  }
  if (Number(f.rtl_battery_pct) >= Number(f.min_battery_pct_takeoff))
    return `Return-home battery (${f.rtl_battery_pct}%) must be lower than the battery needed to take off (${f.min_battery_pct_takeoff}%).`
  return null
}


/** Numbers back from the form, ready to save. */
export function formToRules(f: RulesForm): Partial<DroneRules> {
  const n = (v: string) => Number(v)
  return {
    spray_altitude_m: n(f.spray_altitude_m), transit_altitude_m: n(f.transit_altitude_m),
    max_altitude_m: n(f.max_altitude_m), spray_speed_mps: n(f.spray_speed_mps),
    transit_speed_mps: n(f.transit_speed_mps), swath_width_m: n(f.swath_width_m),
    swath_overlap_pct: n(f.swath_overlap_pct), headland_m: n(f.headland_m),
    tank_capacity_l: n(f.tank_capacity_l), spray_rate_l_per_acre: n(f.spray_rate_l_per_acre),
    min_battery_pct_takeoff: n(f.min_battery_pct_takeoff), rtl_battery_pct: n(f.rtl_battery_pct),
    max_wind_mps: n(f.max_wind_mps), max_rain_mm_hr: n(f.max_rain_mm_hr),
    geofence_radius_m: n(f.geofence_radius_m), max_distance_from_base_m: n(f.max_distance_from_base_m),
    daylight_only: !!f.daylight_only, require_operator_launch_approval: !!f.require_operator_launch_approval,
  }
}

/** The form fields, grouped as they appear in the Drone form. */
export const RULE_FIELDS: Array<{ title: string; fields: Array<[keyof RulesForm, string, string, string?]> }> = [
  { title: 'Battery', fields: [
    ['min_battery_pct_takeoff', 'Battery needed to take off', '%', 'The drone will not start a flight below this.'],
    ['rtl_battery_pct', 'Return home at battery', '%', 'Stops spraying, marks the spot and flies home. Must be lower than take-off.'],
  ] },
  { title: 'Height and speed', fields: [
    ['spray_altitude_m', 'Spray height', 'm'], ['transit_altitude_m', 'Transit height', 'm'],
    ['max_altitude_m', 'Maximum height', 'm'], ['spray_speed_mps', 'Spray speed', 'm/s'],
    ['transit_speed_mps', 'Transit speed', 'm/s'],
  ] },
  { title: 'Spray pattern', fields: [
    ['swath_width_m', 'Swath width', 'm'], ['swath_overlap_pct', 'Swath overlap', '%'],
    ['headland_m', 'Headland', 'm'], ['tank_capacity_l', 'Tank capacity', 'L'],
    ['spray_rate_l_per_acre', 'Spray rate', 'L/acre'],
  ] },
  { title: 'Weather and distance', fields: [
    ['max_wind_mps', 'Maximum wind', 'm/s'], ['max_rain_mm_hr', 'Maximum rain', 'mm/h'],
    ['geofence_radius_m', 'Geofence radius', 'm'], ['max_distance_from_base_m', 'Maximum distance from base', 'm'],
  ] },
]
