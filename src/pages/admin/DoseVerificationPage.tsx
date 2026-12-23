import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle, ShieldCheck, ChevronRight, ChevronDown, Filter,
  RefreshCw, ScanLine,
} from 'lucide-react'
import { adminApi } from '@/api/admin'
import { verificationApi, type DispenseLog, type DispenseVerdict } from '@/api/chemicals'
import { supabaseErrorMsg } from '@/api/supabase'
import { Table, TableSkeleton } from '@/components/ui'
import { formatDateTimeIST } from '@/utils/format'

interface Station {
  station_id: number
  station_serial_no: string
  status: string
}

/** Reason code the station writes when a dose is too small for the load cell to
 *  resolve. Such a row is a warning, never a pass. */
const BELOW_LIMIT = 'below_verification_limit'

/** Rough floor for weight verification on this hardware: a ±2 g reading
 *  uncertainty is 3 % of only ~67 g of liquid, which at a typical formulation
 *  density is about 76 mL. The station recomputes the exact floor per cartridge
 *  from its own measured noise. */
const MIN_VERIFIABLE_ML = 76

const VERDICTS: DispenseVerdict[] = ['Verified', 'Deviation_Warning', 'Failed', 'Aborted']

const VERDICT_RANK: Record<DispenseVerdict, number> = {
  Failed: 0, Deviation_Warning: 1, Aborted: 2, Verified: 3,
}

function num(v: number | string | null | undefined, fallback = 0): number {
  const x = typeof v === 'string' ? parseFloat(v) : v
  return x == null || !Number.isFinite(x) ? fallback : x
}

function has(v: number | string | null | undefined): boolean {
  if (v === null || v === undefined || v === '') return false
  const x = typeof v === 'string' ? parseFloat(v) : v
  return Number.isFinite(x)
}

function ml(v: number | string | null | undefined, digits = 1): string {
  return has(v) ? num(v).toFixed(digits) : '—'
}

function isBelowLimit(log: DispenseLog): boolean {
  return (log.failure_reason ?? '').toLowerCase().includes(BELOW_LIMIT)
}

function verdictBadge(log: DispenseLog) {
  if (log.verdict === 'Deviation_Warning' && isBelowLimit(log))
    return <span className="badge-gray" title="Too small for the load cell to resolve">Unverifiable</span>
  switch (log.verdict) {
    case 'Verified':          return <span className="badge-green">Verified</span>
    case 'Deviation_Warning': return <span className="badge-yellow">Deviation_Warning</span>
    case 'Failed':            return <span className="badge-red">Failed</span>
    case 'Aborted':           return <span className="badge-gray">Aborted</span>
  }
}

/* ----------------------------------------------------- plain-words explainer */

