import { useAuth } from '@/contexts/AuthContext'
import { useEffect, useMemo, useState } from 'react'
import { useQuery, useMutation, keepPreviousData } from '@tanstack/react-query'
import { fieldsApi, Field } from '@/api/fields'
import { bookingsApi, SlotResponse, CartridgeConfig, PriceChangedError, SlotUnavailableError } from '@/api/bookings'
import { listStationCoverage } from '@/api/coverage'
import {
  chemicalsApi, quoteSprayJob, densityUnconfirmed,
  type Chemical, type Quote,
} from '@/api/chemicals'
import { useNavigate, Navigate, Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { apiErrorMsg } from '@/api/client'
import { supabase, supabaseErrorMsg } from '@/api/supabase'
import {
  CheckCircle2, ChevronRight, ChevronLeft, Loader2, FlaskConical,
  AlertTriangle, Info, Droplets, RotateCw, Clock, Hand, Radio,
} from 'lucide-react'
import { formatDateIST, formatDuration, formatINR, formatLitres, toISTDateInput } from '@/utils/format'

// ── Wizard state ──────────────────────────────────────────────────────────────

/** One chemical the farmer ticked, with the dose they want. Order is the order
 *  they ticked them in — it decides the legacy cartridge_1..5 mapping. */
interface Selection {
  chemical_id: number
  ml_per_acre: number
}

interface WizardState {
  selectedFields:   number[]
  date:             string
  selections:       Selection[]
  selectedSlot:     string | null   // "HH:MM"
  slotResponse:     SlotResponse | null
  drone_id:         number | null
  station_id:       number | null
  /** crop variety and date of plantation, per field */
  cropInfo:         Record<number, { variety: string; planted: string }>
}

/** Today's date in India, as YYYY-MM-DD. */
function todayIst(): string {
  return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
}

function cropInfoOk(c: { variety: string; planted: string } | undefined): boolean {
  return !!c && c.variety.trim().length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(c.planted) && c.planted <= todayIst()
}

const EMPTY_CART: CartridgeConfig = {
  cartridge_1_ml_per_acre: 0,
  cartridge_2_ml_per_acre: 0,
  cartridge_3_ml_per_acre: 0,
  cartridge_4_ml_per_acre: 0,
  cartridge_5_ml_per_acre: 0,
}

/** The station carries 8 cartridges, but `job_configurations` only has five
 *  columns. Everything the farmer picked is stored in `booking_chemicals`;
 *  the first five also go into the legacy columns so already-deployed
 *  consumers of job_configurations keep working. */
const LEGACY_CARTRIDGE_SLOTS = 5

function legacyCartridgeConfig(selections: Selection[]): CartridgeConfig {
  const cfg: CartridgeConfig = { ...EMPTY_CART }
  selections.slice(0, LEGACY_CARTRIDGE_SLOTS).forEach((s, i) => {
    const key = `cartridge_${i + 1}_ml_per_acre` as keyof CartridgeConfig
    cfg[key] = Math.max(0, Math.round(Number(s.ml_per_acre) || 0))
  })
  return cfg
}

/** Order the catalogue is shown in. Anything with a type we don't know about
 *  (the water carrier, for instance) is appended, never dropped. */
const TYPE_ORDER = ['Herbicide', 'Insecticide', 'Fungicide', 'Fertilizer', 'Biostimulant']

const steps = ['Select Fields', 'Spray Configuration', 'Date & Time Slot', 'Confirm & Pay']

// ── Helpers ───────────────────────────────────────────────────────────────────

const n = (v: unknown): number => {
  const x = Number(v)
  return Number.isFinite(x) ? x : 0
}

const inr = (v: unknown): string => formatINR(n(v))

/** Label rate band as text, e.g. "600–1600 ml/acre". */
function labelBand(c: Chemical): string | null {
  const lo = c.min_ml_per_acre == null ? null : n(c.min_ml_per_acre)
  const hi = c.max_ml_per_acre == null ? null : n(c.max_ml_per_acre)
  if (lo == null && hi == null) return null
  if (lo != null && hi != null) return `${lo}–${hi} ml/acre`
  if (lo != null) return `min ${lo} ml/acre`
  return `max ${hi} ml/acre`
}

/** Above the label maximum: the server refuses the booking. */
function aboveMaximum(c: Chemical | undefined, rate: number): boolean {
  return n(c?.max_ml_per_acre) > 0 && rate > n(c?.max_ml_per_acre)
}

function outsideLabelRate(c: Chemical, rate: number): boolean {
  if (!(rate > 0)) return false
  const lo = c.min_ml_per_acre == null ? null : n(c.min_ml_per_acre)
  const hi = c.max_ml_per_acre == null ? null : n(c.max_ml_per_acre)
  if (lo != null && lo > 0 && rate < lo) return true
  if (hi != null && hi > 0 && rate > hi) return true
  return false
}

/** Debounce the quote inputs so a typed rate doesn't fire an RPC per keystroke. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function BookServicePage() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [step, setStep] = useState(0)
  const [state, setState] = useState<WizardState>({
    selectedFields: [],
    cropInfo: {},
    date: toISTDateInput(),
    selections: [],
    selectedSlot: null,
    slotResponse: null,
    drone_id: null,
    station_id: null,
  })

  const { data: verifiedFields = [], isLoading } = useQuery({
    queryKey: ['fields-verified'],
    queryFn: fieldsApi.listVerified,
  })

  // Every field the farmer owns, so we can explain the ones that are missing
  // from the list above rather than letting them silently disappear.
  const { data: allFields = [], isLoading: loadingAllFields, isSuccess: allFieldsLoaded } = useQuery({
    queryKey: ['fields'],
    queryFn: fieldsApi.list,
  })

  const { data: stations = [] } = useQuery({
    queryKey: ['station-coverage'],
    queryFn: listStationCoverage,
    staleTime: 5 * 60_000,
  })
  const stationName = (id: number | null | undefined) =>
    stations.find((s) => s.station_id === id)?.station_serial_no ?? null

  /** Fields we hold on record but have no base station for. The customer asked
   *  that these are never offered a schedule — just a "we're working on it". */
  const awaitingCoverage = useMemo(
    () => allFields.filter((f: Field) => f.coverage_status === 'Outside_Coverage'),
    [allFields],
  )

  // The station comes from the selected fields (all fields in a booking must
  // belong to one station) until the slot lookup confirms it at step 2.
  const stationIdForQuote = useMemo(() => {
    const f = verifiedFields.find((x: Field) => state.selectedFields.includes(x.field_id))
    return state.station_id ?? f?.station_id ?? null
  }, [verifiedFields, state.selectedFields, state.station_id])

  // Only what is loaded in this station's tanks can be sprayed from it.
  const { data: loadedIds, isLoading: loadingLoaded } = useQuery({
    queryKey: ['station-loaded-chemicals', stationIdForQuote],
    enabled: stationIdForQuote != null,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('station_loaded_chemicals', { p_station_id: stationIdForQuote })
      if (error) throw error
      return new Set(((data ?? []) as Array<number | string>).map(Number))
    },
    staleTime: 60_000,
  })

  // ── Chemical catalogue ──────────────────────────────────────────────────
  const {
    data: allChemicals = [],
    isLoading: loadingCatalogue,
    isError: chemsError,
    error: chemsErrObj,
    refetch: refetchChems,
  } = useQuery({
    queryKey: ['chemicals', 'active'],
    queryFn: () => chemicalsApi.list(),
    staleTime: 5 * 60_000,
  })
  const loadingChems = loadingCatalogue || (stationIdForQuote != null && loadingLoaded)
  const chemicals = useMemo(
    () => (loadedIds ? allChemicals.filter((c) => loadedIds.has(Number(c.chemical_id))) : []),
    [allChemicals, loadedIds],
  )

  const chemById = useMemo(() => {
    const m = new Map<number, Chemical>()
    chemicals.forEach((c) => m.set(c.chemical_id, c))
    return m
  }, [chemicals])

  const grouped = useMemo(() => {
    const byType = new Map<string, Chemical[]>()
    chemicals.forEach((c) => {
      const t = c.chemical_type || 'Other'
      if (!byType.has(t)) byType.set(t, [])
      byType.get(t)!.push(c)
    })
    const known = TYPE_ORDER.filter((t) => byType.has(t))
    const rest = [...byType.keys()].filter((t) => !TYPE_ORDER.includes(t)).sort()
    return [...known, ...rest].map((t) => [t, byType.get(t)!] as const)
  }, [chemicals])


  // ── Live quote ──────────────────────────────────────────────────────────
  const quoteInput = useDebounced(
    { fields: state.selectedFields, selections: state.selections, station: stationIdForQuote },
    400,
  )
  const validSelections = quoteInput.selections.filter((s) => n(s.ml_per_acre) > 0)

  const {
    data: quote,
    isFetching: quoting,
    isError: quoteFailed,
    error: quoteErrObj,
    refetch: refetchQuote,
  } = useQuery<Quote>({
    queryKey: ['spray-quote', quoteInput.fields, validSelections, quoteInput.station],
    queryFn: () => quoteSprayJob(
      quoteInput.fields,
      validSelections.map((s) => ({ chemical_id: s.chemical_id, ml_per_acre: n(s.ml_per_acre) })),
      quoteInput.station,
    ),
    enabled: quoteInput.fields.length > 0 && validSelections.length > 0,
    placeholderData: keepPreviousData,
  })

  const liveQuote = quote && !quote.error ? quote : null
  // Set when the server says the price moved. Holds the total shown before.
  const [oldTotal, setOldTotal] = useState<number | null>(null)

  const { isFetching: loadingSlots, error: slotError } = useQuery({
    queryKey: ['slots', state.selectedFields, state.date],
    queryFn: async () => {
      try {
        const res = await bookingsApi.getSlots({
          field_ids: state.selectedFields,
          date: state.date,
        })
        setState((s) => ({
          ...s,
          slotResponse: res,
          selectedSlot: null,
          drone_id: res.drone_id,
          station_id: res.station_id
        }))
        return res
      } catch (err) {
        // Drop the previous answer, or the grid would keep offering slots that
        // the server has just refused.
        setState((s) => ({ ...s, slotResponse: null, selectedSlot: null }))
        throw err
      }
    },
    // A coverage refusal is an answer, not a transport failure — retrying it
    // three times only delays the explanation.
    retry: false,
    enabled: step === 2 && state.selectedFields.length > 0 && !!state.date,
  })

  const coverageBlock = slotError instanceof SlotUnavailableError ? slotError : null

  const createBooking = useMutation({
    mutationFn: () => bookingsApi.create({
      field_ids:        state.selectedFields,
      cartridge_config: legacyCartridgeConfig(state.selections),
      scheduled_start:  `${state.date}T${state.selectedSlot}:00`,
      // The station may have several drones; the slot decides which one is free.
      drone_id:         (state.selectedSlot
                          && state.slotResponse?.slot_drones?.[state.selectedSlot])
                        || state.drone_id!,
      station_id:       state.station_id!,
      chemicals:        state.selections.map((s) => ({ chemical_id: s.chemical_id, ml_per_acre: n(s.ml_per_acre) })),
      quoted_total_paise: liveQuote!.total_paise,
      field_details: state.selectedFields.map((id) => ({
        field_id: id,
        crop_variety: (state.cropInfo[id]?.variety ?? '').trim(),
        planting_date: state.cropInfo[id]?.planted ?? '',
      })),
    }),
    onSuccess: (summary) => {
      setOldTotal(null)
      if (summary.razorpay) {
        // Collect all data required to create the booking on backend
        const details = {
          field_ids:        state.selectedFields,
          cartridge_config: legacyCartridgeConfig(state.selections),
          scheduled_start:  summary.scheduled_start, // use the normalized start from backend
          scheduled_end:    summary.scheduled_end,
          total_cost:       summary.total_cost,
          drone_id:         state.drone_id,
          station_id:       state.station_id,
          temp_ref_id:      summary.temp_ref_id
        }
        openRazorpay(summary.razorpay, details)
      } else {
        toast.error('Razorpay initialization failed. Contact support.')
      }
    },
    onError: (err: unknown) => {
      if (err instanceof PriceChangedError) {
        setOldTotal(liveQuote?.total_cost ?? null)
        void refetchQuote()
      }
      toast.error(apiErrorMsg(err, 'Booking failed'))
    },
  })

  const openRazorpay = (rz: NonNullable<typeof createBooking.data>['razorpay'], details: any) => {
    if (!rz) return
    const options = {
      key:      rz.razorpay_key_id,
      amount:   rz.amount_paise,
      currency: rz.currency,
      name:     'HecTerra',
      description: 'Drone Spray Service',
      order_id: rz.razorpay_order_id,
      // The farmer gave these at sign-up; don't make them type them again.
      prefill: {
        name:    user?.full_name ?? '',
        email:   user?.email ?? '',
        contact: user?.mobile_number ?? '',
      },
      handler: async (response: {
        razorpay_order_id: string
        razorpay_payment_id: string
        razorpay_signature: string
      }) => {
        try {
          const verifyRes = await bookingsApi.verifyPayment({
            razorpay_order_id:    response.razorpay_order_id,
            razorpay_payment_id:  response.razorpay_payment_id,
            razorpay_signature:   response.razorpay_signature,
          }, details)
          toast.success('Payment successful! Booking confirmed.')

          navigate(`/farmer/bookings/${verifyRes.booking_id}`)
        } catch {
          toast.error('Payment verification failed. Contact support.')
        }
      },
      theme: { color: '#16a34a' },
    }
    // @ts-expect-error Razorpay loaded via CDN
    const rzp = new window.Razorpay(options)
    rzp.open()
  }

  const totalArea = verifiedFields
    .filter((f) => state.selectedFields.includes(f.field_id))
    .reduce((sum, f) => sum + n(f.area_acres), 0)

  const totalMlPerAcre = state.selections.reduce((s, sel) => s + n(sel.ml_per_acre), 0)

  // Chemicals that cannot be dosed by the station's peristaltic pumps.
  const handMixChems = state.selections
    .map((s) => chemById.get(s.chemical_id))
    .filter((c): c is Chemical => !!c && c.is_pumpable === false)

  const offLabelChems = state.selections
    .map((s) => ({ chem: chemById.get(s.chemical_id), rate: n(s.ml_per_acre) }))
    .filter((x): x is { chem: Chemical; rate: number } =>
      !!x.chem && outsideLabelRate(x.chem, x.rate))

  const setCrop = (fieldId: number, patch: Partial<{ variety: string; planted: string }>) =>
    setState((s) => ({
      ...s,
      cropInfo: { ...s.cropInfo, [fieldId]: { ...(s.cropInfo[fieldId] ?? { variety: '', planted: '' }), ...patch } },
    }))

  const next = () => setStep((s) => Math.min(s + 1, 3))
  const prev = () => setStep((s) => Math.max(s - 1, 0))

  const canNext = () => {
    if (step === 0) {
      return state.selectedFields.length > 0 && state.selectedFields.every((id) => cropInfoOk(state.cropInfo[id]))
    }
    if (step === 1) {
      return state.selections.length > 0 && state.selections.every((s) =>
        n(s.ml_per_acre) > 0 && !aboveMaximum(chemById.get(s.chemical_id), n(s.ml_per_acre)))
    }
    if (step === 2) return !!state.selectedSlot
    return false
  }

  const isSelected = (id: number) => state.selections.some((s) => s.chemical_id === id)
  const rateOf = (id: number) => state.selections.find((s) => s.chemical_id === id)?.ml_per_acre ?? 0

  const toggleChemical = (c: Chemical, on: boolean) =>
    setState((s) => ({
      ...s,
      selections: on
        ? [...s.selections, { chemical_id: c.chemical_id, ml_per_acre: n(c.default_ml_per_acre) }]
        : s.selections.filter((x) => x.chemical_id !== c.chemical_id),
    }))

  const setRate = (id: number, val: number) =>
    setState((s) => ({
      ...s,
      selections: s.selections.map((x) =>
        x.chemical_id === id ? { ...x, ml_per_acre: val } : x),
    }))

  // A farmer with no field at all has nothing to do here — step 1 would be an
  // empty box above a disabled button. Send them where the work actually starts.
  // Guarded on `allFieldsLoaded` so a slow query never bounces someone who does
  // have fields, and `replace`d so Back does not land them straight back here.
  // Having fields but none bookable is a different situation and is explained
  // in place below, not redirected.
  if (allFieldsLoaded && allFields.length === 0) {
    return <Navigate to="/farmer/fields/new" replace />
  }

  if (loadingAllFields && !allFields.length) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 size={28} className="animate-spin text-brand-500" />
      </div>
    )
  }

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Book Spray Service</h1>
        <p className="text-gray-500 text-sm mt-1">Complete the booking in a few steps.</p>
      </div>

      {/* Progress */}
      <div className="flex items-center gap-2">
        {steps.map((label, i) => (
          <div key={label} className="flex items-center gap-2">
            <div className={`flex items-center justify-center w-7 h-7 rounded-full text-xs font-bold transition-colors ${
              i < step ? 'bg-brand-600 text-white' :
              i === step ? 'bg-brand-600 text-white ring-4 ring-brand-100' :
              'bg-gray-100 text-gray-400'
            }`}>
              {i < step ? <CheckCircle2 size={14} /> : i + 1}
            </div>
            <span className={`text-xs font-medium hidden sm:block ${i === step ? 'text-brand-700' : 'text-gray-400'}`}>
              {label}
            </span>
            {i < steps.length - 1 && <div className="w-8 h-px bg-gray-200 hidden sm:block" />}
          </div>
        ))}
      </div>

      <div className="card">
        {/* Step 0 — Select Fields */}
        {step === 0 && (
          <div className="space-y-4">
            <h2 className="font-semibold text-gray-900">Select Fields to Spray</h2>

            {awaitingCoverage.length > 0 && (
              <div data-testid="awaiting-coverage-notice"
                className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50 flex items-start gap-2">
                <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="font-semibold text-amber-900">
                    {awaitingCoverage.length === 1
                      ? `"${awaitingCoverage[0].field_name}" is not listed below`
                      : `${awaitingCoverage.length} of your fields are not listed below`}
                  </p>
                  <p className="text-amber-700 mt-1">
                    We're working on bringing drone spraying to{' '}
                    {awaitingCoverage.length === 1 ? 'that area' : 'those areas'}. Spray scheduling opens as soon as a
                    base station reaches you — our team has been notified and will get in touch. Nothing more is needed
                    from you.
                  </p>
                  <p className="text-amber-600 text-xs mt-2">
                    {awaitingCoverage.map((f: Field) => f.field_name).join(' · ')}
                  </p>
                </div>
              </div>
            )}

            {isLoading ? (
              <div className="flex justify-center py-8"><Loader2 size={24} className="animate-spin text-brand-500" /></div>
            ) : verifiedFields.length === 0 ? (
              // They have fields, just none that can be sprayed yet. Say which
              // gate each one is waiting on, and always leave a way forward.
              <div data-testid="nothing-bookable" className="text-center py-10">
                <p className="text-gray-700 font-medium">None of your fields is ready to spray yet.</p>

                <div className="mt-4 text-sm text-gray-500 max-w-md mx-auto space-y-1.5 text-left">
                  {allFields.map((f: Field) => {
                    const why = f.coverage_status === 'Outside_Coverage'
                      ? 'outside our service area — we will contact you when that changes'
                      : f.coverage_status === 'Pending'
                        ? 'we are still checking which base station serves it'
                        : !f.is_verified
                          ? 'waiting for our operator to visit and verify it'
                          : 'its base station is not active right now'
                    return (
                      <p key={f.field_id} className="flex gap-2">
                        <span className="text-gray-400">•</span>
                        <span><span className="text-gray-700 font-medium">{f.field_name}</span> — {why}</span>
                      </p>
                    )
                  })}
                </div>

                <div className="flex flex-col sm:flex-row gap-3 justify-center mt-6">
                  <Link to="/farmer/fields/new" className="btn-primary text-sm">Add another field</Link>
                  <Link to="/farmer/fields" className="btn-secondary text-sm">View my fields</Link>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {(() => {
                  const firstSelectedField = verifiedFields.find((f: Field) => state.selectedFields.includes(f.field_id))
                  const filterStationId = firstSelectedField?.station_id

                  const displayFields = filterStationId
                    ? verifiedFields.filter((f: Field) => f.station_id === filterStationId)
                    : verifiedFields

                  const hidden = filterStationId
                    ? verifiedFields.filter((f: Field) => f.station_id !== filterStationId)
                    : []

                  return (
                    <>
                      {filterStationId && (
                        <p className="text-xs text-brand-700 bg-brand-50 border border-brand-100 rounded-lg px-3 py-2 flex items-center gap-1.5">
                          <Radio size={12} className="flex-shrink-0" />
                          Flying from base station{' '}
                          <span className="font-semibold">{stationName(filterStationId) ?? `#${filterStationId}`}</span>
                        </p>
                      )}
                      {displayFields.map((f: Field) => {
                        const selected = state.selectedFields.includes(f.field_id)
                        return (
                          <label key={f.field_id}
                            className={`flex items-center gap-4 p-4 rounded-xl border-2 cursor-pointer transition-colors ${
                              selected ? 'border-brand-500 bg-brand-50' : 'border-gray-100 hover:border-brand-200'
                            }`}>
                            <input type="checkbox" checked={selected}
                              onChange={(e) => {
                                setState((s) => ({
                                  ...s,
                                  selectedFields: e.target.checked
                                    ? [...s.selectedFields, f.field_id]
                                    : s.selectedFields.filter((id) => id !== f.field_id),
                                }))
                              }}
                              className="accent-brand-600 w-4 h-4" />
                            <div className="flex-1">
                              <p className="font-medium text-gray-900">{f.field_name}</p>
                              <p className="text-sm text-gray-500">{f.crop_type} · {n(f.area_acres).toFixed(2)} acres</p>
                              {selected && (
                                <div className="mt-3 grid sm:grid-cols-2 gap-3">
                                  <div className="block text-xs font-medium text-gray-700">
                                    Crop variety <span className="text-red-500">*</span>
                                    <input className="input mt-1 text-sm" maxLength={60}
                                      placeholder="e.g. Sona Masuri"
                                      aria-label={`Crop variety for ${f.field_name}`}
                                      value={state.cropInfo[f.field_id]?.variety ?? ''}
                                      onChange={(e) => setCrop(f.field_id, { variety: e.target.value })} />
                                  </div>
                                  <div className="block text-xs font-medium text-gray-700">
                                    Date of plantation <span className="text-red-500">*</span>
                                    <input type="date" className="input mt-1 text-sm" max={todayIst()}
                                      aria-label={`Date of plantation for ${f.field_name}`}
                                      value={state.cropInfo[f.field_id]?.planted ?? ''}
                                      onChange={(e) => setCrop(f.field_id, { planted: e.target.value })} />
                                  </div>
                                  {!cropInfoOk(state.cropInfo[f.field_id]) && (
                                    <p className="sm:col-span-2 text-xs text-amber-700">
                                      Enter the crop variety and the date of plantation (not in the future) to continue.
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          </label>
                        )
                      })}
                      {hidden.length > 0 && (
                        <div data-testid="mixed-station-notice"
                          className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                          <p className="font-medium text-gray-700">
                            {hidden.length} other field{hidden.length !== 1 ? 's are' : ' is'} hidden
                          </p>
                          <p className="mt-0.5">
                            One spray run is flown by one drone from one base station, so a booking cannot mix fields
                            served by different stations. Finish this booking, then start another for{' '}
                            {[...new Set(hidden.map((f: Field) => stationName(f.station_id) ?? `station #${f.station_id}`))].join(', ')}.
                          </p>
                        </div>
                      )}
                    </>
                  )
                })()}
              </div>
            )}
            {state.selectedFields.length > 0 && (
              <div className="text-sm text-brand-700 font-medium bg-brand-50 px-4 py-2 rounded-lg">
                Total area: {totalArea.toFixed(2)} acres
              </div>
            )}
          </div>
        )}

        {/* Step 1 — Chemicals & dose */}
        {step === 1 && (
          <div className="space-y-5">
            <h2 className="font-semibold text-gray-900">Spray Configuration</h2>

            <div>
              <div className="flex items-center gap-2 mb-1">
                <FlaskConical size={16} className="text-brand-600" />
                <p className="text-sm font-medium text-gray-700">Chemicals &amp; Dose</p>
              </div>
              <p className="text-xs text-gray-400 mb-4">
                Pick the products to spray. Each one is loaded into its own cartridge at the base
                station and metered per acre — the rate is pre-filled from the label dose.
              </p>

              {loadingChems ? (
                <div className="flex justify-center py-10">
                  <Loader2 size={24} className="animate-spin text-brand-500" />
                </div>
              ) : chemsError ? (
                <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 text-sm text-rose-700">
                  <p className="font-medium flex items-center gap-2">
                    <AlertTriangle size={14} /> Could not load the chemical catalogue
                  </p>
                  <p className="text-xs mt-1 text-rose-600">{supabaseErrorMsg(chemsErrObj, 'Please try again.')}</p>
                  <button type="button" onClick={() => refetchChems()}
                    className="btn-secondary mt-3 text-xs py-1.5 px-3">Retry</button>
                </div>
              ) : chemicals.length === 0 ? (
                <div className="text-center py-10 text-gray-400 text-sm">
                  <p>No chemicals are loaded at the base station that serves this field.</p>
                  <p className="mt-1">Contact HecTerra support before booking.</p>
                </div>
              ) : (
                <div className="space-y-5">
                  {grouped.map(([type, list]) => (
                    <div key={type}>
                      <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest mb-2">
                        {type}
                      </p>
                      <div className="space-y-2">
                        {list.map((c) => {
                          const selected = isSelected(c.chemical_id)
                          const rate = n(rateOf(c.chemical_id))
                          const offLabel = selected && outsideLabelRate(c, rate)
                          const band = labelBand(c)
                          return (
                            <div key={c.chemical_id}
                              className={`rounded-xl border-2 transition-colors ${
                                selected ? 'border-brand-500 bg-brand-50' : 'border-gray-100 hover:border-brand-200'
                              }`}>
                              <div className="flex items-start gap-3 p-3">
                                <input
                                  id={`chem-${c.chemical_id}`}
                                  type="checkbox"
                                  checked={selected}
                                  onChange={(e) => toggleChemical(c, e.target.checked)}
                                  className="accent-brand-600 w-4 h-4 mt-1 flex-shrink-0" />
                                <label htmlFor={`chem-${c.chemical_id}`} className="flex-1 min-w-0 cursor-pointer">
                                  <p className="font-medium text-gray-900 text-sm leading-tight">
                                    {c.chemical_name}
                                    {c.trade_name && (
                                      <span className="text-gray-500 font-normal"> · {c.trade_name}</span>
                                    )}
                                  </p>
                                  <p className="text-xs text-gray-500 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                                    {c.formulation && <span className="badge-gray">{c.formulation}</span>}
                                    {band && <span>Label rate {band}</span>}
                                    <span>· {inr(c.price_per_litre)}/L</span>
                                    {c.is_pumpable === false && (
                                      <span className="badge-orange">
                                        <Hand size={10} className="mr-1" /> Hand pre-mix
                                      </span>
                                    )}
                                  </p>
                                </label>

                                <div className="flex items-center gap-2 flex-shrink-0">
                                  <input
                                    type="number"
                                    min={0}
                                    step={10}
                                    aria-label={`${c.chemical_name} rate in ml per acre`}
                                    value={selected ? (rateOf(c.chemical_id) || '') : ''}
                                    placeholder={String(n(c.default_ml_per_acre))}
                                    disabled={!selected}
                                    onChange={(e) => setRate(
                                      c.chemical_id,
                                      Math.max(0, parseFloat(e.target.value) || 0),
                                    )}
                                    className={`input w-24 text-right ${
                                      offLabel ? 'border-amber-400 bg-amber-50' : ''
                                    } ${!selected ? 'opacity-50' : ''}`} />
                                  <span className="text-[10px] text-gray-400 w-10 leading-tight">ml / acre</span>
                                </div>
                              </div>

                              {selected && (offLabel || c.is_pumpable === false || densityUnconfirmed(c)) && (
                                <div className="px-3 pb-3 -mt-1 space-y-1.5">
                                  {offLabel && (
                                    <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 flex items-start gap-1.5">
                                      <AlertTriangle size={13} className="mt-0.5 flex-shrink-0" />
                                      <span>
                                        <strong>{rate} ml/acre is outside the label rate</strong> ({band}).
                                        {aboveMaximum(c, rate)
                                          ? 'Lower the dose to continue.'
                                          : 'A low dose may not work. Please confirm with your agronomist.'}
                                      </span>
                                    </p>
                                  )}
                                  {c.is_pumpable === false && (
                                    <p className="text-xs text-orange-700 bg-orange-50 border border-orange-200 rounded-lg px-2.5 py-1.5 flex items-start gap-1.5">
                                      <Hand size={13} className="mt-0.5 flex-shrink-0" />
                                      <span>
                                        This is a dry {c.formulation ?? 'powder'} formulation. The station's
                                        pumps cannot dose it undiluted, so an operator pre-mixes it by hand
                                        before the drone is filled.
                                      </span>
                                    </p>
                                  )}
                                  {densityUnconfirmed(c) && (
                                    <p className="text-[11px] text-gray-500 flex items-start gap-1.5">
                                      <Info size={12} className="mt-0.5 flex-shrink-0" />
                                      Density for this product is still a published estimate, so the
                                      station's weight check runs with a wider tolerance.
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Validation + summary */}
              {!loadingChems && !chemsError && chemicals.length > 0 && (
                <div className="mt-4">
                  {state.selections.length === 0 ? (
                    <p className="text-red-500 text-xs">Select at least one chemical to spray.</p>
                  ) : state.selections.some((s) => n(s.ml_per_acre) <= 0) ? (
                    <p className="text-red-500 text-xs">Every selected chemical needs a rate above 0 ml/acre.</p>
                  ) : (
                    <p className="text-brand-700 text-xs bg-brand-50 px-3 py-1.5 rounded-lg">
                      {state.selections.length} chemical{state.selections.length > 1 ? 's' : ''} ·
                      {' '}{totalMlPerAcre.toLocaleString('en-IN')} ml/acre of product for
                      {' '}{totalArea.toFixed(2)} acres
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* ── Live quote ── */}
            <QuotePanel
              quote={liveQuote}
              rawQuote={quote}
              loading={quoting}
              failed={quoteFailed}
              error={quoteErrObj}
              hasSelections={state.selections.some((s) => n(s.ml_per_acre) > 0)}
            />
          </div>
        )}

        {/* Step 2 — Time slot */}
        {step === 2 && (
          <div className="space-y-4">
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <h2 className="font-semibold text-gray-900">Select Date & Time Slot</h2>
                {state.slotResponse && (
                  <span className="text-xs text-gray-500 bg-gray-50 px-3 py-1 rounded-lg">
                    Est. duration: {state.slotResponse.t_req_breakdown.total_hours}
                  </span>
                )}
              </div>

              <div>
                <label className="block text-[10px] uppercase font-bold text-gray-400 tracking-wider mb-1">Preferred Date</label>
                <input
                  type="date"
                  value={state.date}
                  min={toISTDateInput()}
                  onChange={(e) => setState((s) => ({ ...s, date: e.target.value, selectedSlot: null }))}
                  className="input py-2 shadow-sm border-gray-200" />
              </div>
            </div>

            <div className="pt-2 border-t border-gray-100">
              <p className="text-sm font-medium text-gray-700 mb-3">
                Available Slots for {formatDateIST(state.date)}
              </p>
            </div>
            {loadingSlots ? (
              <div className="flex justify-center py-8"><Loader2 size={24} className="animate-spin text-brand-500" /></div>
            ) : coverageBlock?.reason === 'uncovered' ? (
              <div data-testid="slot-uncovered"
                className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50 flex items-start gap-2">
                <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="font-semibold text-amber-900">We're working on bringing service to your area</p>
                  <p className="text-amber-700 mt-1">{coverageBlock.message}</p>
                  {coverageBlock.nearest_station && coverageBlock.distance_m != null && (
                    <p className="text-amber-600 text-xs mt-2">
                      Nearest base station: {coverageBlock.nearest_station.station_serial_no} —{' '}
                      {(Number(coverageBlock.distance_m) / 1000).toFixed(1)} km away
                      {coverageBlock.km_outside != null ? `, about ${coverageBlock.km_outside} km outside its range` : ''}.
                    </p>
                  )}
                </div>
              </div>
            ) : coverageBlock?.reason === 'mixed_stations' ? (
              <div data-testid="slot-mixed-stations"
                className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50 flex items-start gap-2">
                <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="font-semibold text-amber-900">These fields need separate bookings</p>
                  <p className="text-amber-700 mt-1">{coverageBlock.message}</p>
                  {coverageBlock.groups?.map((g) => (
                    <p key={g.station_id} className="text-amber-600 text-xs mt-1.5">
                      {g.station_serial_no ?? `Station #${g.station_id}`}: {g.field_names.filter(Boolean).join(', ')}{' '}
                      ({g.total_acres} acres)
                    </p>
                  ))}
                  <button type="button" onClick={() => setStep(0)} className="btn-secondary text-xs mt-3 py-1">
                    Change selection
                  </button>
                </div>
              </div>
            ) : slotError ? (
              <div className="p-4 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700">
                {apiErrorMsg(slotError, (slotError as Error).message || 'Could not load slots for this date.')}
              </div>
            ) : !state.slotResponse || state.slotResponse.available_slots.length === 0 ? (
              <div className="text-center py-12 text-gray-400">No available slots for this date. Try another day.</div>
            ) : (
              <>
                <div className="grid sm:grid-cols-3 gap-3">
                  {state.slotResponse.available_slots.map((slot) => {
                    const active = state.selectedSlot === slot
                    // Simple heuristic: if job > 2h and slot is late, it likely spans multiple days
                    const isMultiDay = state.slotResponse!.t_req_breakdown.total_mins > 120

                    return (
                      <button key={slot}
                        type="button"
                        onClick={() => setState((s) => ({ ...s, selectedSlot: slot }))}
                        className={`p-3 rounded-xl border-2 text-left transition-colors ${
                          active ? 'border-brand-500 bg-brand-50' : 'border-gray-100 hover:border-brand-200'
                        }`}>
                        <div className="flex justify-between items-start">
                          <p className="font-semibold text-gray-900">{slot}</p>
                          {isMultiDay && <span className="text-[10px] bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded uppercase font-bold tracking-tight">Multi-day</span>}
                        </div>
                        <p className="text-xs text-gray-400 mt-0.5">
                          ~{state.slotResponse!.t_req_breakdown.total_hours}
                        </p>
                      </button>
                    )
                  })}
                </div>
                {state.slotResponse.t_req_breakdown && (
                  <div className="text-xs text-gray-500 bg-gray-50 rounded-xl p-3 space-y-1">
                    {[
                      ['Spray time', formatDuration(state.slotResponse.t_req_breakdown.spray_time_mins)],
                      ['Setup', formatDuration(state.slotResponse.t_req_breakdown.setup_time_mins)],
                      ['Refill time', formatDuration(state.slotResponse.t_req_breakdown.refill_time_mins)],
                      ['Refills required', `${state.slotResponse.t_req_breakdown.n_refills} times`],
                    ].map(([l, v]) => (
                      <div key={l} className="flex justify-between">
                        <span>{l}</span><span className="font-medium text-gray-700">{v}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Step 3 — Confirm & Pay */}
        {step === 3 && (
          <div className="space-y-5">
            <h2 className="font-semibold text-gray-900">Confirm Booking</h2>
            <div className="bg-gray-50 rounded-xl p-5 space-y-3 text-sm">
              {[
                ['Fields', verifiedFields
                  .filter((f: Field) => state.selectedFields.includes(f.field_id))
                  .map((f: Field) => f.field_name).join(', ')],
                ['Total Area', `${totalArea.toFixed(2)} acres`],
                ['Date', formatDateIST(state.date)],
                ['Time', state.selectedSlot ?? '—'],
                ['Est. Duration', state.slotResponse?.t_req_breakdown.total_hours ?? '—'],
                ['Per Acre Price', formatINR(liveQuote?.price_per_acre)],
              ].map(([label, value]) => (
                <div key={label} className="flex justify-between border-b border-gray-100 pb-2 last:border-0 last:pb-0">
                  <span className="text-gray-500">{label}</span>
                  <span className="font-medium text-gray-900 text-right max-w-xs">{value}</span>
                </div>
              ))}

              {/* Chemical plan */}
              <div className="pt-2 border-t border-gray-100">
                <p className="text-xs font-bold text-gray-400 uppercase tracking-widest mb-3">Chemical Plan</p>
                <div className="space-y-2">
                  {state.selections.length === 0 && (
                    <p className="text-xs text-gray-400">No chemicals selected.</p>
                  )}
                  {state.selections.map((sel, i) => {
                    const c = chemById.get(sel.chemical_id)
                    if (!c) return null
                    const rate = n(sel.ml_per_acre)
                    const line = liveQuote?.chemical_lines.find((l) => l.chemical_id === sel.chemical_id)
                    const totalMl = line ? n(line.total_ml) : rate * totalArea
                    const totalDisplay = formatLitres(totalMl, 'ml')

                    return (
                      <div key={sel.chemical_id}
                        className="flex justify-between items-start gap-3 bg-white p-2.5 rounded-lg border border-gray-100">
                        <div className="min-w-0">
                          <p className="text-gray-800 font-medium leading-tight">
                            {c.chemical_name}
                            {c.trade_name && <span className="text-gray-400 font-normal"> · {c.trade_name}</span>}
                          </p>
                          <p className="text-[10px] text-gray-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                            <span>{c.chemical_type}</span>
                            {i < LEGACY_CARTRIDGE_SLOTS && <span>· Cartridge {i + 1}</span>}
                            {c.is_pumpable === false && <span className="badge-orange">Hand pre-mix</span>}
                            {outsideLabelRate(c, rate) && <span className="badge-yellow">Off-label rate</span>}
                          </p>
                        </div>
                        <div className="text-right flex-shrink-0">
                          <p className="text-gray-900 font-bold">{totalDisplay}</p>
                          <p className="text-[10px] text-gray-400">{rate} ml/acre</p>
                          {line && <p className="text-[10px] text-gray-500">{inr(line.line_cost)}</p>}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              {/* Quote breakdown */}
              {liveQuote && (
                <div className="pt-3 border-t border-gray-100 space-y-1.5 text-xs">
                  <p className="text-xs font-bold text-gray-400 uppercase tracking-widest mb-2">Job Quote</p>
                  {minimumNote(liveQuote) && <p className="text-gray-500">{minimumNote(liveQuote)}</p>}
                  {[
                    ['Spray volume', `${n(liveQuote.spray_volume_litres).toFixed(1)} L`],
                    ['Tankfuls needed', `${liveQuote.tankfuls_needed} × ${n(liveQuote.tank_capacity_litres).toFixed(0)} L tank`],
                    ['Refill trips', String(liveQuote.refill_trips)],
                    ['Estimated flight time', formatDuration(liveQuote.estimated_minutes)],
                    ['Service cost', inr(liveQuote.service_cost)],
                    ['Chemicals', inr(liveQuote.chemical_cost)],
                    [`GST (${n(liveQuote.gst_percent).toFixed(0)}%)`, inr(liveQuote.gst_amount)],
                  ].map(([l, v]) => (
                    <div key={l} className="flex justify-between">
                      <span className="text-gray-500">{l}</span>
                      <span className="font-medium text-gray-700">{v}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="pt-4 mt-2 border-t-2 border-brand-100 flex justify-between items-center">
                <span className="font-bold text-gray-900 text-lg">Total Amount</span>
                <span className="font-black text-brand-600 text-2xl">{formatINR(liveQuote?.total_cost)}</span>
              </div>
              {oldTotal !== null && liveQuote && !quoting && (
                <p role="alert" className="text-sm text-amber-800 flex items-start gap-1.5">
                  <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
                  The price changed from {inr(oldTotal)} to {inr(liveQuote.total_cost)}. Nothing was charged.
                </p>
              )}
            </div>

            {handMixChems.length > 0 && (
              <div className="bg-orange-50 border border-orange-200 text-orange-800 text-sm px-4 py-3 rounded-lg flex items-start gap-2">
                <Hand size={15} className="mt-0.5 flex-shrink-0" />
                <span>
                  {handMixChems.map((c) => c.chemical_name).join(', ')}{' '}
                  {handMixChems.length > 1 ? 'are dry formulations' : 'is a dry formulation'} —
                  an operator pre-mixes {handMixChems.length > 1 ? 'them' : 'it'} by hand at the
                  station, so this job needs staff present at fill time.
                </span>
              </div>
            )}

            {offLabelChems.length > 0 && (
              <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm px-4 py-3 rounded-lg flex items-start gap-2">
                <AlertTriangle size={15} className="mt-0.5 flex-shrink-0" />
                <span>
                  {offLabelChems.length === 1 ? 'One chemical is' : `${offLabelChems.length} chemicals are`}{' '}
                  set outside the label rate ({offLabelChems.map((x) => x.chem.chemical_name).join(', ')}).
                  You can proceed, but the dose will be sprayed exactly as entered.
                </span>
              </div>
            )}

            <div className="bg-amber-50 text-amber-700 text-sm px-4 py-3 rounded-lg">
              You will be redirected to Razorpay to complete payment after clicking Pay Now.
            </div>

            <button
              type="button"
              onClick={() => createBooking.mutate()}
              disabled={createBooking.isPending || quoting || !liveQuote}
              className="btn-primary w-full py-3 text-base">
              {createBooking.isPending ? 'Creating booking…'
                : quoting ? 'Updating the price…'
                : !liveQuote ? 'Price not available'
                : oldTotal !== null ? `Accept and pay ${inr(liveQuote.total_cost)}` : 'Pay Now →'}
            </button>
          </div>
        )}

        {/* Navigation */}
        <div className="flex justify-between mt-8 pt-6 border-t border-gray-100">
          <button onClick={prev} disabled={step === 0} className="btn-secondary flex items-center gap-2">
            <ChevronLeft size={16} /> Back
          </button>
          {step < 3 && (
            <button onClick={next} disabled={!canNext()} className="btn-primary flex items-center gap-2">
              Next <ChevronRight size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** Why a small job costs more than acres x price, or null when it does not. */
function minimumNote(q: Quote): string | null {
  if (q.min_charge_applied) return `The minimum service charge of ${inr(q.min_charge)} applies to this job.`
  if (q.min_acres_applied) return `Jobs under ${n(q.min_billable_acres)} acre are charged as ${n(q.min_billable_acres)} acre.`
  return null
}

// ── Quote panel ───────────────────────────────────────────────────────────────

function QuotePanel({
  quote, rawQuote, loading, failed, error, hasSelections,
}: {
  quote: Quote | null
  rawQuote: Quote | undefined
  loading: boolean
  failed: boolean
  error: unknown
  hasSelections: boolean
}) {
  if (!hasSelections) {
    return (
      <div className="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3 text-xs text-gray-500 flex items-center gap-2">
        <Info size={14} /> Pick a chemical to see the volume, refills and price for this job.
      </div>
    )
  }

  if (failed) {
    return (
      <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-sm text-rose-700">
        <p className="font-medium flex items-center gap-2">
          <AlertTriangle size={14} /> Could not price this job
        </p>
        <p className="text-xs mt-1 text-rose-600">{supabaseErrorMsg(error, 'Please try again in a moment.')}</p>
      </div>
    )
  }

  if (rawQuote?.error) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-800 flex items-start gap-2">
        <AlertTriangle size={14} className="mt-0.5" /> <span>{rawQuote.error}</span>
      </div>
    )
  }

  if (!quote) {
    return (
      <div className="bg-gray-50 border border-gray-100 rounded-xl px-4 py-6 flex justify-center">
        <Loader2 size={20} className="animate-spin text-brand-500" />
      </div>
    )
  }

  const tiles: Array<[string, string, string?]> = [
    ['Area', `${n(quote.total_acres).toFixed(2)} ac`],
    ['Spray volume', `${n(quote.spray_volume_litres).toFixed(1)} L`, 'water + chemical'],
    ['Tankfuls', String(quote.tankfuls_needed), `${n(quote.tank_capacity_litres).toFixed(0)} L tank`],
    ['Refill trips', String(quote.refill_trips)],
    ['Est. time', formatDuration(quote.estimated_minutes)],
  ]

  return (
    <div className="border border-gray-200 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2.5 bg-gray-50 border-b border-gray-100">
        <p className="text-[10px] font-bold text-gray-500 uppercase tracking-widest flex items-center gap-1.5">
          <Droplets size={12} /> Job Quote
        </p>
        {loading && <Loader2 size={13} className="animate-spin text-gray-400" />}
      </div>

      <div className="p-4 space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          {tiles.map(([label, value, sub]) => (
            <div key={label} className="bg-gray-50 rounded-lg px-3 py-2 border border-gray-100">
              <p className="text-[10px] text-gray-400 uppercase tracking-wide leading-tight">{label}</p>
              <p className="text-sm font-bold text-gray-800 tabular-nums leading-tight mt-0.5">{value}</p>
              {sub && <p className="text-[10px] text-gray-400 leading-tight mt-0.5">{sub}</p>}
            </div>
          ))}
        </div>

        {quote.refill_trips > 0 && (
          <div className="bg-sky-50 border border-sky-200 rounded-lg px-3 py-2.5 text-xs text-sky-800 flex items-start gap-2">
            <RotateCw size={13} className="mt-0.5 flex-shrink-0" />
            <span>
              The drone's tank holds {n(quote.tank_capacity_litres).toFixed(0)} L and this job needs{' '}
              {n(quote.spray_volume_litres).toFixed(1)} L, so it will fly back to the base station{' '}
              <strong>{quote.refill_trips} time{quote.refill_trips > 1 ? 's' : ''}</strong> to refill
              and then carry on spraying from exactly the point where it stopped. Nothing gets
              sprayed twice and nothing is missed.
            </span>
          </div>
        )}

        {quote.chemical_lines.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Chemicals</p>
            {quote.chemical_lines.map((l) => (
              <div key={l.chemical_id} className="flex items-center justify-between text-xs gap-3">
                <span className="text-gray-600 min-w-0 truncate">
                  {l.chemical_name}
                  {!l.within_label_rate && <span className="badge-yellow ml-1.5">Off-label</span>}
                  {l.is_pumpable === false && <span className="badge-orange ml-1.5">Hand pre-mix</span>}
                </span>
                <span className="text-gray-500 flex-shrink-0 tabular-nums">
                  {n(l.total_litres).toFixed(2)} L · <span className="font-medium text-gray-700">{inr(l.line_cost)}</span>
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="space-y-1 text-xs pt-1 border-t border-gray-100">
          {minimumNote(quote) && <p className="pt-1 text-gray-500">{minimumNote(quote)}</p>}
          {[
            ['Service', inr(quote.service_cost)],
            ['Chemicals', inr(quote.chemical_cost)],
            [`GST (${n(quote.gst_percent).toFixed(0)}%)`, inr(quote.gst_amount)],
          ].map(([l, v]) => (
            <div key={l} className="flex justify-between pt-1">
              <span className="text-gray-500">{l}</span>
              <span className="font-medium text-gray-700">{v}</span>
            </div>
          ))}
          <div className="flex justify-between pt-2 mt-1 border-t border-gray-100">
            <span className="font-bold text-gray-900 flex items-center gap-1.5">
              <Clock size={13} className="text-gray-400" /> Quoted total
            </span>
            <span className="font-black text-brand-600 text-lg">{inr(quote.total_cost)}</span>
          </div>
        </div>
      </div>
    </div>
  )
}
