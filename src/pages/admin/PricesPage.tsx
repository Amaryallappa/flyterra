import { useEffect, useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, FlaskConical, Info, Percent, Radio, Save, type LucideIcon } from 'lucide-react'
import toast from 'react-hot-toast'
import { quoteSprayJob, rulesApi } from '@/api/chemicals'
import { apiErrorMsg } from '@/api/client'
import { pricesApi, type Charges } from '@/api/prices'
import { Button, CardListSkeleton, ErrorState, Input, Select, Skeleton } from '@/components/ui'
import { cn } from '@/utils/cn'
import { formatAcres, formatDateTimeIST, formatINR, formatLitres } from '@/utils/format'
import { parsePrice, type PriceLimits } from '@/utils/priceInput'

/* ------------------------------------------------------ one editable list */

interface PriceRow extends PriceLimits {
  id: string
  label: string
  note?: string
  unit: string
  /** What is saved now. Null when no price has been set yet. */
  value: number | null
  changedAt?: string
}

function PriceRowInput({ row, draft, problem, disabled, onChange }: {
  row: PriceRow
  draft: string | undefined
  problem: string | null
  disabled: boolean
  onChange: (v: string) => void
}) {
  const id = useId()
  return (
    <li className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0 pt-1.5">
        <label htmlFor={id} className="block text-sm font-medium text-neutral-900">{row.label}</label>
        {row.note && <p className="text-xs text-neutral-600 mt-0.5">{row.note}</p>}
        {row.changedAt && <p className="text-xs text-neutral-500 mt-0.5">Changed {formatDateTimeIST(row.changedAt)}</p>}
      </div>
      <div className="w-36 shrink-0">
        <div className="flex items-center gap-2">
          <Input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            value={draft ?? (row.value === null ? '' : String(row.value))}
            disabled={disabled}
            aria-invalid={problem ? true : undefined}
            aria-describedby={`${id}-more`}
            onChange={(e) => onChange(e.target.value)}
            className={cn('text-right tabular-nums', draft !== undefined && !problem && 'border-amber-500 bg-amber-50')}
          />
        </div>
        <p id={`${id}-more`} className={cn('text-xs text-right mt-1', problem ? 'text-rose-600 font-medium' : 'text-neutral-500')}>
          {problem ?? (draft !== undefined && row.value !== null ? `${row.unit}, was ${row.value}` : row.unit)}
        </p>
      </div>
    </li>
  )
}

/**
 * A list of prices with one save button. Only the prices that were edited are
 * written, so two admins working on different rows do not undo each other.
 */