function Explanation({ log }: { log: DispenseLog }) {
  const steps = num(log.volume_by_steps_ml)
  const weight = num(log.volume_by_weight_ml)
  const dev = num(log.deviation_percent)
  const absDev = Math.abs(dev)
  const grams = has(log.weight_before_g) && has(log.weight_after_g)
    ? num(log.weight_before_g) - num(log.weight_after_g)
    : null
  const direction = weight < steps ? 'less' : 'more'
  const belowLimit = isBelowLimit(log)
  const tank = log.station_tanks?.tank_index ?? null
  const pumpLabel = tank === null ? 'this pump' : `pump ${tank}`

  let headline: string
  let body: ReactNode

  if (log.verdict === 'Failed' && !belowLimit) {
    headline = 'The dose could not be proven, so the mix was aborted instead of sprayed'
    body = (
      <>
        <p>
          The pump counted out enough steps for <span className="font-mono">{ml(log.volume_by_steps_ml)} mL</span>,
          but the cartridge only got <span className="font-mono">{ml(log.volume_by_weight_ml)} mL</span> lighter
          {grams !== null && <> (a drop of <span className="font-mono">{grams.toFixed(1)} g</span> divided
            by a density of <span className="font-mono">{ml(log.density_kg_per_l, 4)} kg/L</span>)</>}.
          That is <span className="font-mono">{absDev.toFixed(1)} %</span> {direction} liquid than the steps
          claim, past the <span className="font-mono">{ml(log.hard_limit_percent, 1)} %</span> hard limit.
        </p>
        <p>
          The two measurements are independent, so when they disagree this far one of them is
          lying about what went into the drone's tank. In practice that usually means a blocked or
          worn peristaltic tube on {pumpLabel} — a tube that has lost its squeeze moves less liquid
          per revolution while the stepper happily counts the steps anyway. A mis-calibrated{' '}
          <span className="font-mono">pump_steps_per_ml</span>, a wrong density on the chemical row, or
          a cartridge that ran dry mid-dose produce the same disagreement.
        </p>
        <p className="font-medium text-gray-900">
          Because the dose could not be proven, the station stopped the job here rather than send
          the drone out spraying an unknown concentration. Nothing was applied to the field on this
          dose.
        </p>
      </>
    )
  } else if (belowLimit) {
    headline = 'This dose is too small to weigh — reported honestly as unverified, not as a pass'
    body = (
      <>
        <p>
          Only <span className="font-mono">{ml(log.requested_ml)} mL</span> was asked for. Against a
          cartridge that weighs tens of kilograms, the load cell's reading uncertainty of about
          ±2 g is a large share of that dose, so the weight route cannot resolve it to the
          ±<span className="font-mono">{ml(log.tolerance_percent, 1)} %</span> the check demands.
        </p>
        <p>
          Steps say <span className="font-mono">{ml(log.volume_by_steps_ml)} mL</span> and weight says{' '}
          <span className="font-mono">{ml(log.volume_by_weight_ml)} mL</span>, a difference of{' '}
          <span className="font-mono">{dev >= 0 ? '+' : ''}{dev.toFixed(2)} %</span>. The two agree —
          but at this dose size they would agree about as closely whether or not the pump was
          working properly, so agreement proves nothing.
        </p>
        <p className="font-medium text-gray-900">
          Treat it as a dose delivered on the pump's word alone. Below roughly{' '}
          {MIN_VERIFIABLE_ML} mL the second factor is not available, and calling it “Verified”
          would be a false claim. For doses this small, dilute the chemical into a larger carrier
          volume or fit a finer load cell.
        </p>
      </>
    )
  } else if (log.verdict === 'Deviation_Warning') {
    headline = 'Both routes agree closely enough to continue, but not closely enough to ignore'
    body = (
      <>
        <p>
          Steps say <span className="font-mono">{ml(log.volume_by_steps_ml)} mL</span>, weight says{' '}
          <span className="font-mono">{ml(log.volume_by_weight_ml)} mL</span> — a gap of{' '}
          <span className="font-mono">{dev >= 0 ? '+' : ''}{dev.toFixed(2)} %</span>, outside the
          ±<span className="font-mono">{ml(log.tolerance_percent, 1)} %</span> band for a clean pass but
          inside the <span className="font-mono">{ml(log.hard_limit_percent, 1)} %</span> hard limit.
        </p>
        <p>
          The job carried on and the dose was sprayed. A drift of this size is what a peristaltic
          tube looks like as it ages, so recalibrate {pumpLabel} at the next service before it
          crosses the hard limit mid-job.
        </p>
      </>
    )
  } else if (log.verdict === 'Aborted') {
    headline = 'The dispense was stopped before it finished'
    body = (
      <p>
        This cycle was abandoned part-way, so the numbers below are partial and prove nothing
        either way. Look at the operation this belonged to for the reason it stopped — an operator
        abort, a station fault or a failure on another cartridge in the same fill.
      </p>
    )
  } else {
    headline = 'Dose proven twice'
    body = (
      <>
        <p>
          The pump's step count says <span className="font-mono">{ml(log.volume_by_steps_ml)} mL</span> and
          the load cell independently says <span className="font-mono">{ml(log.volume_by_weight_ml)} mL</span>
          {grams !== null && <> (<span className="font-mono">{grams.toFixed(1)} g</span> lighter, divided by{' '}
            <span className="font-mono">{ml(log.density_kg_per_l, 4)} kg/L</span>)</>} — a difference of{' '}
          <span className="font-mono">{dev >= 0 ? '+' : ''}{dev.toFixed(2)} %</span>, inside the
          ±<span className="font-mono">{ml(log.tolerance_percent, 1)} %</span> tolerance.
        </p>
        <p>
          Two measurements that share no hardware landed on the same answer, which is what makes
          this a proof rather than an assumption.
        </p>
      </>
    )
  }

  return (
    <div className="bg-neutral-50 border-t border-neutral-200 px-5 py-4">
      <h4 className="font-semibold text-gray-900 text-sm mb-2">{headline}</h4>
      <div className="text-sm text-gray-600 space-y-2 max-w-4xl">{body}</div>

      <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-2 mt-4 pt-3 border-t border-neutral-200 text-xs">
        {[
          ['Kind', log.kind],
          ['Refill cycle', String(log.refill_cycle)],
          ['Steps commanded', has(log.steps_commanded) ? num(log.steps_commanded).toFixed(0) : '—'],
          ['Steps actually run', has(log.steps_actual) ? num(log.steps_actual).toFixed(0) : '—'],
          ['Steps per mL used', ml(log.pump_steps_per_ml, 4)],
          ['Weight before', has(log.weight_before_g) ? `${num(log.weight_before_g).toFixed(1)} g` : '—'],
          ['Weight after', has(log.weight_after_g) ? `${num(log.weight_after_g).toFixed(1)} g` : '—'],
          ['Density used', has(log.density_kg_per_l) ? `${num(log.density_kg_per_l).toFixed(4)} kg/L` : '—'],
          ['Duration', has(log.duration_ms) ? `${(num(log.duration_ms) / 1000).toFixed(1)} s` : '—'],
          ['Operation', log.operation_id === null ? '—' : `#${log.operation_id}`],
          ['Station', `#${log.station_id}`],
          ['Dispense id', `#${log.dispense_id}`],
        ].map(([label, value]) => (
          <div key={label}>
            <p className="text-gray-400">{label}</p>
            <p className="font-mono text-gray-800">{value}</p>
          </div>
        ))}
      </div>

      {log.failure_reason && (
        <p className="text-xs text-gray-500 mt-3">
          <span className="text-gray-400">Reason code from the station: </span>
          <span className="font-mono">{log.failure_reason}</span>
        </p>
      )}
    </div>
  )
}

