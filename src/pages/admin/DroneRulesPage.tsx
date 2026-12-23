import { Link } from 'react-router-dom'
import { useEffect, useState, type ReactNode } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import {
  Loader2, AlertTriangle, Save, Mountain, Wind, Ruler, Droplets, ShieldCheck,
  IndianRupee, Info,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { rulesApi, type DroneRules } from '@/api/chemicals'
import { supabaseErrorMsg } from '@/api/supabase'
import { formatDateTimeIST } from '@/utils/format'

/* ------------------------------------------------------------------ helpers */

function num(v: number | string | null | undefined, fallback = 0): number {
  const x = typeof v === 'string' ? parseFloat(v) : v
  return x == null || !Number.isFinite(x) ? fallback : x
}

/** Job size used to explain how often the drone comes back to refill. */
const EXAMPLE_ACRES = 5

interface RulesForm {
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

function rulesToForm(r: DroneRules): RulesForm {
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
function validateRules(f: RulesForm): string | null {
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
    return `Spray altitude (${spray} m) must be below transit altitude (${transit} m) — the drone climbs before it flies out. The database enforces this with a CHECK constraint and will reject the save.`
  if (!(transit <= maxAlt))
    return `Transit altitude (${transit} m) cannot be above the maximum altitude (${maxAlt} m). The database enforces this with a CHECK constraint and will reject the save.`

  for (const [key, label] of [['min_battery_pct_takeoff', 'Minimum battery to take off'], ['rtl_battery_pct', 'Return-to-launch battery']] as const) {
    const v = Number(f[key])
    if (!Number.isInteger(v)) return `${label} must be a whole percentage.`
  }
  if (Number(f.rtl_battery_pct) >= Number(f.min_battery_pct_takeoff))
    return `Return-home battery (${f.rtl_battery_pct}%) must be lower than the battery needed to take off (${f.min_battery_pct_takeoff}%).`
  return null
}

/* -------------------------------------------------------------- small parts */

function Section({
  icon, title, hint, children,
}: { icon: ReactIcon; title: string; hint: string; children: ReactNode }) {
  const Icon = icon
  return (
    <div className="card space-y-4">
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 bg-neutral-100 border border-neutral-200 rounded-lg flex items-center justify-center shrink-0">
          <Icon size={17} className="text-neutral-700" />
        </div>
        <div>
          <h2 className="font-semibold text-gray-900">{title}</h2>
          <p className="text-xs text-gray-500">{hint}</p>
        </div>
      </div>
      {children}
    </div>
  )
}

type ReactIcon = typeof Mountain

function Field({
  label, unit, hint, children,
}: { label: string; unit: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">
        {label} <span className="text-gray-400 font-normal">({unit})</span>
      </label>
      {children}
      {hint && <p className="text-xs text-gray-400 mt-1">{hint}</p>}
    </div>
  )
}

/* --------------------------------------------------------------------- page */

export default function DroneRulesPage() {
  const qc = useQueryClient()
  const [rulesProblem, setRulesProblem] = useState<string | null>(null)

  const {
    data: rules, isLoading: rulesLoading, isError: rulesIsError, error: rulesError, refetch: refetchRules,
  } = useQuery({ queryKey: ['drone-rules'], queryFn: rulesApi.get })

  const rulesForm = useForm<RulesForm>()

  useEffect(() => { if (rules) rulesForm.reset(rulesToForm(rules)) }, [rules])

  const saveRules = useMutation({
    mutationFn: (patch: Partial<DroneRules>) => {
      if (!rules) throw new Error('No global drone_rules row to update')
      return rulesApi.save(rules.rule_id, patch)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['drone-rules'] })
      setRulesProblem(null)
      toast.success('Flight rules saved')
    },
    onError: (err: unknown) => {
      const msg = supabaseErrorMsg(err, 'The database refused the save')
      setRulesProblem(msg)
      toast.error(msg)
    },
  })

  const onSaveRules = (f: RulesForm) => {
    const problem = validateRules(f)
    if (problem) { setRulesProblem(problem); toast.error('Fix the highlighted rule first'); return }
    setRulesProblem(null)
    saveRules.mutate({
      spray_altitude_m: Number(f.spray_altitude_m),
      transit_altitude_m: Number(f.transit_altitude_m),
      max_altitude_m: Number(f.max_altitude_m),
      spray_speed_mps: Number(f.spray_speed_mps),
      transit_speed_mps: Number(f.transit_speed_mps),
      swath_width_m: Number(f.swath_width_m),
      swath_overlap_pct: Number(f.swath_overlap_pct),
      headland_m: Number(f.headland_m),
      tank_capacity_l: Number(f.tank_capacity_l),
      spray_rate_l_per_acre: Number(f.spray_rate_l_per_acre),
      min_battery_pct_takeoff: Number(f.min_battery_pct_takeoff),
      rtl_battery_pct: Number(f.rtl_battery_pct),
      max_wind_mps: Number(f.max_wind_mps),
      max_rain_mm_hr: Number(f.max_rain_mm_hr),
      geofence_radius_m: Number(f.geofence_radius_m),
      max_distance_from_base_m: Number(f.max_distance_from_base_m),
      daylight_only: f.daylight_only,
      require_operator_launch_approval: f.require_operator_launch_approval,
    })
  }

  /* ---- live derived figures -------------------------------------------- */

  const w = rulesForm.watch()
  const altOk = Number(w.spray_altitude_m) < Number(w.transit_altitude_m)
    && Number(w.transit_altitude_m) <= Number(w.max_altitude_m)
  const batteryOdd = Number(w.rtl_battery_pct) >= Number(w.min_battery_pct_takeoff)
  const acresPerTank = num(w.spray_rate_l_per_acre) > 0
    ? num(w.tank_capacity_l) / num(w.spray_rate_l_per_acre)
    : 0
  const effectiveSwath = num(w.swath_width_m) * (1 - num(w.swath_overlap_pct) / 100)

  const tankfuls = acresPerTank > 0 ? Math.max(1, Math.ceil(EXAMPLE_ACRES / acresPerTank)) : 1

  /* ---- states ----------------------------------------------------------- */

  if (rulesLoading) return (
    <div className="flex justify-center py-20"><Loader2 size={24} className="animate-spin text-brand-500" /></div>
  )

  if (rulesIsError) return (
    <div className="card border-rose-200 bg-rose-50/50">
      <div className="flex items-start gap-3">
        <AlertTriangle size={18} className="text-rose-600 mt-0.5 shrink-0" />
        <div>
          <h2 className="font-semibold text-rose-900">Could not load the flight rules</h2>
          <p className="text-sm text-rose-700 mt-1">{supabaseErrorMsg(rulesError, 'Unknown error')}</p>
          <button onClick={() => refetchRules()} className="btn-secondary mt-4 text-sm">Try again</button>
        </div>
      </div>
    </div>
  )

  if (!rules) return (
    <div className="card text-center py-14">
      <ShieldCheck size={26} className="mx-auto mb-3 text-neutral-300" />
      <p className="font-medium text-gray-700">No global flight rules row</p>
      <p className="text-sm text-gray-500 mt-1 max-w-lg mx-auto">
        Nothing in <span className="font-mono text-xs">drone_rules</span> has{' '}
        <span className="font-mono text-xs">scope = 'global'</span>. The drone and the mission
        planner both read that row, so until it exists no mission can be planned. It is created by
        the schema migration.
      </p>
    </div>
  )

  const inputCls = 'input font-mono'

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Drone rules</h1>
        <p className="text-sm text-gray-500 mt-1">
          The single global rule row every mission is planned against — altitudes, speeds, coverage
          geometry and the safety envelope. Changes apply to missions planned from now on, not to a
          flight already in the air.
        </p>
        <p className="text-xs text-gray-400 mt-1">
          Last updated {formatDateTimeIST(rules.updated_at)}
        </p>
      </div>

      {rulesProblem && (
        <div className="card border-rose-200 bg-rose-50/60 py-4">
          <div className="flex items-start gap-3 text-sm">
            <AlertTriangle size={16} className="text-rose-600 mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-rose-900">Not saved</p>
              <p className="text-rose-700">{rulesProblem}</p>
            </div>
          </div>
        </div>
      )}

      <form onSubmit={rulesForm.handleSubmit(onSaveRules)} className="space-y-5">
        {/* Altitudes */}
        <Section icon={Mountain} title="Altitudes"
          hint="Spray height, the height it transits at, and the ceiling it may never exceed.">
          <div className="grid sm:grid-cols-3 gap-4">
            <Field label="Spray altitude" unit="m above ground" hint="Height held over the crop while spraying.">
              <input {...rulesForm.register('spray_altitude_m')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Transit altitude" unit="m above ground" hint="Climb height for base → field and back.">
              <input {...rulesForm.register('transit_altitude_m')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Maximum altitude" unit="m above ground" hint="Hard ceiling; 120 m is the usual legal limit.">
              <input {...rulesForm.register('max_altitude_m')} type="number" step="0.1" className={inputCls} />
            </Field>
          </div>
          <div className={`rounded-xl p-3 text-xs flex items-start gap-2 ${
            altOk ? 'bg-neutral-50 border border-neutral-200 text-gray-500'
                  : 'bg-rose-50 border border-rose-200 text-rose-700'
          }`}>
            <Info size={13} className="mt-0.5 shrink-0" />
            <span>
              Spray &lt; transit ≤ maximum. Currently {num(w.spray_altitude_m)} &lt;{' '}
              {num(w.transit_altitude_m)} ≤ {num(w.max_altitude_m)} — {altOk ? 'valid' : 'invalid'}.
              The same rule is a CHECK constraint named{' '}
              <span className="font-mono">drone_rules_alt</span> in the database, so a bad
              combination is refused there too.
            </span>
          </div>
        </Section>

        {/* Speeds */}
        <Section icon={Wind} title="Speeds" hint="Ground speed commanded with DO_CHANGE_SPEED on each leg.">
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Spray speed" unit="m/s" hint="Slower means a heavier application per acre.">
              <input {...rulesForm.register('spray_speed_mps')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Transit speed" unit="m/s" hint="Used on the base ↔ field legs with the sprayer off.">
              <input {...rulesForm.register('transit_speed_mps')} type="number" step="0.1" className={inputCls} />
            </Field>
          </div>
        </Section>

        {/* Coverage */}
        <Section icon={Ruler} title="Coverage"
          hint="How the spray path is laid out across the field polygon.">
          <div className="grid sm:grid-cols-3 gap-4">
            <Field label="Swath width" unit="m" hint="Effective spray width of the boom.">
              <input {...rulesForm.register('swath_width_m')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Swath overlap" unit="%" hint="Overlap between neighbouring passes.">
              <input {...rulesForm.register('swath_overlap_pct')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Headland" unit="m" hint="Turn margin kept inside the field boundary.">
              <input {...rulesForm.register('headland_m')} type="number" step="0.1" className={inputCls} />
            </Field>
          </div>
          <p className="text-xs text-gray-500 bg-neutral-50 border border-neutral-200 rounded-xl p-3">
            Line spacing works out at <span className="font-mono">{effectiveSwath.toFixed(2)} m</span>{' '}
            ({num(w.swath_width_m)} m swath less {num(w.swath_overlap_pct)}% overlap).
          </p>
        </Section>

        {/* Tank */}
        <Section icon={Droplets} title="Tank"
          hint="Drone tank size and the volume laid down per acre — together these set the refill rhythm.">
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Tank capacity" unit="L" hint="The airframe's spray tank.">
              <input {...rulesForm.register('tank_capacity_l')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Spray rate" unit="L per acre" hint="Total mix volume applied per acre.">
              <input {...rulesForm.register('spray_rate_l_per_acre')} type="number" step="0.1" className={inputCls} />
            </Field>
          </div>
          <p className="text-xs text-gray-500 bg-neutral-50 border border-neutral-200 rounded-xl p-3">
            One tankful covers <span className="font-mono">{acresPerTank.toFixed(2)} acres</span>, so a{' '}
            {EXAMPLE_ACRES}-acre job needs <span className="font-mono">{tankfuls}</span> tankful
            {tankfuls > 1 ? 's' : ''} and <span className="font-mono">{Math.max(0, tankfuls - 1)}</span> return
            trip{tankfuls - 1 === 1 ? '' : 's'} to the station, each one re-dosed and re-verified.
          </p>
        </Section>

        {/* Safety */}
        <Section icon={ShieldCheck} title="Safety"
          hint="The envelope the drone refuses to fly outside of.">
          <div className="grid sm:grid-cols-3 gap-4">
            <Field label="Minimum battery to take off" unit="%" hint="Before every flight. Below this the drone waits on the pad to charge, and does not take off.">
              <input {...rulesForm.register('min_battery_pct_takeoff')} type="number" step="1" className={inputCls} />
            </Field>
            <Field label="Return-to-launch battery" unit="%" hint="In the air, at this level the drone stops spraying, marks the spot, flies home, gets a charged battery and comes back to the same spot.">
              <input {...rulesForm.register('rtl_battery_pct')} type="number" step="1" className={inputCls} />
            </Field>
            <Field label="Maximum wind" unit="m/s" hint="Above this, spray drift is unacceptable.">
              <input {...rulesForm.register('max_wind_mps')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Maximum rain" unit="mm/hr" hint="Rain washes the application off the leaf.">
              <input {...rulesForm.register('max_rain_mm_hr')} type="number" step="0.1" className={inputCls} />
            </Field>
            <Field label="Geofence radius" unit="m" hint="Fence centred on the base station.">
              <input {...rulesForm.register('geofence_radius_m')} type="number" step="1" className={inputCls} />
            </Field>
            <Field label="Maximum distance from base" unit="m" hint="Furthest a mission waypoint may sit.">
              <input {...rulesForm.register('max_distance_from_base_m')} type="number" step="1" className={inputCls} />
            </Field>
          </div>

          {batteryOdd && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-start gap-2">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              The return-to-launch threshold ({num(w.rtl_battery_pct)}%) is not below the take-off
              minimum ({num(w.min_battery_pct_takeoff)}%), so a drone could be cleared to launch and
              immediately want to come home. Lower it before saving.
            </p>
          )}

          <div className="space-y-2 pt-1">
            <label className="flex items-start gap-2.5 text-sm text-gray-700 select-none">
              <input type="checkbox" {...rulesForm.register('daylight_only')} className="rounded border-neutral-300 accent-neutral-900 mt-0.5" />
              <span>
                <span className="font-medium">Daylight only</span>
                <span className="block text-xs text-gray-500">Missions may only run between sunrise and sunset.</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-sm text-gray-700 select-none">
              <input type="checkbox" {...rulesForm.register('require_operator_launch_approval')} className="rounded border-neutral-300 accent-neutral-900 mt-0.5" />
              <span>
                <span className="font-medium">Require operator launch approval</span>
                <span className="block text-xs text-gray-500">
                  The station will not release the drone until an operator approves the launch, even
                  when every dose has been verified.
                </span>
              </span>
            </label>
          </div>
        </Section>

        <div className="flex justify-end">
          <button type="submit" disabled={saveRules.isPending} className="btn-primary flex items-center gap-2">
            {saveRules.isPending
              ? <><Loader2 size={15} className="animate-spin" /> Saving…</>
              : <><Save size={15} /> Save flight rules</>}
          </button>
        </div>
      </form>

      <Link to="/admin/prices" className="card flex items-center gap-3 hover:shadow-md transition-shadow">
        <IndianRupee size={18} className="text-neutral-500 shrink-0" aria-hidden />
        <span className="text-sm text-neutral-700">
          <span className="block font-semibold text-neutral-900">Looking for prices?</span>
          Price per acre, chemicals, GST and minimums are now on the Prices page.
        </span>
      </Link>
    </div>
  )
}
