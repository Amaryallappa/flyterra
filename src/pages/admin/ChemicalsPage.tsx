import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import {
  Plus, Trash2, Edit2, Loader2, X, Check, AlertTriangle, FlaskConical,
  Scale, RotateCcw, ShieldAlert,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { chemicalsApi, densityUnconfirmed, type Chemical } from '@/api/chemicals'
import { supabaseErrorMsg } from '@/api/supabase'

/* ------------------------------------------------------------------ helpers */

const CHEMICAL_TYPES = [
  'Herbicide', 'Insecticide', 'Fungicide', 'Pesticide',
  'Fertilizer', 'Biostimulant', 'Adjuvant', 'Carrier',
]

/** Formulations that arrive as a dry powder or granule. These cannot be drawn
 *  through a peristaltic pump as supplied — they have to be slurried by hand. */
const DRY_FORMULATIONS = ['WP', 'WG', 'SP', 'WDG', 'DP', 'GR']
const FORMULATIONS = ['SL', 'EC', 'SC', 'ME', 'FS', 'OD', ...DRY_FORMULATIONS]

/** PostgREST returns `numeric` as a JSON number, but be defensive: a string here
 *  would blow up `.toFixed()` at render time. */
function num(v: number | string | null | undefined, fallback = 0): number {
  const x = typeof v === 'string' ? parseFloat(v) : v
  return x == null || !Number.isFinite(x) ? fallback : x
}

function fmt(v: number | string | null | undefined, digits = 0, dash = '—'): string {
  if (v === null || v === undefined || v === '') return dash
  return num(v).toFixed(digits)
}

interface Draft {
  chemical_name: string
  trade_name: string
  chemical_type: string
  formulation: string
  density_kg_per_l: string
  density_source: string
  default_ml_per_acre: string
  min_ml_per_acre: string
  max_ml_per_acre: string
  price_per_litre: string
  is_pumpable: boolean
  reentry_hours: string
  phi_days: string
  hazard_class: string
}

const EMPTY_DRAFT: Draft = {
  chemical_name: '', trade_name: '', chemical_type: 'Herbicide', formulation: 'SL',
  density_kg_per_l: '1.10', density_source: '', default_ml_per_acre: '500',
  min_ml_per_acre: '', max_ml_per_acre: '', price_per_litre: '0',
  is_pumpable: true, reentry_hours: '', phi_days: '', hazard_class: '',
}

function toDraft(c: Chemical): Draft {
  const s = (v: number | string | null | undefined) => (v === null || v === undefined ? '' : String(num(v)))
  return {
    chemical_name: c.chemical_name ?? '',
    trade_name: c.trade_name ?? '',
    chemical_type: c.chemical_type ?? 'Herbicide',
    formulation: c.formulation ?? '',
    density_kg_per_l: String(num(c.density_kg_per_l)),
    density_source: c.density_source ?? '',
    default_ml_per_acre: s(c.default_ml_per_acre),
    min_ml_per_acre: s(c.min_ml_per_acre),
    max_ml_per_acre: s(c.max_ml_per_acre),
    price_per_litre: s(c.price_per_litre),
    is_pumpable: c.is_pumpable,
    reentry_hours: c.reentry_hours === null ? '' : String(c.reentry_hours),
    phi_days: c.phi_days === null ? '' : String(c.phi_days),
    hazard_class: c.hazard_class ?? '',
  }
}

/** Everything the browser must catch before the row reaches Postgres. The two
 *  numeric rules below are also CHECK constraints on `chemicals`, so a bad value
 *  would be rejected anyway — this just explains it in words first. */
function validateDraft(d: Draft): string | null {
  if (!d.chemical_name.trim()) return 'Chemical name is required.'

  const density = Number(d.density_kg_per_l)
  if (d.density_kg_per_l.trim() === '' || !Number.isFinite(density))
    return 'Density must be a number, in kg/L.'
  if (!(density > 0.1 && density < 3.0))
    return `Density ${d.density_kg_per_l} kg/L is out of range — it must be above 0.1 and below 3.0. The database enforces the same bound and would reject the save.`

  const def = Number(d.default_ml_per_acre)
  if (d.default_ml_per_acre.trim() === '' || !Number.isFinite(def) || def < 0)
    return 'Default mL per acre must be 0 or more.'

  const hasMin = d.min_ml_per_acre.trim() !== ''
  const hasMax = d.max_ml_per_acre.trim() !== ''
  const min = Number(d.min_ml_per_acre)
  const max = Number(d.max_ml_per_acre)
  if (hasMin && !Number.isFinite(min)) return 'Min mL per acre must be a number, or left blank.'
  if (hasMax && !Number.isFinite(max)) return 'Max mL per acre must be a number, or left blank.'
  if (hasMin && hasMax && min > max)
    return `Label rate range is inverted: min ${min} mL is above max ${max} mL per acre.`
  if (hasMin && def < min)
    return `Default dose ${def} mL/acre is below the label minimum ${min} mL/acre.`
  if (hasMax && def > max)
    return `Default dose ${def} mL/acre is above the label maximum ${max} mL/acre.`

  const price = Number(d.price_per_litre)
  if (d.price_per_litre.trim() === '' || !Number.isFinite(price) || price < 0)
    return 'Price per litre must be 0 or more.'

  for (const [label, raw] of [['Re-entry hours', d.reentry_hours], ['PHI days', d.phi_days]] as const) {
    if (raw.trim() === '') continue
    const v = Number(raw)
    if (!Number.isInteger(v) || v < 0) return `${label} must be a whole number of 0 or more, or left blank.`
  }
  return null
}

function draftToPatch(d: Draft): Partial<Chemical> {
  const opt = (s: string) => (s.trim() === '' ? null : Number(s))
  return {
    chemical_name: d.chemical_name.trim(),
    trade_name: d.trade_name.trim() || null,
    chemical_type: d.chemical_type,
    formulation: d.formulation.trim() || null,
    density_kg_per_l: Number(d.density_kg_per_l),
    density_source: d.density_source.trim() || null,
    default_ml_per_acre: Number(d.default_ml_per_acre),
    min_ml_per_acre: opt(d.min_ml_per_acre),
    max_ml_per_acre: opt(d.max_ml_per_acre),
    price_per_litre: Number(d.price_per_litre),
    is_pumpable: d.is_pumpable,
    reentry_hours: opt(d.reentry_hours),
    phi_days: opt(d.phi_days),
    hazard_class: d.hazard_class.trim() || null,
  }
}

const confirmedSource = () =>
  `confirmed against supplier TDS on ${new Date().toISOString().slice(0, 10)}`

const COLS = [
  'Name', 'Trade name', 'Type', 'Form.', 'Density kg/L', 'Default mL/ac',
  'Min', 'Max', '₹ / litre', 'Pumpable', 'Re-entry h', 'PHI d', 'Hazard', 'Active', '',
]

const cellInput = 'input px-2 py-1 text-xs rounded-lg'

/* --------------------------------------------------------------------- page */

export default function ChemicalsPage() {
  const qc = useQueryClient()
  const [includeInactive, setIncludeInactive] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [rowError, setRowError] = useState<string | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const { data: chemicals = [], isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['admin-chemicals', includeInactive],
    queryFn: () => chemicalsApi.list(includeInactive),
  })

  const { register, handleSubmit, reset, watch } = useForm<Draft>({ defaultValues: EMPTY_DRAFT })

  const invalidate = () => qc.invalidateQueries({ queryKey: ['admin-chemicals'] })

  const update = useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Partial<Chemical> }) => chemicalsApi.update(id, patch),
    onSuccess: () => { invalidate(); setEditingId(null); setRowError(null); toast.success('Chemical saved') },
    onError: (err: unknown) => {
      const msg = supabaseErrorMsg(err, 'Save was refused')
      setRowError(msg)
      toast.error(msg)
    },
  })

  const create = useMutation({
    mutationFn: (patch: Partial<Chemical>) => chemicalsApi.create(patch),
    onSuccess: () => {
      invalidate(); setShowForm(false); setFormError(null); reset(EMPTY_DRAFT)
      toast.success('Chemical added')
    },
    onError: (err: unknown) => {
      const msg = supabaseErrorMsg(err, 'The database refused the insert')
      setFormError(msg)
      toast.error(msg)
    },
  })

  const deactivate = useMutation({
    mutationFn: (id: number) => chemicalsApi.remove(id),
    onSuccess: () => { invalidate(); toast.success('Chemical deactivated — the row is still in the audit trail') },
    onError: (err: unknown) => toast.error(supabaseErrorMsg(err, 'Deactivate was refused')),
  })

  const unconfirmed = useMemo(() => chemicals.filter(densityUnconfirmed), [chemicals])
  const dry = useMemo(() => chemicals.filter((c) => c.is_pumpable === false), [chemicals])

  const startEdit = (c: Chemical) => { setEditingId(c.chemical_id); setDraft(toDraft(c)); setRowError(null) }
  const cancelEdit = () => { setEditingId(null); setRowError(null) }

  const saveEdit = (id: number) => {
    const problem = validateDraft(draft)
    if (problem) { setRowError(problem); toast.error(problem); return }
    update.mutate({ id, patch: draftToPatch(draft) })
  }

  const onCreate = (values: Draft) => {
    const problem = validateDraft(values)
    if (problem) { setFormError(problem); return }
    create.mutate({ ...draftToPatch(values), is_active: true })
  }

  const askDeactivate = (c: Chemical) => {
    const ok = confirm(
      `Deactivate "${c.chemical_name}"?\n\n` +
      'This is a soft delete, not a real one. The row stays in the database with ' +
      'is_active = false.\n\n' +
      'Why: past bookings reference these rows (booking_chemicals is ON DELETE RESTRICT) ' +
      'and every dispense log points back at the chemical it dosed. Removing the row ' +
      'would break the price a farmer was charged and the dose record that proves what ' +
      'was sprayed.\n\n' +
      'After deactivating it disappears from new booking forms but stays in history, and ' +
      'you can bring it back from the "Show inactive" view.',
    )
    if (ok) deactivate.mutate(c.chemical_id)
  }

  const formDry = DRY_FORMULATIONS.includes(watch('formulation'))

  /* ------------------------------------------------------------ loading/error */

  if (isLoading) return (
    <div className="flex justify-center py-20">
      <Loader2 size={24} className="animate-spin text-brand-500" />
    </div>
  )

  if (isError) return (
    <div className="card border-rose-200 bg-rose-50/50">
      <div className="flex items-start gap-3">
        <AlertTriangle size={18} className="text-rose-600 mt-0.5 shrink-0" />
        <div>
          <h2 className="font-semibold text-rose-900">Could not load the chemical table</h2>
          <p className="text-sm text-rose-700 mt-1">{supabaseErrorMsg(error, 'Unknown error')}</p>
          <button onClick={() => refetch()} className="btn-secondary mt-4 text-sm">Try again</button>
        </div>
      </div>
    </div>
  )

  /* ------------------------------------------------------------------- render */

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Chemicals ({chemicals.length})</h1>
          <p className="text-sm text-gray-500 mt-1">
            The dosing table the base station works from. Dose limits, prices and densities
            all come from these rows.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-gray-600 select-none">
            <input type="checkbox" className="rounded border-neutral-300"
              checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} />
            Show inactive
          </label>
          <button onClick={() => { setShowForm(true); setFormError(null); reset(EMPTY_DRAFT) }}
            className="btn-primary flex items-center gap-2">
            <Plus size={16} /> Add chemical
          </button>
        </div>
      </div>

      {/* Why density matters — said plainly, because a wrong value here is silent */}
      <div className="card bg-neutral-50 border-neutral-200">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 bg-white border border-neutral-200 rounded-lg flex items-center justify-center shrink-0">
            <Scale size={18} className="text-neutral-700" />
          </div>
          <div className="text-sm text-gray-600 space-y-1.5">
            <p className="font-semibold text-gray-900">Density is the number that makes dose verification work</p>
            <p>
              Each cartridge sits on a load cell. When the station pumps a dose it weighs the
              cartridge before and after, and divides the weight it lost by the density in this
              table to work out how many millilitres actually left the cartridge. That figure is
              then compared against the pump's own step count.
            </p>
            <p>
              <span className="font-medium text-gray-900">So a wrong density does not show up as an error.</span>{' '}
              It quietly shifts the weight-derived volume, and the dose check either passes a bad
              dose or fails a good one. Confirm every density against the supplier's technical
              data sheet before the chemical is used on a real job.
            </p>
          </div>
        </div>
      </div>

      {/* Unconfirmed density banner */}
      {unconfirmed.length > 0 && (
        <div className="card border-amber-200 bg-amber-50/60">
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="text-amber-600 mt-0.5 shrink-0" />
            <div className="text-sm">
              <h2 className="font-semibold text-amber-900">
                {unconfirmed.length} of {chemicals.length} densities are still placeholders
              </h2>
              <p className="text-amber-800 mt-1">
                These rows carry the seeded note “CONFIRM WITH SUPPLIER TDS”. They are typical
                published values for the formulation, not measured ones for the product you
                actually bought. Until each is checked against its technical data sheet, every
                dose check on that chemical rests on a guess.
              </p>
              <p className="text-amber-800 mt-2">
                Edit the row, enter the density from the TDS and clear the source note —
                the <span className="font-medium">Mark confirmed</span> button in the editor does the second part.
              </p>
              <div className="flex flex-wrap gap-1.5 mt-3">
                {unconfirmed.map((c) => (
                  <span key={c.chemical_id} className="badge-yellow">{c.chemical_name}</span>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Dry formulation banner */}
      {dry.length > 0 && (
        <div className="card border-orange-200 bg-orange-50/60">
          <div className="flex items-start gap-3">
            <ShieldAlert size={18} className="text-orange-600 mt-0.5 shrink-0" />
            <div className="text-sm">
              <h2 className="font-semibold text-orange-900">
                {dry.length} chemical{dry.length > 1 ? 's are' : ' is'} not pumpable
              </h2>
              <p className="text-orange-800 mt-1">
                Wettable powders (WP) and water-dispersible granules (WG) are dry. A peristaltic
                pump cannot move them as supplied, and a load cell cannot verify a dose that never
                flowed. They must be pre-slurried into a carrier by hand before the cartridge is
                filled, and the cartridge then holds the slurry — whose density is not the powder's.
              </p>
              <div className="flex flex-wrap gap-1.5 mt-3">
                {dry.map((c) => (
                  <span key={c.chemical_id} className="badge-orange">
                    {c.chemical_name}{c.formulation ? ` (${c.formulation})` : ''}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {rowError && (
        <div className="card border-rose-200 bg-rose-50/60 py-4">
          <div className="flex items-start gap-3 text-sm">
            <AlertTriangle size={16} className="text-rose-600 mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-rose-900">Not saved</p>
              <p className="text-rose-700">{rowError}</p>
            </div>
          </div>
        </div>
      )}

      {/* Add modal — same shape as the Drones page */}
      {showForm && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl p-6 max-h-screen overflow-y-auto">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-bold text-lg flex items-center gap-2">
                <FlaskConical size={18} className="text-neutral-500" /> Add chemical
              </h2>
              <button onClick={() => setShowForm(false)}><X size={20} /></button>
            </div>

            <form onSubmit={handleSubmit(onCreate)} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Chemical name *</label>
                  <input {...register('chemical_name', { required: true })} className="input"
                    placeholder="Imidacloprid 17.8% SL" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Trade name</label>
                  <input {...register('trade_name')} className="input" placeholder="Confidor" />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Type</label>
                  <select {...register('chemical_type')} className="input">
                    {CHEMICAL_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Formulation</label>
                  <select {...register('formulation')} className="input">
                    {FORMULATIONS.map((f) => <option key={f} value={f}>{f}</option>)}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Density (kg/L) * <span className="text-gray-400 font-normal">0.1 – 3.0</span>
                  </label>
                  <input {...register('density_kg_per_l', { required: true })} type="number" step="0.0001"
                    className="input font-mono" placeholder="1.0700" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Density source</label>
                  <input {...register('density_source')} className="input"
                    placeholder="supplier TDS rev 3, 2025-04" />
                  <p className="text-xs text-gray-400 mt-1">
                    Where the number came from. Leave the TDS note in only while it is still unverified.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Default mL/acre *</label>
                  <input {...register('default_ml_per_acre', { required: true })} type="number" step="0.01" className="input" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Min mL/acre</label>
                  <input {...register('min_ml_per_acre')} type="number" step="0.01" className="input" placeholder="optional" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Max mL/acre</label>
                  <input {...register('max_ml_per_acre')} type="number" step="0.01" className="input" placeholder="optional" />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Price per litre (₹) *</label>
                  <input {...register('price_per_litre', { required: true })} type="number" step="0.01" className="input" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Re-entry (hours)</label>
                  <input {...register('reentry_hours')} type="number" className="input" placeholder="optional" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">PHI (days)</label>
                  <input {...register('phi_days')} type="number" className="input" placeholder="optional" />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Hazard class</label>
                <input {...register('hazard_class')} className="input" placeholder="Moderately hazardous" />
              </div>

              <div className="bg-neutral-50 border border-neutral-200 rounded-xl p-4">
                <label className="flex items-center gap-2 text-sm font-medium text-gray-700 select-none">
                  <input type="checkbox" {...register('is_pumpable')} className="rounded border-neutral-300" />
                  Pumpable — a peristaltic pump can dose it as supplied
                </label>
                {formDry && watch('is_pumpable') && (
                  <p className="text-xs text-orange-700 mt-2 flex items-start gap-1.5">
                    <ShieldAlert size={13} className="mt-0.5 shrink-0" />
                    {watch('formulation')} is a dry formulation. Unless this row describes a
                    pre-mixed slurry, untick this — the station must not try to pump a powder.
                  </p>
                )}
              </div>

              {formError && (
                <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-sm text-rose-700">
                  {formError}
                </div>
              )}

              <div className="flex gap-3 pt-2">
                <button type="button" onClick={() => setShowForm(false)} className="btn-secondary flex-1">Cancel</button>
                <button type="submit" disabled={create.isPending} className="btn-primary flex-1">
                  {create.isPending ? 'Saving…' : 'Save chemical'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Table */}
      {chemicals.length === 0 ? (
        <div className="card text-center py-14">
          <FlaskConical size={26} className="mx-auto mb-3 text-neutral-300" />
          <p className="font-medium text-gray-700">No chemicals yet</p>
          <p className="text-sm text-gray-500 mt-1">
            {includeInactive
              ? 'The chemicals table is empty. Nothing can be booked or dosed until a row exists.'
              : 'Nothing active. Tick “Show inactive” to see deactivated rows.'}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm bg-white rounded-xl border border-gray-100 overflow-hidden">
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                {COLS.map((h) => (
                  <th key={h} className="px-3 py-3 text-left font-medium text-xs uppercase tracking-wide whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {chemicals.map((c) => {
                const editing = editingId === c.chemical_id
                const needsDensity = densityUnconfirmed(c)
                const notPumpable = c.is_pumpable === false

                if (editing) return (
                  <tr key={c.chemical_id} className="bg-neutral-50 align-top">
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-44`} value={draft.chemical_name}
                        onChange={(e) => setDraft({ ...draft, chemical_name: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-28`} value={draft.trade_name}
                        onChange={(e) => setDraft({ ...draft, trade_name: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <select className={`${cellInput} w-28`} value={draft.chemical_type}
                        onChange={(e) => setDraft({ ...draft, chemical_type: e.target.value })}>
                        {CHEMICAL_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-3">
                      <select className={`${cellInput} w-20`} value={draft.formulation}
                        onChange={(e) => setDraft({ ...draft, formulation: e.target.value })}>
                        <option value="">—</option>
                        {FORMULATIONS.map((f) => <option key={f} value={f}>{f}</option>)}
                      </select>
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-24 font-mono`} type="number" step="0.0001"
                        value={draft.density_kg_per_l}
                        onChange={(e) => setDraft({ ...draft, density_kg_per_l: e.target.value })} />
                      <input className={`${cellInput} w-44 mt-1.5`} placeholder="density source"
                        value={draft.density_source}
                        onChange={(e) => setDraft({ ...draft, density_source: e.target.value })} />
                      <button type="button"
                        onClick={() => setDraft({ ...draft, density_source: confirmedSource() })}
                        className="text-[11px] text-neutral-600 underline mt-1 hover:text-neutral-900">
                        Mark confirmed from TDS
                      </button>
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-24`} type="number" step="0.01" value={draft.default_ml_per_acre}
                        onChange={(e) => setDraft({ ...draft, default_ml_per_acre: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-20`} type="number" step="0.01" value={draft.min_ml_per_acre}
                        onChange={(e) => setDraft({ ...draft, min_ml_per_acre: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-20`} type="number" step="0.01" value={draft.max_ml_per_acre}
                        onChange={(e) => setDraft({ ...draft, max_ml_per_acre: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-24`} type="number" step="0.01" value={draft.price_per_litre}
                        onChange={(e) => setDraft({ ...draft, price_per_litre: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input type="checkbox" className="rounded border-neutral-300" checked={draft.is_pumpable}
                        onChange={(e) => setDraft({ ...draft, is_pumpable: e.target.checked })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-16`} type="number" value={draft.reentry_hours}
                        onChange={(e) => setDraft({ ...draft, reentry_hours: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-16`} type="number" value={draft.phi_days}
                        onChange={(e) => setDraft({ ...draft, phi_days: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <input className={`${cellInput} w-32`} value={draft.hazard_class}
                        onChange={(e) => setDraft({ ...draft, hazard_class: e.target.value })} />
                    </td>
                    <td className="px-3 py-3">
                      <span className={c.is_active ? 'badge-green' : 'badge-gray'}>
                        {c.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex gap-2">
                        <button onClick={() => saveEdit(c.chemical_id)} disabled={update.isPending}
                          className="text-emerald-600 hover:text-emerald-800 p-1" title="Save">
                          {update.isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
                        </button>
                        <button onClick={cancelEdit} className="text-gray-400 hover:text-gray-700 p-1" title="Cancel">
                          <X size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                )

                return (
                  <tr key={c.chemical_id} className={`hover:bg-gray-50 ${c.is_active ? '' : 'opacity-60'}`}>
                    <td className="px-3 py-3 font-medium text-gray-900">
                      {c.chemical_name}
                      <span className="block text-xs text-gray-400 font-mono">#{c.chemical_id}</span>
                    </td>
                    <td className="px-3 py-3 text-gray-500">{c.trade_name || '—'}</td>
                    <td className="px-3 py-3 text-gray-500 whitespace-nowrap">{c.chemical_type}</td>
                    <td className="px-3 py-3 text-gray-500">{c.formulation || '—'}</td>
                    <td className="px-3 py-3">
                      <span className="font-mono font-medium">{fmt(c.density_kg_per_l, 4)}</span>
                      {needsDensity && (
                        <span className="badge-yellow ml-2 align-middle" title={c.density_source ?? ''}>
                          unconfirmed
                        </span>
                      )}
                      {c.density_source && (
                        <span className="block text-[11px] text-gray-400 max-w-[13rem] truncate" title={c.density_source}>
                          {c.density_source}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 font-mono">{fmt(c.default_ml_per_acre)}</td>
                    <td className="px-3 py-3 font-mono text-gray-500">{fmt(c.min_ml_per_acre)}</td>
                    <td className="px-3 py-3 font-mono text-gray-500">{fmt(c.max_ml_per_acre)}</td>
                    <td className="px-3 py-3 font-mono whitespace-nowrap">₹{fmt(c.price_per_litre, 2)}</td>
                    <td className="px-3 py-3">
                      {notPumpable
                        ? <span className="badge-orange" title="Dry formulation — must be slurried by hand">dry</span>
                        : <span className="badge-green">yes</span>}
                    </td>
                    <td className="px-3 py-3 font-mono text-gray-500">{c.reentry_hours ?? '—'}</td>
                    <td className="px-3 py-3 font-mono text-gray-500">{c.phi_days ?? '—'}</td>
                    <td className="px-3 py-3 text-gray-500 text-xs">{c.hazard_class || '—'}</td>
                    <td className="px-3 py-3">
                      <span className={c.is_active ? 'badge-green' : 'badge-gray'}>
                        {c.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex gap-2">
                        <button onClick={() => startEdit(c)} className="text-gray-400 hover:text-gray-900 p-1" title="Edit inline">
                          <Edit2 size={14} />
                        </button>
                        {c.is_active ? (
                          <button onClick={() => askDeactivate(c)} className="text-gray-400 hover:text-rose-600 p-1"
                            title="Deactivate (soft delete)">
                            <Trash2 size={14} />
                          </button>
                        ) : (
                          <button
                            onClick={() => update.mutate({ id: c.chemical_id, patch: { is_active: true } })}
                            className="text-gray-400 hover:text-emerald-600 p-1" title="Re-activate">
                            <RotateCcw size={14} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-xs text-gray-400">
        Writes go straight to Supabase and are allowed only for Admin accounts by row-level
        security; a refused write is reported here exactly as the database worded it.
        {isFetching && ' Refreshing…'}
      </p>
    </div>
  )
}