function PriceSection({ title, hint, icon: Icon, rows, save, onSaved, twoColumns }: {
  title: string
  hint: string
  icon: LucideIcon
  rows: PriceRow[]
  save: (id: string, value: number) => Promise<void>
  onSaved: () => Promise<unknown>
  twoColumns?: boolean
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const checked = rows.filter((r) => drafts[r.id] !== undefined)
    .map((row) => ({ row, result: parsePrice(drafts[row.id], row) }))
  const problemOf = (id: string) => {
    const result = checked.find((c) => c.row.id === id)?.result
    return result && 'problem' in result ? result.problem : null
  }
  const hasProblem = checked.some((c) => 'problem' in c.result)

  const edit = (row: PriceRow, text: string) => {
    setFailure(null)
    setDrafts((prev) => {
      const next = { ...prev, [row.id]: text }
      // Typing the saved price back in is not a change.
      if (text.trim() !== '' && Number(text) === row.value) delete next[row.id]
      return next
    })
  }

  const onSave = async () => {
    setSaving(true)
    setFailure(null)
    const failed: string[] = []
    const done: string[] = []
    for (const { row, result } of checked) {
      if ('problem' in result) continue
      try {
        await save(row.id, result.value)
        done.push(row.id)
      } catch (err) {
        failed.push(`${row.label}: ${apiErrorMsg(err, 'could not be saved')}`)
      }
    }
    // Reload before dropping the edits, so the old price never flashes back.
    if (done.length) await onSaved()
    setDrafts((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !done.includes(id))))
    setSaving(false)
    if (done.length) toast.success(`${done.length} ${done.length === 1 ? 'price' : 'prices'} saved`)
    if (failed.length) setFailure(failed.join(' '))
  }

  return (
    <section className="card" aria-label={title}>
      <div className="flex items-start gap-3 mb-2">
        <Icon size={18} className="text-neutral-500 mt-0.5 shrink-0" aria-hidden />
        <div>
          <h2 className="font-semibold text-neutral-900">{title}</h2>
          <p className="text-sm text-neutral-600">{hint}</p>
        </div>
      </div>

      {rows.length === 0 ? <p className="text-sm text-neutral-600 py-4">Nothing to price yet.</p> : (
        <ul className={twoColumns ? 'lg:grid lg:grid-cols-2 lg:gap-x-10' : 'divide-y divide-neutral-100'}>
          {rows.map((row) => (
            <PriceRowInput key={row.id} row={row} draft={drafts[row.id]} problem={problemOf(row.id)}
              disabled={saving} onChange={(v) => edit(row, v)} />
          ))}
        </ul>
      )}

      {failure && (
        <p role="alert" className="mt-2 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden /> Not saved. {failure}
        </p>
      )}

      <div className="flex items-center justify-end gap-3 mt-3 pt-4 border-t border-neutral-100">
        {checked.length > 0 && (
          <Button variant="ghost" size="sm" disabled={saving} onClick={() => { setDrafts({}); setFailure(null) }}>
            Undo changes
          </Button>
        )}
        <Button icon={Save} disabled={checked.length === 0 || hasProblem} loading={saving} loadingText="Saving…" onClick={onSave}>
          {checked.length > 0 ? `Save ${checked.length} ${checked.length === 1 ? 'change' : 'changes'}` : 'Save'}
        </Button>
      </div>
    </section>
  )
}

/* --------------------------------------------------------- worked example */

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

