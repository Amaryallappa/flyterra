import { useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import {
  Plus, Trash2, Edit2, X, AlertTriangle, FlaskConical,
  Scale, RotateCcw, ShieldAlert,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { chemicalsApi, densityUnconfirmed, type Chemical } from '@/api/chemicals'
import { apiErrorMsg } from '@/api/client'
import { EmptyState, ErrorState, IconButton, Table, TableSkeleton } from '@/components/ui'
import { formatDateIST, formatINR } from '@/utils/format'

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
    return `Density ${d.density_kg_per_l} kg/L is out of range — it must be above 0.1 and below 3.0.`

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

const confirmedSource = () => `Confirmed against supplier TDS on ${formatDateIST(new Date())}`

/* --------------------------------------------------------------------- page */

export default function ChemicalsPage() {
  const qc = useQueryClient()
  const [includeInactive, setIncludeInactive] = useState(false)
  const [editing, setEditing] = useState<Chemical | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const { data: chemicals, isLoading, error, refetch } = useQuery({
    queryKey: ['admin-chemicals', includeInactive],
    queryFn: () => chemicalsApi.list(includeInactive),
  })

  const { register, handleSubmit, reset, watch, setValue } = useForm<Draft>({ defaultValues: EMPTY_DRAFT })

  const openForm = (c: Chemical | null) => {
    setEditing(c)
    setFormError(null)
    reset(c ? toDraft(c) : EMPTY_DRAFT)
    setShowForm(true)
  }

  const invalidate = () => qc.invalidateQueries({ queryKey: ['admin-chemicals'] })

  const save = useMutation({
    mutationFn: (patch: Partial<Chemical>) => editing
      ? chemicalsApi.update(editing.chemical_id, patch)
      : chemicalsApi.create({ ...patch, is_active: true }),
    onSuccess: () => {
      invalidate()
      setShowForm(false)
      toast.success(editing ? 'Chemical saved' : 'Chemical added')
    },
    onError: (err) => setFormError(apiErrorMsg(err, 'Could not save the chemical')),
  })

  const activate = useMutation({
    mutationFn: (id: number) => chemicalsApi.update(id, { is_active: true }),
    onSuccess: () => { invalidate(); toast.success('Chemical is active again') },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not activate the chemical')),
  })

  const deactivate = useMutation({
    mutationFn: (id: number) => chemicalsApi.remove(id),
    onSuccess: () => { invalidate(); toast.success('Chemical deactivated. Past records keep it.') },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not deactivate the chemical')),
  })

  const unconfirmed = useMemo(() => (chemicals ?? []).filter(densityUnconfirmed), [chemicals])
  const dry = useMemo(() => (chemicals ?? []).filter((c) => c.is_pumpable === false), [chemicals])

  const onSubmit = (values: Draft) => {
    const problem = validateDraft(values)
    setFormError(problem)
    if (!problem) save.mutate(draftToPatch(values))
  }

  const askDeactivate = (c: Chemical) => {
    const ok = confirm(
      `Deactivate "${c.chemical_name}"?\n\n` +
      'It will no longer be offered in new bookings. Past bookings and dose records keep it, ' +
      'and you can bring it back from the "Show inactive" view.',
    )
    if (ok) deactivate.mutate(c.chemical_id)
  }

  const formDry = DRY_FORMULATIONS.includes(watch('formulation'))

  /* ------------------------------------------------------------- list pieces */

  const doseRange = (c: Chemical) => c.min_ml_per_acre != null || c.max_ml_per_acre != null
    ? `${fmt(c.min_ml_per_acre)} – ${fmt(c.max_ml_per_acre)}`
    : null

  const safety = (c: Chemical) => [
    c.reentry_hours != null && `Re-entry ${c.reentry_hours} h`,
    c.phi_days != null && `PHI ${c.phi_days} days`,
    c.hazard_class,
  ].filter(Boolean).join(' · ')

  const density = (c: Chemical) => (
    <>
      <span className="font-mono font-medium">{fmt(c.density_kg_per_l, 4)}</span>
      {densityUnconfirmed(c) && <span className="badge-yellow ml-2">unconfirmed</span>}
    </>
  )

  const pumpable = (c: Chemical) => c.is_pumpable === false
    ? <span className="badge-orange" title="Dry formulation — must be slurried by hand">dry</span>
    : <span className="badge-green">yes</span>

  const activeBadge = (c: Chemical) =>
    <span className={c.is_active ? 'badge-green' : 'badge-gray'}>{c.is_active ? 'Active' : 'Inactive'}</span>

  const actions = (c: Chemical) => (
    <div className="flex items-center gap-1">
      <IconButton icon={Edit2} label={`Edit ${c.chemical_name}`} onClick={() => openForm(c)} />
      {c.is_active ? (
        <IconButton icon={Trash2} danger label={`Deactivate ${c.chemical_name}`}
          disabled={deactivate.isPending} onClick={() => askDeactivate(c)} />
      ) : (
        <IconButton icon={RotateCcw} label={`Activate ${c.chemical_name}`}
          disabled={activate.isPending} onClick={() => activate.mutate(c.chemical_id)} />
      )}
    </div>
  )

  /* ------------------------------------------------------------------- render */

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Chemicals{chemicals && ` (${chemicals.length})`}</h1>
          <p className="text-sm text-gray-500 mt-1">
            The dosing table the base station works from. Dose limits, prices and densities
            all come from these rows.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-gray-600 select-none">
            <input type="checkbox" className="rounded border-neutral-300 accent-neutral-900"
              checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} />
            Show inactive
          </label>
          <button onClick={() => openForm(null)} className="btn-primary shrink-0">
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
                {unconfirmed.length} of {chemicals?.length} densities are still placeholders
              </h2>
              <p className="text-amber-800 mt-1">
                These are typical published values for the formulation, not measured ones for the
                product you actually bought. Until each is checked against its technical data
                sheet (TDS), every dose check on that chemical rests on a guess.
              </p>
              <p className="text-amber-800 mt-2">
                Edit the chemical, enter the density from the TDS, then
                press <span className="font-medium">Mark confirmed from TDS</span>.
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

      {/* Add / edit modal */}
      {showForm && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl p-6 max-h-screen overflow-y-auto">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-bold text-lg flex items-center gap-2">
                <FlaskConical size={18} className="text-neutral-500" /> {editing ? 'Edit chemical' : 'Add chemical'}
              </h2>
              <IconButton icon={X} label="Close" onClick={() => setShowForm(false)} />
            </div>

            <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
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
                    <option value="">Not stated</option>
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
                  <button type="button" onClick={() => setValue('density_source', confirmedSource())}
                    className="text-xs text-neutral-700 underline mt-1.5 hover:text-neutral-900">
                    Mark confirmed from TDS
                  </button>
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
                  <input type="checkbox" {...register('is_pumpable')} className="rounded border-neutral-300 accent-neutral-900" />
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
                <button type="submit" disabled={save.isPending} className="btn-primary flex-1">
                  {save.isPending ? 'Saving…' : 'Save chemical'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {isLoading ? <TableSkeleton cols={7} /> : !chemicals ? (
        <ErrorState title="We could not load the chemicals" error={error} onRetry={() => refetch()} />
      ) : chemicals.length === 0 ? (
        <EmptyState icon={FlaskConical} title={includeInactive ? 'No chemicals yet' : 'No active chemicals'}
          description={includeInactive
            ? 'Nothing can be booked or dosed until you add the first chemical.'
            : 'Add a chemical, or tick "Show inactive" to see the ones you have switched off.'} />
      ) : (
        <>
          <Table.CardList items={chemicals} getKey={(c) => c.chemical_id} render={(c) => (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-gray-900">{c.chemical_name}</p>
                  <p className="text-xs text-gray-500">
                    {[c.trade_name, c.chemical_type, c.formulation].filter(Boolean).join(' · ')}
                  </p>
                </div>
                {activeBadge(c)}
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <div className="col-span-2">
                  <dt className="text-xs text-gray-500">Density, kg/L</dt><dd>{density(c)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-gray-500">Dose, mL/acre</dt>
                  <dd>{fmt(c.default_ml_per_acre)}{doseRange(c) && ` (${doseRange(c)})`}</dd>
                </div>
                <div>
                  <dt className="text-xs text-gray-500">Price per litre</dt><dd>{formatINR(c.price_per_litre)}</dd>
                </div>
              </dl>
              {safety(c) && <p className="text-xs text-gray-500">{safety(c)}</p>}
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-gray-500">Pumpable {pumpable(c)}</span>
                {actions(c)}
              </div>
            </>
          )} />

          <Table className="hidden sm:block">
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell sticky>Chemical</Table.HeaderCell>
                  <Table.HeaderCell>Type</Table.HeaderCell>
                  <Table.HeaderCell>Density, kg/L</Table.HeaderCell>
                  <Table.HeaderCell>Dose, mL/acre</Table.HeaderCell>
                  <Table.HeaderCell>Per litre</Table.HeaderCell>
                  <Table.HeaderCell>Pumpable</Table.HeaderCell>
                  <Table.HeaderCell>Safety</Table.HeaderCell>
                  <Table.HeaderCell>Status</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {chemicals.map((c) => (
                  <Table.Row key={c.chemical_id}>
                    <Table.Cell sticky>
                      <p className="font-medium">{c.chemical_name}</p>
                      <p className="text-xs text-gray-500">{[c.trade_name, `#${c.chemical_id}`].filter(Boolean).join(' · ')}</p>
                    </Table.Cell>
                    <Table.Cell>
                      {c.chemical_type}
                      {c.formulation && <span className="block text-xs text-gray-500">{c.formulation}</span>}
                    </Table.Cell>
                    <Table.Cell>
                      <span className="whitespace-nowrap">{density(c)}</span>
                      {c.density_source && (
                        <span className="block text-xs text-gray-500 max-w-[13rem] truncate" title={c.density_source}>
                          {c.density_source}
                        </span>
                      )}
                    </Table.Cell>
                    <Table.Cell className="whitespace-nowrap">
                      {fmt(c.default_ml_per_acre)}
                      {doseRange(c) && <span className="block text-xs text-gray-500">{doseRange(c)}</span>}
                    </Table.Cell>
                    <Table.Cell className="whitespace-nowrap">{formatINR(c.price_per_litre)}</Table.Cell>
                    <Table.Cell>{pumpable(c)}</Table.Cell>
                    <Table.Cell className="text-xs text-gray-600">{safety(c) || '—'}</Table.Cell>
                    <Table.Cell>{activeBadge(c)}</Table.Cell>
                    <Table.Cell>{actions(c)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Table>
        </>
      )}
    </div>
  )
}
