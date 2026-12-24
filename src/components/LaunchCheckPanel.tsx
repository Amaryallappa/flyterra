/**
 * Shows every problem that stops a booking from launching, and the fixes an
 * operator or admin can make right here: change a chemical to one loaded at
 * the base station, give the booking a new time, put it on hold, or cancel it.
 *
 * The server (booking_launch_check) decides; the Launch button stays locked
 * while it reports any problem, and operations-launch refuses too.
 */
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { AlertTriangle, CalendarClock, FlaskConical, Loader2, PauseCircle, XCircle } from 'lucide-react'
import { operatorApi, type LaunchCheck, type LaunchFix, type LaunchProblem } from '@/api/operator'
import { apiErrorMsg } from '@/api/client'
import { formatINR } from '@/utils/format'

function istInputValue(iso: string | null | undefined): string {
  const d = iso ? new Date(iso) : new Date(Date.now() + 60 * 60 * 1000)
  const ist = new Date(d.getTime() + 330 * 60 * 1000)
  return ist.toISOString().slice(0, 16)
}

export default function LaunchCheckPanel({ bookingId, check, scheduledStart, onChanged }: {
  bookingId: number
  check: LaunchCheck
  scheduledStart: string
  onChanged: () => void
}) {
  const qc = useQueryClient()
  const [open, setOpen] = useState<LaunchFix | null>(null)
  const [swapFrom, setSwapFrom] = useState<number | null>(null)
  const [swapTo, setSwapTo] = useState<number | ''>('')
  const [dose, setDose] = useState('')
  const [when, setWhen] = useState(istInputValue(scheduledStart))
  const [reason, setReason] = useState('')

  const done = (msg: string) => {
    toast.success(msg)
    setOpen(null)
    qc.invalidateQueries({ queryKey: ['launch-check', bookingId] })
    onChanged()
  }

  const swap = useMutation({
    mutationFn: () => operatorApi.swapChemical(bookingId, swapFrom!, Number(swapTo), dose ? Number(dose) : undefined),
    onSuccess: (r: { from: string; to: string; difference: number }) => {
      const diff = Number(r.difference ?? 0)
      done(`${r.from} changed to ${r.to}.` + (diff ? ` Price difference: ${formatINR(diff)} (amount paid is not changed).` : ''))
    },
    onError: (e) => toast.error(apiErrorMsg(e, 'Could not change the chemical')),
  })
  const move = useMutation({
    mutationFn: () => operatorApi.reschedule(bookingId, `${when}:00+05:30`),
    onSuccess: () => done('New time saved.'),
    onError: (e) => toast.error(apiErrorMsg(e, 'Could not change the time')),
  })
  const hold = useMutation({
    mutationFn: () => operatorApi.holdBooking(bookingId, reason),
    onSuccess: () => done('Booking put on hold.'),
    onError: (e) => toast.error(apiErrorMsg(e, 'Could not put the booking on hold')),
  })
  const cancel = useMutation({
    mutationFn: () => operatorApi.abortBooking(bookingId),
    onSuccess: () => done('Booking cancelled.'),
    onError: (e) => toast.error(apiErrorMsg(e, 'Could not cancel the booking')),
  })

  const bookedIds = new Set(check.booked.map((b) => b.chemical_id))
  const choices = check.loaded.filter((c) => !bookedIds.has(c.chemical_id))
  const picked = choices.find((c) => c.chemical_id === Number(swapTo))
  const busy = swap.isPending || move.isPending || hold.isPending || cancel.isPending

  const fixes = new Set<LaunchFix>(check.problems.flatMap((p) => p.fixes))

  const startSwap = (p: LaunchProblem) => {
    setOpen('change_chemical')
    setSwapFrom(p.chemical_id ?? null)
    setSwapTo('')
    setDose('')
  }

  const btn = 'inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border'

  return (
    <div className="mt-3 rounded-xl border border-red-200 bg-red-50 p-3 text-sm" data-testid="launch-problems">
      <p className="flex items-center gap-1.5 font-semibold text-red-700">
        <AlertTriangle size={14} /> Cannot launch yet. Fix these first:
      </p>
      <ul className="mt-2 space-y-1.5">
        {check.problems.map((p, i) => (
          <li key={i} className="flex flex-wrap items-center gap-2 text-red-700">
            <span>• {p.message}</span>
            {p.fixes.includes('change_chemical') && p.chemical_id != null && (
              <button className={`${btn} bg-white border-red-200 text-red-700 hover:bg-red-100`}
                      onClick={() => startSwap(p)} disabled={busy}>
                <FlaskConical size={12} /> Change chemical
              </button>
            )}
          </li>
        ))}
      </ul>
      {check.staff_note && <p className="mt-2 text-xs text-gray-600">Hold reason: {check.staff_note}</p>}

      <div className="mt-3 flex flex-wrap gap-2">
        {fixes.has('reschedule') && (
          <button className={`${btn} bg-white border-gray-200 text-gray-700 hover:bg-gray-50`}
                  onClick={() => setOpen(open === 'reschedule' ? null : 'reschedule')} disabled={busy}>
            <CalendarClock size={12} /> New time
          </button>
        )}
        {fixes.has('hold') && check.status !== 'On_Hold' && (
          <button className={`${btn} bg-white border-yellow-300 text-yellow-700 hover:bg-yellow-50`}
                  onClick={() => setOpen(open === 'hold' ? null : 'hold')} disabled={busy}>
            <PauseCircle size={12} /> Hold
          </button>
        )}
        {fixes.has('cancel') && (
          <button className={`${btn} bg-white border-red-200 text-red-700 hover:bg-red-100`}
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Cancel booking #${bookingId}? The farmer's refund is not made automatically.`)) cancel.mutate()
                  }}>
            <XCircle size={12} /> Cancel booking
          </button>
        )}
      </div>

      {open === 'change_chemical' && (
        <div className="mt-3 rounded-lg bg-white border border-gray-200 p-3 space-y-2">
          <p className="text-xs text-gray-500">
            Replace <b>{check.booked.find((b) => b.chemical_id === swapFrom)?.chemical_name}</b> with a chemical
            loaded at this base station ({check.total_acres.toFixed(2)} acres):
          </p>
          {choices.length === 0 ? (
            <p className="text-xs text-red-600">No other chemical is loaded at this base station. Load one first, or hold the booking.</p>
          ) : (
            <>
              <select className="input text-sm" value={swapTo}
                      onChange={(e) => {
                        const id = e.target.value ? Number(e.target.value) : ''
                        setSwapTo(id)
                        const c = check.loaded.find((x) => x.chemical_id === id)
                        setDose(c?.default_ml_per_acre != null ? String(c.default_ml_per_acre) : '')
                      }}>
                <option value="">Choose a loaded chemical</option>
                {choices.map((c) => (
                  <option key={c.chemical_id} value={c.chemical_id}>
                    {c.chemical_name} — {(c.volume_ml / 1000).toFixed(1)} L in tank
                  </option>
                ))}
              </select>
              {picked && (
                <label className="block text-xs text-gray-600">
                  Dose (ml per acre)
                  {picked.min_ml_per_acre != null && picked.max_ml_per_acre != null &&
                    ` — label range ${picked.min_ml_per_acre}–${picked.max_ml_per_acre}`}
                  <input className="input text-sm mt-1" type="number" min={0} value={dose}
                         onChange={(e) => setDose(e.target.value)} />
                </label>
              )}
              <button className="btn-primary text-sm" disabled={!swapTo || busy} onClick={() => swap.mutate()}>
                {swap.isPending ? <Loader2 size={13} className="animate-spin" /> : 'Save chemical'}
              </button>
            </>
          )}
        </div>
      )}

      {open === 'reschedule' && (
        <div className="mt-3 rounded-lg bg-white border border-gray-200 p-3 space-y-2">
          <label className="block text-xs text-gray-600">
            New start time (IST)
            <input className="input text-sm mt-1" type="datetime-local" value={when}
                   onChange={(e) => setWhen(e.target.value)} />
          </label>
          <button className="btn-primary text-sm" disabled={!when || busy} onClick={() => move.mutate()}>
            {move.isPending ? <Loader2 size={13} className="animate-spin" /> : 'Save new time'}
          </button>
        </div>
      )}

      {open === 'hold' && (
        <div className="mt-3 rounded-lg bg-white border border-gray-200 p-3 space-y-2">
          <label className="block text-xs text-gray-600">
            Reason (shown on this page)
            <input className="input text-sm mt-1" value={reason} maxLength={200}
                   placeholder="e.g. waiting for chemical refill" onChange={(e) => setReason(e.target.value)} />
          </label>
          <button className="btn-primary text-sm" disabled={busy} onClick={() => hold.mutate()}>
            {hold.isPending ? <Loader2 size={13} className="animate-spin" /> : 'Put on hold'}
          </button>
        </div>
      )}
    </div>
  )
}