/* --------------------------------------------------------------------- page */

export default function DoseVerificationPage() {
  const [stationId, setStationId] = useState<number | ''>('')
  const [verdict, setVerdict] = useState<DispenseVerdict | ''>('')
  const [problemsFirst, setProblemsFirst] = useState(true)
  const [open, setOpen] = useState<number | null>(null)

  const { data: stations = [] } = useQuery<Station[]>({
    queryKey: ['admin-stations'], queryFn: adminApi.listStations,
  })

  const { data: logs = [], isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['dispense-logs', stationId, verdict],
    queryFn: () => verificationApi.list({
      stationId: stationId === '' ? undefined : stationId,
      verdict: verdict === '' ? undefined : verdict,
      limit: 300,
    }),
  })

  const rows = useMemo(() => {
    const copy = [...logs]
    copy.sort((a, b) => {
      if (problemsFirst) {
        const r = VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict]
        if (r !== 0) return r
      }
      return new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
    })
    return copy
  }, [logs, problemsFirst])

  const stats = useMemo(() => {
    const total = logs.length
    const verified = logs.filter((l) => l.verdict === 'Verified').length
    const failed = logs.filter((l) => l.verdict === 'Failed').length
    const aborted = logs.filter((l) => l.verdict === 'Aborted').length
    const unverifiable = logs.filter(isBelowLimit).length
    const worst = logs.reduce((acc, l) => {
      const d = Math.abs(num(l.deviation_percent))
      return has(l.deviation_percent) && d > acc.pct ? { pct: d, log: l } : acc
    }, { pct: 0, log: null as DispenseLog | null })
    return {
      total,
      verified,
      failed,
      aborted,
      unverifiable,
      verifiedPct: total === 0 ? 0 : (verified / total) * 100,
      worst,
    }
  }, [logs])

  const smallDoses = useMemo(
    () => logs.filter((l) => l.kind === 'Chemical' && num(l.requested_ml) > 0 && num(l.requested_ml) < MIN_VERIFIABLE_ML).length,
    [logs],
  )

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Dose verification</h1>
          <p className="text-sm text-gray-500 mt-1">
            Every dose the base station has dispensed, measured twice — once by counting pump steps
            and once by weighing the cartridge. This table is the evidence that what the farmer
            paid for is what went into the tank.
          </p>
        </div>
        <button onClick={() => refetch()} disabled={isFetching} className="btn-secondary flex items-center gap-2 text-sm">
          <RefreshCw size={14} className={isFetching ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>

      {/* Summary tiles */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="card py-4">
          <p className="text-xs text-gray-400">Dispenses logged</p>
          <p className="text-2xl font-bold text-gray-900 mt-0.5">{stats.total}</p>
          <p className="text-[11px] text-gray-400 mt-1">most recent 300</p>
        </div>
        <div className="card py-4">
          <p className="text-xs text-gray-400">Proven on both factors</p>
          <p className={`text-2xl font-bold mt-0.5 ${
            stats.total === 0 ? 'text-gray-400' : stats.verifiedPct >= 95 ? 'text-emerald-600' : 'text-amber-600'
          }`}>
            {stats.total === 0 ? '—' : `${stats.verifiedPct.toFixed(1)}%`}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">{stats.verified} of {stats.total} verified</p>
        </div>
        <div className="card py-4">
          <p className="text-xs text-gray-400">Worst deviation</p>
          <p className={`text-2xl font-bold mt-0.5 ${
            stats.worst.log === null ? 'text-gray-400' : stats.worst.pct >= 8 ? 'text-rose-600' : 'text-gray-900'
          }`}>
            {stats.worst.log === null ? '—' : `${stats.worst.pct.toFixed(1)}%`}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">
            {stats.worst.log === null
              ? 'no measured deviations'
              : `${stats.worst.log.chemicals?.chemical_name ?? 'water'} · dispense #${stats.worst.log.dispense_id}`}
          </p>
        </div>
        <div className="card py-4">
          <p className="text-xs text-gray-400">Failed dose checks</p>
          <p className={`text-2xl font-bold mt-0.5 ${stats.failed > 0 ? 'text-rose-600' : 'text-gray-900'}`}>
            {stats.failed}
          </p>
          <p className="text-[11px] text-gray-400 mt-1">
            {stats.aborted > 0 || stats.unverifiable > 0
              ? [stats.aborted > 0 ? `${stats.aborted} aborted` : null,
                 stats.unverifiable > 0 ? `${stats.unverifiable} unverifiable` : null]
                .filter(Boolean).join(' · ')
              : 'stopped, never sprayed'}
          </p>
        </div>
      </div>

      {/* The honest caveat about small doses */}
      <div className="card bg-neutral-50 border-neutral-200">
        <div className="flex items-start gap-3 text-sm text-gray-600">
          <div className="w-9 h-9 bg-white border border-neutral-200 rounded-lg flex items-center justify-center shrink-0">
            <ScanLine size={17} className="text-neutral-700" />
          </div>
          <div className="space-y-1.5">
            <p className="font-semibold text-gray-900">
              Doses below about {MIN_VERIFIABLE_ML} mL cannot be weight-verified at all
            </p>
            <p>
              A full cartridge weighs roughly 66 kg, and the load cell under it reads to about
              ±2 g. For the weight route to prove a dose to ±3 % the dose has to weigh at least
              around 67 g — about {MIN_VERIFIABLE_ML} mL at a typical formulation density. Under
              that, the noise is bigger than the thing being measured.
            </p>
            <p>
              Those rows come back as <span className="badge-yellow align-middle">Deviation_Warning</span>{' '}
              with reason <span className="font-mono text-xs">{BELOW_LIMIT}</span>, and are shown here as{' '}
              <span className="badge-gray align-middle">Unverifiable</span> rather than as passes. The
              dose may well be correct — it simply rests on the pump's step count alone, with no
              second opinion.
              {smallDoses > 0 && (
                <> {smallDoses} dose{smallDoses > 1 ? 's' : ''} in this view
                  {smallDoses > 1 ? ' were' : ' was'} under that floor.</>
              )}
            </p>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="card py-4">
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex items-center gap-2 text-sm text-gray-500 pb-2.5">
            <Filter size={15} /> Filter
          </div>
          <div className="min-w-[14rem]">
            <label className="block text-xs font-medium text-gray-500 mb-1">Base station</label>
            <select className="input" value={stationId}
              onChange={(e) => setStationId(e.target.value === '' ? '' : Number(e.target.value))}>
              <option value="">All stations</option>
              {stations.map((s) => (
                <option key={s.station_id} value={s.station_id}>{s.station_serial_no} — #{s.station_id}</option>
              ))}
            </select>
          </div>
          <div className="min-w-[12rem]">
            <label className="block text-xs font-medium text-gray-500 mb-1">Verdict</label>
            <select className="input" value={verdict}
              onChange={(e) => setVerdict(e.target.value === '' ? '' : e.target.value as DispenseVerdict)}>
              <option value="">All verdicts</option>
              {VERDICTS.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">Order</label>
            <div className="flex bg-neutral-100 rounded-xl p-1 border border-neutral-200">
              {[
                { key: true, label: 'Problems first' },
                { key: false, label: 'Newest first' },
              ].map((o) => (
                <button key={String(o.key)} onClick={() => setProblemsFirst(o.key)}
                  className={`px-3 py-1.5 text-sm font-medium rounded-lg transition-all ${
                    problemsFirst === o.key ? 'bg-neutral-900 text-white shadow-sm' : 'text-gray-500 hover:text-gray-800'
                  }`}>
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Table */}
      {isLoading ? (
        <TableSkeleton cols={6} />
      ) : isError ? (
        <div className="card border-rose-200 bg-rose-50/50">
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="text-rose-600 mt-0.5 shrink-0" />
            <div>
              <h2 className="font-semibold text-rose-900">Could not load the dispense log</h2>
              <p className="text-sm text-rose-700 mt-1">{supabaseErrorMsg(error, 'Unknown error')}</p>
              <p className="text-xs text-rose-600 mt-2">
                Reading this table needs an Operator or Admin account under row-level security.
              </p>
              <button onClick={() => refetch()} className="btn-secondary mt-4 text-sm">Try again</button>
            </div>
          </div>
        </div>
      ) : rows.length === 0 ? (
        <div className="card text-center py-14">
          <ShieldCheck size={26} className="mx-auto mb-3 text-neutral-300" />
          <p className="font-medium text-gray-700">No dispenses recorded{stationId === '' ? '' : ' for this station'}</p>
          <p className="text-sm text-gray-500 mt-1 max-w-lg mx-auto">
            {verdict === '' && stationId === ''
              ? 'The station agent writes a row here for every chemical, water and flush dose it dispenses. Nothing has been dispensed yet.'
              : 'Nothing matches this filter. Clear it to see the whole audit trail.'}
          </p>
        </div>
      ) : (
        <>
        <Table.CardList items={rows} getKey={(log) => log.dispense_id} render={(log) => (
          <>
            <button className="w-full text-left" aria-expanded={open === log.dispense_id}
              onClick={() => setOpen(open === log.dispense_id ? null : log.dispense_id)}>
              <span className="flex items-start justify-between gap-3">
                <span className="font-medium text-gray-900">
                  {log.chemicals?.chemical_name ?? log.kind.replace('_', ' ')}
                </span>
                {verdictBadge(log)}
              </span>
              <span className="block text-xs text-gray-500 mt-1">
                {formatDateTimeIST(log.started_at)}
                {log.booking_id !== null && ` · booking #${log.booking_id}`}
                {log.station_tanks?.tank_index != null && ` · tank ${log.station_tanks.tank_index}`}
              </span>
              <span className="block text-sm text-gray-700 mt-1.5">
                Asked {ml(log.requested_ml)} mL · steps {ml(log.volume_by_steps_ml)} · weight {ml(log.volume_by_weight_ml)}
              </span>
              <span className="mt-1.5 flex items-center gap-1 text-xs font-medium text-gray-500">
                {open === log.dispense_id ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {open === log.dispense_id ? 'Hide' : 'Show'} the reasoning
              </span>
            </button>
            {open === log.dispense_id && <div className="-mx-4 -mb-4 overflow-hidden rounded-b-2xl"><Explanation log={log} /></div>}
          </>
        )} />
        <Table className="hidden sm:block">
          <Table.Root>
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                {['', 'Time', 'Booking', 'Tank', 'Chemical', 'Requested mL', 'By steps mL',
                  'By weight mL', 'Deviation mL', 'Deviation %', 'Tolerance %', 'Verdict'].map((h) => (
                  <th key={h} className="px-3 py-3 text-left font-medium text-xs uppercase tracking-wide whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {rows.map((log) => {
                const expanded = open === log.dispense_id
                const belowLimit = isBelowLimit(log)
                const tone =
                  log.verdict === 'Failed' ? 'bg-rose-50/50'
                  : log.verdict === 'Deviation_Warning' && !belowLimit ? 'bg-amber-50/40'
                  : ''
                return (
                  <Fragment key={log.dispense_id}>
                    <tr
                      className={`hover:bg-gray-50 cursor-pointer ${tone}`}
                      onClick={() => setOpen(expanded ? null : log.dispense_id)}>
                      <td className="px-3 py-3 text-gray-400">
                        {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap text-gray-600">
                        {formatDateTimeIST(log.started_at)}
                      </td>
                      <td className="px-3 py-3 font-mono text-gray-500">
                        {log.booking_id === null ? '—' : `#${log.booking_id}`}
                      </td>
                      <td className="px-3 py-3 font-mono text-gray-700">
                        {log.station_tanks?.tank_index ?? '—'}
                      </td>
                      <td className="px-3 py-3">
                        {log.chemicals?.chemical_name ?? (
                          <span className="text-gray-400">{log.kind.replace('_', ' ')}</span>
                        )}
                      </td>
                      <td className="px-3 py-3 font-mono">{ml(log.requested_ml)}</td>
                      <td className="px-3 py-3 font-mono">{ml(log.volume_by_steps_ml)}</td>
                      <td className="px-3 py-3 font-mono">{ml(log.volume_by_weight_ml)}</td>
                      <td className="px-3 py-3 font-mono text-gray-600">
                        {has(log.deviation_ml) ? `${num(log.deviation_ml) >= 0 ? '+' : ''}${num(log.deviation_ml).toFixed(1)}` : '—'}
                      </td>
                      <td className={`px-3 py-3 font-mono font-medium ${
                        !has(log.deviation_percent) ? 'text-gray-400'
                        : Math.abs(num(log.deviation_percent)) > num(log.hard_limit_percent) ? 'text-rose-700'
                        : Math.abs(num(log.deviation_percent)) > num(log.tolerance_percent) ? 'text-amber-700'
                        : 'text-gray-700'
                      }`}>
                        {has(log.deviation_percent)
                          ? `${num(log.deviation_percent) >= 0 ? '+' : ''}${num(log.deviation_percent).toFixed(2)}`
                          : '—'}
                      </td>
                      <td className="px-3 py-3 font-mono text-gray-500 whitespace-nowrap">
                        ±{ml(log.tolerance_percent, 1)}
                        <span className="text-gray-300"> / {ml(log.hard_limit_percent, 1)}</span>
                      </td>
                      <td className="px-3 py-3">{verdictBadge(log)}</td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={12} className="p-0"><Explanation log={log} /></td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </Table.Root>
        </Table>
        </>
      )}

      <p className="text-xs text-gray-400">
        Rows are written by the base station as each dose completes and are never edited from this
        screen. Tolerance is the band for a clean pass; the second figure is the hard limit past
        which the job stops.
      </p>
    </div>
  )
}
