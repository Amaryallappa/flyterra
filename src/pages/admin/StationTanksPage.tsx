import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Loader2, AlertTriangle, Check, X, Edit2, Beaker, Scale, Gauge, Radio, ShieldAlert,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { adminApi } from '@/api/admin'
import { tanksApi, chemicalsApi, type StationTank, type Chemical } from '@/api/chemicals'
import { supabaseErrorMsg } from '@/api/supabase'
import { formatDateTimeIST } from '@/utils/format'

interface Station {
  station_id: number
  station_serial_no: string
  status: string
}

/** Cartridges per base station — eight bays in the frame, four each side. */
const SLOTS = [1, 2, 3, 4, 5, 6, 7, 8]

function num(v: number | string | null | undefined, fallback = 0): number {
  const x = typeof v === 'string' ? parseFloat(v) : v
  return x == null || !Number.isFinite(x) ? fallback : x
}

const litres = (ml: number | string | null | undefined) => (num(ml) / 1000).toFixed(1)

const stamp = (iso: string | null) => (iso ? formatDateTimeIST(iso) : 'never')

const daysSince = (iso: string | null): number | null => {
  if (!iso) return null
  const ms = Date.now() - new Date(iso).getTime()
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null
}

/* -------------------------------------------------------------- level bar */