function WorkedExample() {
  const stationsQ = useQuery({ queryKey: ['prices', 'stations'], queryFn: pricesApi.stations })
  const chemicalsQ = useQuery({ queryKey: ['prices', 'chemicals'], queryFn: pricesApi.chemicals })
  const fieldsQ = useQuery({ queryKey: ['prices', 'fields'], queryFn: pricesApi.exampleFields })

  const [fieldPick, setFieldPick] = useState<number | null>(null)
  const [stationPick, setStationPick] = useState<number | null>(null)
  const [chemPick, setChemPick] = useState<number | null>(null)
  const [doseText, setDoseText] = useState<string | null>(null)

  const fields = fieldsQ.data ?? []
  const stations = stationsQ.data ?? []
  const chemicals = chemicalsQ.data ?? []
  // Start from a middling field: the smallest ones only show the minimum charge.
  const fieldId = fieldPick ?? fields[Math.floor(fields.length / 2)]?.field_id ?? null
  const stationId = stationPick ?? stations[0]?.station_id ?? null
  const chem = chemicals.find((c) => c.chemical_id === (chemPick ?? chemicals[0]?.chemical_id)) ?? null

  const dose = doseText ?? (chem ? String(chem.default_ml_per_acre) : '')
  const doseCheck = chem ? parsePrice(dose, { min: 0, max: 100_000, aboveZero: true }) : null
  const doseProblem = doseCheck && 'problem' in doseCheck ? doseCheck.problem : null
  const doseMl = useDebounced(doseCheck && 'value' in doseCheck ? doseCheck.value : null, 400)

  const quoteQ = useQuery({
    queryKey: ['prices', 'example', fieldId, stationId, chem?.chemical_id ?? null, doseMl],
    enabled: fieldId !== null && stationId !== null && !doseProblem && (!chem || doseMl !== null),
    staleTime: 0,
    queryFn: async () => {
      const q = await quoteSprayJob([fieldId!],
        chem ? [{ chemical_id: chem.chemical_id, ml_per_acre: doseMl! }] : [], stationId)
      if (q.error) throw new Error(`The price could not be worked out: ${q.error}.`)
      return q
    },
  })
  const q = doseProblem ? undefined : quoteQ.data
  const line = q?.chemical_lines[0]
  const loadError = fieldsQ.error ?? stationsQ.error ?? chemicalsQ.error

  return (
    <section className="card" aria-label="What a farmer would pay">
      <h2 className="font-semibold text-neutral-900">What a farmer would pay</h2>
      <p className="text-sm text-neutral-600">
        Worked out by the same calculation as a real booking, from the prices saved now. Save a change to see it here.
      </p>

      {loadError ? (
        <ErrorState compact title="We could not load the example" error={loadError}
          onRetry={() => { fieldsQ.refetch(); stationsQ.refetch(); chemicalsQ.refetch() }} />
      ) : !fieldsQ.data || !stationsQ.data || !chemicalsQ.data ? <Skeleton className="h-56 mt-4" />
      : fields.length === 0 ? <p className="text-sm text-neutral-600 py-4">Add a field first. The example needs one to price.</p> : (
        <>
          <div className="grid sm:grid-cols-2 gap-4 mt-4">
            <Select label="Acres (from a real field)" value={fieldId ?? ''} onChange={(e) => setFieldPick(Number(e.target.value))}>
              {fields.map((f) => (
                <option key={f.field_id} value={f.field_id}>{formatAcres(f.area_acres)} · {f.field_name}</option>
              ))}
            </Select>
            <Select label="Station" value={stationId ?? ''} onChange={(e) => setStationPick(Number(e.target.value))}>
              {stations.map((s) => <option key={s.station_id} value={s.station_id}>{s.station_serial_no}</option>)}
            </Select>
            <Select label="Chemical" value={chem?.chemical_id ?? ''}
              onChange={(e) => { setChemPick(Number(e.target.value)); setDoseText(null) }}>
              {chemicals.map((c) => <option key={c.chemical_id} value={c.chemical_id}>{c.chemical_name}</option>)}
            </Select>
            <Input label="Dose (ml per acre)" inputMode="decimal" value={dose} error={doseProblem ?? undefined}
              onChange={(e) => setDoseText(e.target.value)}
              hint={chem?.min_ml_per_acre != null && chem.max_ml_per_acre != null
                ? `Label rate ${Number(chem.min_ml_per_acre)} to ${Number(chem.max_ml_per_acre)}` : undefined} />
          </div>

          {quoteQ.error && !doseProblem ? (
            <ErrorState compact title="We could not work out the price" error={quoteQ.error} onRetry={() => quoteQ.refetch()} />
          ) : !doseProblem && !q ? <Skeleton className="h-44 mt-5" /> : q && (
            <dl data-testid="price-example" className="mt-5 rounded-xl border border-neutral-200 divide-y divide-neutral-100 text-sm">
              {[
                { label: 'Spraying', value: q.service_cost,
                  note: q.service_cost > Math.round(q.billable_acres * q.price_per_acre * 100) / 100
                    ? 'the minimum charge applies'
                    : `${formatAcres(q.billable_acres)} × ${formatINR(q.price_per_acre)}${
                      q.billable_acres > q.total_acres ? ' (minimum acres apply)' : ''}` },
                { label: line?.chemical_name ?? 'Chemical', value: q.chemical_cost,
                  note: line && `${formatLitres(line.total_ml, 'ml')} at ${formatINR(line.price_per_litre)} per litre, with any markup` },
                { label: `GST ${Number(q.gst_percent)}%`, value: q.gst_amount },
              ].map((r) => (
                <div key={r.label} className="flex items-baseline justify-between gap-4 px-4 py-2.5">
                  <dt className="text-neutral-800">
                    {r.label}
                    {r.note && <span className="block text-xs text-neutral-600">{r.note}</span>}
                  </dt>
                  <dd className="tabular-nums text-neutral-900">{formatINR(r.value)}</dd>
                </div>
              ))}
              <div className="flex items-baseline justify-between gap-4 px-4 py-3 bg-neutral-50 rounded-b-xl">
                <dt className="font-semibold text-neutral-900">Farmer pays</dt>
                <dd data-testid="price-total" className="text-lg font-bold tabular-nums text-neutral-900">{formatINR(q.total_cost)}</dd>
              </div>
            </dl>
          )}
        </>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------- page */

const CHARGES: Array<{ id: keyof Charges; label: string; note: string; unit: string; min: number; max: number }> = [
  { id: 'gst_percent',         label: 'GST',             note: 'Added to spraying and chemicals.',            unit: '%',     min: 0, max: 100 },
  { id: 'min_charge',          label: 'Minimum charge',  note: 'The least a farmer pays for spraying.',       unit: '₹',     min: 0, max: 1_000_000 },
  { id: 'min_billable_acres',  label: 'Minimum acres',   note: 'Smaller fields are charged as this many acres.', unit: 'acres', min: 0, max: 10_000 },
  { id: 'chemical_markup_pct', label: 'Chemical markup', note: 'Added on top of each price per litre.',       unit: '%',     min: 0, max: 500 },
]

export default function PricesPage() {
  const qc = useQueryClient()
  const stationsQ = useQuery({ queryKey: ['prices', 'stations'], queryFn: pricesApi.stations })
  const chemicalsQ = useQuery({ queryKey: ['prices', 'chemicals'], queryFn: pricesApi.chemicals })
  const chargesQ = useQuery({ queryKey: ['prices', 'charges'], queryFn: rulesApi.getPricing })
  const pricing = chargesQ.data

  // The Stations and Chemicals pages show the same columns, so their copies are
  // marked out of date as well.
  const refresh = (...others: string[]) => () => {
    others.forEach((key) => qc.invalidateQueries({ queryKey: [key] }))
    return qc.invalidateQueries({ queryKey: ['prices'] })
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Prices</h1>
        <p className="flex items-start gap-2 text-sm text-neutral-700 mt-1">
          <Info size={15} className="mt-0.5 shrink-0 text-neutral-500" aria-hidden />
          New prices apply to new bookings only. Bookings already made keep their price.
        </p>
      </div>

      <div className="grid xl:grid-cols-2 gap-6 items-start">
        <div className="space-y-6">
          {stationsQ.isLoading ? <CardListSkeleton count={2} /> : !stationsQ.data ? (
            <div className="card"><ErrorState compact title="We could not load the station prices" error={stationsQ.error} onRetry={() => stationsQ.refetch()} /></div>
          ) : (
            <PriceSection title="Spraying, per acre" icon={Radio}
              hint="Each station has its own price."
              rows={stationsQ.data.map((s) => ({
                id: String(s.station_id), label: s.station_serial_no, unit: '₹ per acre',
                note: s.price_per_acre === null ? 'No price set yet' : s.status === 'Active' ? undefined : s.status,
                value: s.price_per_acre === null ? null : Number(s.price_per_acre), min: 0, max: 100_000, aboveZero: true,
              }))}
              save={(id, v) => pricesApi.saveStation(Number(id), v)}
              onSaved={refresh('admin-stations')} />
          )}

          {chargesQ.isLoading ? <CardListSkeleton count={2} /> : !pricing ? (
            <div className="card">
              <ErrorState compact title="We could not load GST and minimums" error={chargesQ.error}
                message={chargesQ.error ? undefined : 'The general price settings are missing from the database.'}
                onRetry={() => chargesQ.refetch()} />
            </div>
          ) : (
            <PriceSection title="GST and minimums" icon={Percent}
              hint={`Used for every station. Changed ${formatDateTimeIST(pricing.updated_at)}`}
              rows={CHARGES.map((c) => ({ ...c, value: Number(pricing[c.id]) }))}
              save={(id, v) => pricesApi.saveCharges(pricing.pricing_id, { [id]: v })}
              onSaved={refresh('pricing-rules')} />
          )}
        </div>

        <WorkedExample />
      </div>

      {chemicalsQ.isLoading ? <CardListSkeleton /> : !chemicalsQ.data ? (
        <div className="card"><ErrorState compact title="We could not load the chemical prices" error={chemicalsQ.error} onRetry={() => chemicalsQ.refetch()} /></div>
      ) : (
        <PriceSection title="Chemicals, per litre" icon={FlaskConical} twoColumns
          hint="Before markup and GST. Only chemicals in use are listed."
          rows={chemicalsQ.data.map((c) => ({
            id: String(c.chemical_id), label: c.chemical_name, unit: '₹ per litre',
            value: Number(c.price_per_litre), changedAt: c.updated_at, min: 0, max: 1_000_000,
          }))}
          save={(id, v) => pricesApi.saveChemical(Number(id), v)}
          onSaved={refresh('admin-chemicals')} />
      )}
    </div>
  )
}