function LevelBar({ tank }: { tank: StationTank }) {
  const capacity = num(tank.capacity_ml, 1)
  const current = num(tank.current_volume_ml)
  const low = num(tank.low_level_ml)
  const pct = capacity > 0 ? Math.min(100, Math.max(0, (current / capacity) * 100)) : 0
  const isEmpty = current <= 0
  const isLow = !isEmpty && current <= low
  const colour = isEmpty ? '#9f1239' : isLow ? '#f59e0b' : '#3D3D3D'

  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-xs">
        <span className="text-gray-500">Level</span>
        <span className="font-mono text-gray-700">
          {litres(current)} / {litres(capacity)} L
          <span className="text-gray-400"> ({pct.toFixed(0)}%)</span>
        </span>
      </div>
      <div className="h-2.5 bg-neutral-100 rounded-full overflow-hidden">
        <div style={{ width: `${pct}%`, background: colour, height: '100%', borderRadius: 9999, transition: 'width .4s' }} />
      </div>
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-gray-400">low-level mark {litres(low)} L</span>
        {isEmpty
          ? <span className="badge-red">empty</span>
          : isLow
            ? <span className="badge-yellow">below low-level mark</span>
            : <span className="text-gray-400">above low-level mark</span>}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------- slot card */

function SlotCard({
  index, tank, chemicals, onSave, saving,
}: {
  index: number
  tank: StationTank | undefined
  chemicals: Chemical[]
  onSave: (tankId: number, patch: Partial<StationTank>, label: string) => void
  saving: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [steps, setSteps] = useState('')
  const [tare, setTare] = useState('')
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    if (!tank) return
    setSteps(String(num(tank.pump_steps_per_ml)))
    setTare(String(num(tank.tare_weight_g)))
  }, [tank?.tank_id, tank?.pump_steps_per_ml, tank?.tare_weight_g])

  if (!tank) return (
    <div className="card border-dashed bg-neutral-50/60">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-gray-500">Cartridge {index}</h3>
        <span className="badge-gray">not provisioned</span>
      </div>
      <p className="text-sm text-gray-500 mt-2">
        No <span className="font-mono text-xs">station_tanks</span> row exists for bay {index} of
        this station. The bay is physically there, but the station agent has nothing to dose from
        it and dose verification cannot run on it.
      </p>
    </div>
  )

  const chem = chemicals.find((c) => c.chemical_id === tank.chemical_id) ?? null
  const joined = tank.chemicals ?? null
  const chemName = chem?.chemical_name ?? joined?.chemical_name ?? null
  const pumpable = chem ? chem.is_pumpable : joined?.is_pumpable ?? true
  const density = chem ? num(chem.density_kg_per_l) : num(joined?.density_kg_per_l)
  const calAge = daysSince(tank.last_calibrated_at)

  const saveCalibration = () => {
    const s = Number(steps)
    const t = Number(tare)
    if (steps.trim() === '' || !Number.isFinite(s) || s <= 0) {
      setProblem('Pump steps per mL must be a number above 0 — the database rejects anything else.')
      return
    }
    if (s > 100_000) { setProblem('Pump steps per mL above 100 000 is not a plausible calibration.'); return }
    if (tare.trim() === '' || !Number.isFinite(t) || t < 0) {
      setProblem('Tare weight must be 0 g or more.')
      return
    }
    setProblem(null)
    onSave(
      tank.tank_id,
      { pump_steps_per_ml: s, tare_weight_g: t, last_calibrated_at: new Date().toISOString() },
      `Cartridge ${index} calibration saved`,
    )
    setEditing(false)
  }

  return (
    <div className="card space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-gray-900">Cartridge {index}</h3>
          <p className="text-xs text-gray-400 font-mono">tank_id {tank.tank_id}</p>
        </div>
        <div className="flex items-center gap-2">
          {!tank.is_enabled && <span className="badge-gray">disabled</span>}
          {tank.chemical_id === null && <span className="badge-gray">empty bay</span>}
        </div>
      </div>

      {/* Chemical assignment */}
      <div>
        <label className="block text-xs font-medium text-gray-500 mb-1">Assigned chemical</label>
        <select
          className="input"
          value={tank.chemical_id ?? ''}
          disabled={saving}
          onChange={(e) => {
            const raw = e.target.value
            onSave(
              tank.tank_id,
              { chemical_id: raw === '' ? null : Number(raw) },
              raw === '' ? `Cartridge ${index} set to empty` : `Cartridge ${index} reassigned`,
            )
          }}
        >
          <option value="">— empty —</option>
          {chemicals.map((c) => (
            <option key={c.chemical_id} value={c.chemical_id}>
              {c.chemical_name}{c.is_pumpable ? '' : '  (dry — not pumpable)'}
            </option>
          ))}
        </select>
        {chemName && (
          <p className="text-[11px] text-gray-400 mt-1">
            density {density.toFixed(4)} kg/L — the divisor for this bay's weight checks
          </p>
        )}
      </div>

      {chemName && !pumpable && (
        <div className="bg-orange-50 border border-orange-200 rounded-xl p-3 text-xs text-orange-800 flex items-start gap-2">
          <ShieldAlert size={14} className="mt-0.5 shrink-0" />
          <span>
            <span className="font-semibold">{chemName} is a dry formulation.</span> The peristaltic
            pump on this bay cannot draw it as supplied. Either pre-slurry it by hand and record the
            slurry's density on the chemical row, or move this cartridge to a liquid product —
            otherwise the dose will read as a pump stall or a failed weight check.
          </span>
        </div>
      )}

      <LevelBar tank={tank} />

      {/* Calibration */}
      <div className="border-t border-neutral-100 pt-3">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Calibration</span>
          {editing ? (
            <div className="flex gap-2">
              <button onClick={saveCalibration} disabled={saving}
                className="text-emerald-600 hover:text-emerald-800 p-1" title="Save calibration">
                {saving ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
              </button>
              <button onClick={() => { setEditing(false); setProblem(null) }}
                className="text-gray-400 hover:text-gray-700 p-1" title="Cancel"><X size={15} /></button>
            </div>
          ) : (
            <button onClick={() => setEditing(true)} className="text-gray-400 hover:text-gray-900 p-1" title="Edit calibration">
              <Edit2 size={14} />
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] text-gray-500 mb-1">pump_steps_per_ml</label>
            {editing ? (
              <input className="input px-2 py-1 text-sm font-mono" type="number" step="0.0001"
                value={steps} onChange={(e) => setSteps(e.target.value)} />
            ) : (
              <p className="font-mono text-sm text-gray-900">{num(tank.pump_steps_per_ml).toFixed(4)}</p>
            )}
          </div>
          <div>
            <label className="block text-[11px] text-gray-500 mb-1">tare_weight_g</label>
            {editing ? (
              <input className="input px-2 py-1 text-sm font-mono" type="number" step="0.01"
                value={tare} onChange={(e) => setTare(e.target.value)} />
            ) : (
              <p className="font-mono text-sm text-gray-900">{num(tank.tare_weight_g).toFixed(2)} g</p>
            )}
          </div>
        </div>

        {editing && (
          <p className="text-[11px] text-gray-400 mt-2">
            Saving stamps <span className="font-mono">last_calibrated_at</span> with the current time.
          </p>
        )}
        {problem && (
          <p className="text-xs text-rose-700 mt-2 flex items-start gap-1.5">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />{problem}
          </p>
        )}
      </div>

      {/* Measured values */}
      <div className="border-t border-neutral-100 pt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
        <div>
          <p className="text-gray-400">Capacity</p>
          <p className="font-mono text-gray-800">{num(tank.capacity_ml).toFixed(0)} mL</p>
        </div>
        <div>
          <p className="text-gray-400">Pump max rate</p>
          <p className="font-mono text-gray-800">{num(tank.pump_max_ml_per_min).toFixed(0)} mL/min</p>
        </div>
        <div>
          <p className="text-gray-400">last_weight_g</p>
          <p className="font-mono text-gray-800">
            {tank.last_weight_g === null || tank.last_weight_g === undefined
              ? <span className="text-gray-400">no reading yet</span>
              : `${num(tank.last_weight_g).toFixed(1)} g`}
          </p>
          {tank.last_weight_at && (
            <p className="text-[11px] text-gray-400">{stamp(tank.last_weight_at)}</p>
          )}
        </div>
        <div>
          <p className="text-gray-400">last_calibrated_at</p>
          <p className="text-gray-800">{stamp(tank.last_calibrated_at)}</p>
          {calAge === null
            ? <span className="badge-yellow mt-1">never calibrated</span>
            : calAge > 90
              ? <span className="badge-yellow mt-1">{calAge} days ago</span>
              : <span className="text-[11px] text-gray-400">{calAge} days ago</span>}
        </div>
      </div>
    </div>
  )
}

/* --------------------------------------------------------------------- page */

export default function StationTanksPage() {
  const qc = useQueryClient()
  const [stationId, setStationId] = useState<number | null>(null)

  const {
    data: stations = [], isLoading: stationsLoading, isError: stationsError, error: stationsErr,
  } = useQuery<Station[]>({ queryKey: ['admin-stations'], queryFn: adminApi.listStations })

  useEffect(() => {
    if (stationId === null && stations.length > 0) setStationId(stations[0].station_id)
  }, [stations, stationId])

  const {
    data: tanks = [], isLoading: tanksLoading, isError: tanksError, error: tanksErr, refetch,
  } = useQuery({
    queryKey: ['station-tanks', stationId],
    queryFn: () => tanksApi.listByStation(stationId as number),
    enabled: stationId !== null,
  })

  const { data: chemicals = [] } = useQuery({
    queryKey: ['admin-chemicals', false],
    queryFn: () => chemicalsApi.list(false),
  })

  const save = useMutation({
    mutationFn: ({ tankId, patch }: { tankId: number; patch: Partial<StationTank>; label: string }) =>
      tanksApi.update(tankId, patch),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['station-tanks', stationId] })
      toast.success(vars.label)
    },
    onError: (err: unknown) => toast.error(supabaseErrorMsg(err, 'The database refused the change')),
  })

  const station = stations.find((s) => s.station_id === stationId) ?? null
  const assigned = tanks.filter((t) => t.chemical_id !== null).length
  const dryAssigned = tanks.filter((t) => {
    const c = chemicals.find((x) => x.chemical_id === t.chemical_id)
    const pumpable = c ? c.is_pumpable : t.chemicals?.is_pumpable
    return t.chemical_id !== null && pumpable === false
  })
  const uncalibrated = tanks.filter((t) => !t.last_calibrated_at).length

  if (stationsLoading) return (
    <div className="flex justify-center py-20"><Loader2 size={24} className="animate-spin text-brand-500" /></div>
  )

  if (stationsError) return (
    <div className="card border-rose-200 bg-rose-50/50">
      <h2 className="font-semibold text-rose-900">Could not load base stations</h2>
      <p className="text-sm text-rose-700 mt-1">{supabaseErrorMsg(stationsErr, 'Unknown error')}</p>
    </div>
  )

  if (stations.length === 0) return (
    <div className="card text-center py-14">
      <Radio size={26} className="mx-auto mb-3 text-neutral-300" />
      <p className="font-medium text-gray-700">No base stations</p>
      <p className="text-sm text-gray-500 mt-1">Add a station first — cartridge bays belong to one.</p>
    </div>
  )

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Station cartridges</h1>
          <p className="text-sm text-gray-500 mt-1">
            Eight chemical bays per base station, 43.7 L each, every one with its own peristaltic
            pump and load cell.
          </p>
        </div>
        <div className="min-w-[16rem]">
          <label className="block text-xs font-medium text-gray-500 mb-1">Base station</label>
          <select className="input" value={stationId ?? ''}
            onChange={(e) => setStationId(e.target.value === '' ? null : Number(e.target.value))}>
            {stations.map((s) => (
              <option key={s.station_id} value={s.station_id}>
                {s.station_serial_no} — #{s.station_id} ({s.status})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* What the calibration numbers mean */}
      <div className="card bg-neutral-50 border-neutral-200">
        <div className="grid md:grid-cols-2 gap-5 text-sm text-gray-600">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 bg-white border border-neutral-200 rounded-lg flex items-center justify-center shrink-0">
              <Gauge size={17} className="text-neutral-700" />
            </div>
            <div className="space-y-1.5">
              <p className="font-semibold text-gray-900">pump_steps_per_ml</p>
              <p>
                How many stepper steps the peristaltic pump needs to move one millilitre. It is the
                first of the two dose estimates: steps commanded ÷ this number = volume by steps.
              </p>
              <p className="text-gray-500">
                <span className="font-medium text-gray-700">How to measure it:</span> run the pump
                into a measuring cylinder with a round number of steps — say 20 000 — read the volume
                it delivered, and divide. 20 000 steps for 98 mL is 204.1 steps/mL. Do it three times
                and average. Nominal for this hardware is 200. The figure drifts as the tube wears,
                so redo it at every service.
              </p>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 bg-white border border-neutral-200 rounded-lg flex items-center justify-center shrink-0">
              <Scale size={17} className="text-neutral-700" />
            </div>
            <div className="space-y-1.5">
              <p className="font-semibold text-gray-900">tare_weight_g</p>
              <p>
                What the empty cartridge weighs on its load cell. Subtracting it from the live
                reading gives the weight of liquid, which divided by the chemical's density gives the
                level — and the before/after difference gives the second dose estimate.
              </p>
              <p className="text-gray-500">
                <span className="font-medium text-gray-700">How to measure it:</span> empty and drain
                the cartridge, seat it in its bay with the lid and fittings it normally carries, let
                the reading settle, and record the grams shown. Re-measure after any change to the
                cartridge, its fittings or the mounting.
              </p>
            </div>
          </div>
        </div>
        <p className="text-xs text-gray-500 mt-4 border-t border-neutral-200 pt-3">
          These two numbers are the dose check. If either is wrong the station's two estimates drift
          apart and a sound dose gets rejected — or, worse, both drift the same way and a bad dose
          passes.
        </p>
      </div>

      {/* Station summary */}
      {station && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { label: 'Bays provisioned', value: `${tanks.length} / 8` },
            { label: 'Chemical assigned', value: `${assigned} / ${tanks.length || 8}` },
            { label: 'Never calibrated', value: String(uncalibrated), warn: uncalibrated > 0 },
            { label: 'Dry chemical loaded', value: String(dryAssigned.length), warn: dryAssigned.length > 0 },
          ].map((t) => (
            <div key={t.label} className="card py-4">
              <p className="text-xs text-gray-400">{t.label}</p>
              <p className={`text-xl font-bold mt-0.5 ${t.warn ? 'text-amber-600' : 'text-gray-900'}`}>{t.value}</p>
            </div>
          ))}
        </div>
      )}

      {dryAssigned.length > 0 && (
        <div className="card border-orange-200 bg-orange-50/60 py-4">
          <div className="flex items-start gap-3 text-sm">
            <ShieldAlert size={16} className="text-orange-600 mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-orange-900">
                {dryAssigned.length} bay{dryAssigned.length > 1 ? 's hold' : ' holds'} a chemical that cannot be pumped
              </p>
              <p className="text-orange-800">
                Bay{dryAssigned.length > 1 ? 's' : ''} {dryAssigned.map((t) => t.tank_index).join(', ')} —
                a powder or granule will not move through a peristaltic tube and cannot be
                dose-verified. Pre-slurry it or reassign the bay.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Tanks */}
      {tanksLoading ? (
        <div className="flex justify-center py-16"><Loader2 size={22} className="animate-spin text-brand-500" /></div>
      ) : tanksError ? (
        <div className="card border-rose-200 bg-rose-50/50">
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="text-rose-600 mt-0.5 shrink-0" />
            <div>
              <h2 className="font-semibold text-rose-900">Could not load this station's cartridges</h2>
              <p className="text-sm text-rose-700 mt-1">{supabaseErrorMsg(tanksErr, 'Unknown error')}</p>
              <button onClick={() => refetch()} className="btn-secondary mt-4 text-sm">Try again</button>
            </div>
          </div>
        </div>
      ) : tanks.length === 0 ? (
        <div className="card text-center py-14">
          <Beaker size={26} className="mx-auto mb-3 text-neutral-300" />
          <p className="font-medium text-gray-700">
            No cartridge rows for {station?.station_serial_no ?? 'this station'}
          </p>
          <p className="text-sm text-gray-500 mt-1 max-w-lg mx-auto">
            The eight bays exist in the frame, but the station has no{' '}
            <span className="font-mono text-xs">station_tanks</span> rows, so nothing can be dosed
            or verified here. Rows are created with the station's provisioning migration.
          </p>
        </div>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {SLOTS.map((i) => (
            <SlotCard
              key={i}
              index={i}
              tank={tanks.find((t) => t.tank_index === i)}
              chemicals={chemicals}
              saving={save.isPending}
              onSave={(tankId, patch, label) => save.mutate({ tankId, patch, label })}
            />
          ))}
        </div>
      )}

      <p className="text-xs text-gray-400">
        Levels and weights are written by the station agent; this screen only edits the two
        calibration numbers and the chemical assignment. Row-level security allows the write for
        Admin and Operator accounts — any refusal is shown here in the database's own words.
      </p>
    </div>
  )
}
