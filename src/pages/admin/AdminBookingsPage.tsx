import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { adminApi, readBookingNotes } from '@/api/admin'
import { PauseCircle, XCircle, PlayCircle, X, CalendarDays, Filter, Calendar, ExternalLink, ChevronRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import toast from 'react-hot-toast'
import { apiErrorMsg } from '@/api/client'
import { EmptyState, ErrorState, Table, TableSkeleton } from '@/components/ui'
import { formatAcres, formatDateIST, formatDateTimeIST, formatINR, formatTimeRangeIST } from '@/utils/format'

interface Booking {
  booking_id: number
  service_status: string
  scheduled_start: string
  scheduled_end: string
  total_cost: number
  notes: string | null
  created_at: string
  farmers: { full_name: string; mobile_number: string } | null
  drones: { drone_serial_no: string } | null
  base_stations: { station_id: number; station_serial_no: string } | null
  booking_fields: Array<{
    spray_order: number
    crop_variety?: string | null
    planting_date?: string | null
    fields: { field_id: number; field_name: string; area_acres: number }
  }>
  job_configurations?: any[]
}

const STATUS_COLORS: Record<string, string> = {
  Pending:     'badge-yellow',
  Confirmed:   'badge-blue',
  In_Progress: 'badge-green',
  On_Hold:     'badge-orange',
  Completed:   'badge-green',
  Cancelled:   'badge-red',
}

const ALL_STATUSES = ['Pending', 'Confirmed', 'In_Progress', 'On_Hold', 'Completed', 'Cancelled']

function StatusBadge({ status }: { status: string }) {
  return <span className={STATUS_COLORS[status] ?? 'badge-yellow'}>{status.replace('_', ' ')}</span>
}

function ActionModal({
  title, label, onConfirm, onClose, withReason,
}: {
  title: string; label: string; onConfirm: (reason: string) => void
  onClose: () => void; withReason?: boolean
}) {
  const [reason, setReason] = useState('')
  return (
    <div className="fixed inset-0 bg-black/50 z-[70] flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
        <div className="flex justify-between items-center">
          <h2 className="font-bold text-gray-900">{title}</h2>
          <button onClick={onClose} aria-label="Close"><X size={18} className="text-gray-400 hover:text-gray-600" /></button>
        </div>
        {withReason && (
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Reason (optional)</label>
            <textarea
              className="input w-full h-24 resize-none text-sm"
              placeholder="Enter reason for farmer notification…"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        )}
        <div className="flex gap-3 justify-end">
          <button onClick={onClose} className="btn-secondary text-sm">Cancel</button>
          <button onClick={() => onConfirm(reason)} className="btn-primary text-sm">{label}</button>
        </div>
      </div>
    </div>
  )
}

function BookingDetailsDrawer({ booking, onClose }: { booking: Booking; onClose: () => void }) {
  const bf = booking.booking_fields || []
  const config = booking.job_configurations?.[0]
  const { receipt, reason } = readBookingNotes(booking.notes)

  return (
    <div className="fixed inset-y-0 right-0 w-full max-w-md bg-white shadow-2xl z-[60] flex flex-col animate-in slide-in-from-right duration-300">
      <div className="p-4 border-b flex justify-between items-center bg-gray-50">
        <div>
          <h2 className="text-lg font-bold text-gray-900">Booking Details</h2>
          <p className="text-xs text-gray-500 font-mono">ID: #{booking.booking_id}</p>
        </div>
        <button onClick={onClose} aria-label="Close" className="p-2 hover:bg-gray-200 rounded-full transition-colors">
          <X size={20} className="text-gray-500" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-6 space-y-8">
        {/* Status & Timing */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <StatusBadge status={booking.service_status} />
            <p className="text-xs text-gray-400">Created: {formatDateTimeIST(booking.created_at)}</p>
          </div>

          <div className="bg-brand-50 rounded-xl p-4 border border-brand-100">
            <p className="text-[10px] uppercase tracking-wider font-bold text-brand-600 mb-2">Schedule</p>
            <div className="flex items-center gap-2 text-sm font-medium text-gray-900">
              <Calendar size={14} className="text-brand-500 flex-shrink-0" />
              <span>{formatTimeRangeIST(booking.scheduled_start, booking.scheduled_end)}</span>
            </div>
            {reason && <p className="text-sm text-gray-600 mt-2">Note: {reason}</p>}
          </div>
        </section>

        {/* Farmer & Station */}
        <section className="grid grid-cols-2 gap-4">
          <div className="card bg-gray-50 border-0 p-4">
            <p className="text-[10px] uppercase tracking-wider font-bold text-gray-400 mb-2">Farmer</p>
            <p className="font-semibold text-gray-900">{booking.farmers?.full_name ?? '—'}</p>
            <p className="text-xs text-gray-500">{booking.farmers?.mobile_number ?? '—'}</p>
          </div>
          <div className="card bg-gray-50 border-0 p-4 relative group">
            <p className="text-[10px] uppercase tracking-wider font-bold text-gray-400 mb-2">Base Station</p>
            <p className="font-semibold text-gray-900">{booking.base_stations?.station_serial_no ?? '—'}</p>
            {booking.base_stations?.station_id && (
              <Link 
                to="/admin/stations"
                className="absolute top-4 right-4 text-brand-500 opacity-0 group-hover:opacity-100 transition-opacity"
                onClick={(e) => e.stopPropagation()}
              >
                <ExternalLink size={14} />
              </Link>
            )}
          </div>
        </section>

        {/* Fields */}
        <section>
          <div className="flex justify-between items-end mb-3">
            <h3 className="text-sm font-bold text-gray-900">Fields</h3>
            <span className="text-xs text-brand-600 font-medium">{bf.length} Total</span>
          </div>
          <div className="space-y-2">
            {bf.map((f: any, i: number) => (
              <div key={i} className="flex justify-between items-center p-3 border rounded-lg hover:border-brand-200 transition-colors">
                <div className="flex items-center gap-3">
                  <span className="w-5 h-5 rounded bg-brand-50 text-brand-600 flex items-center justify-center text-[10px] font-bold">
                    {f.spray_order}
                  </span>
                  <div>
                    <p className="text-sm font-medium text-gray-700">{f.fields?.field_name}</p>
                    {(f.crop_variety || f.planting_date) && (
                      <p className="text-xs text-gray-500">
                        {f.crop_variety ?? '—'}{f.planting_date && <> · planted {formatDateIST(f.planting_date)}</>}
                      </p>
                    )}
                  </div>
                </div>
                <p className="text-sm text-gray-500">{formatAcres(f.fields?.area_acres)}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Cartridges */}
        {config && (
          <section>
            <h3 className="text-sm font-bold text-gray-900 mb-3">Cartridge Configurations</h3>
            <div className="grid grid-cols-1 gap-2">
              {[1,2,3,4,5].map(n => {
                const val = (config as any)[`cartridge_${n}_ml_per_acre`]
                if (!val) return null
                return (
                  <div key={n} className="flex justify-between text-sm py-2 border-b border-gray-50">
                    <span className="text-gray-500">Cartridge {n}</span>
                    <span className="font-medium">{val} ml/acre</span>
                  </div>
                )
              }).filter(Boolean)}
            </div>
          </section>
        )}

        {/* Payment */}
        <section className="bg-blue-50/50 rounded-xl p-4 border border-blue-100">
          <h3 className="text-sm font-bold text-blue-900 mb-3">Payment & Transaction</h3>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-blue-600/70 text-xs">Total Amount</span>
              <span className="font-bold text-blue-900">{formatINR(booking.total_cost)}</span>
            </div>
            {receipt && (
              <div className="flex justify-between">
                <span className="text-blue-600/70 text-xs">Razorpay Order</span>
                <span className="font-mono text-[10px] text-blue-800">{receipt.razorpay_order_id}</span>
              </div>
            )}
            <div className="flex justify-between items-center pt-2 border-t border-blue-100/50">
               <span className="text-blue-600/70 text-xs">Payment Method</span>
               <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">Digital</span>
            </div>
          </div>
        </section>
      </div>

      <div className="p-6 border-t bg-gray-50">
         <div className="flex gap-3">
            {booking.base_stations?.station_id && (
              <Link 
                to="/admin/stations"
                className="flex-1 btn-primary text-xs py-3 flex items-center justify-center gap-2"
              >
                Go to Station <ChevronRight size={14} />
              </Link>
            )}
         </div>
      </div>
    </div>
  )
}

export default function AdminBookingsPage() {
  const qc = useQueryClient()
  const [statusFilter, setStatusFilter] = useState('')
  const [fromDate, setFromDate]   = useState('')
  const [toDate, setToDate]       = useState('')
  const [modal, setModal] = useState<{ type: 'cancel' | 'hold'; booking: Booking } | null>(null)
  const [selectedBooking, setSelectedBooking] = useState<Booking | null>(null)

  const { data: bookings, isLoading, error, refetch } = useQuery<Booking[]>({
    queryKey: ['admin-bookings', statusFilter, fromDate, toDate],
    queryFn: () => adminApi.listBookings({
      ...(statusFilter && { service_status: statusFilter }),
      ...(fromDate && { from_date: fromDate }),
      ...(toDate   && { to_date: toDate }),
    }) as Promise<Booking[]>,
  })

  const invalidate = () => qc.invalidateQueries({ queryKey: ['admin-bookings'] })

  const cancel = useMutation({
    mutationFn: ({ booking, reason }: { booking: Booking; reason: string }) =>
      adminApi.cancelBooking(booking, reason),
    onSuccess: () => { invalidate(); setModal(null); toast.success('Booking cancelled') },
    onError: (e: unknown) => toast.error(apiErrorMsg(e, 'Cancel failed')),
  })

  const hold = useMutation({
    mutationFn: ({ booking, reason }: { booking: Booking; reason: string }) =>
      adminApi.holdBooking(booking, reason),
    onSuccess: () => { invalidate(); setModal(null); toast.success('Booking placed On Hold') },
    onError: (e: unknown) => toast.error(apiErrorMsg(e, 'Hold failed')),
  })

  const release = useMutation({
    mutationFn: (id: number) => adminApi.releaseBooking(id),
    onSuccess: () => { invalidate(); toast.success('Booking released') },
    onError: (e: unknown) => toast.error(apiErrorMsg(e, 'Release failed')),
  })

  const filtered = !!(statusFilter || fromDate || toDate)
  const clearFilters = () => { setStatusFilter(''); setFromDate(''); setToDate('') }

  const actions = (b: Booking) => !['Completed', 'Cancelled'].includes(b.service_status) && (
    <div className="flex gap-1.5 items-center" onClick={(e) => e.stopPropagation()}>
      {b.service_status === 'On_Hold' ? (
        <button
          onClick={() => release.mutate(b.booking_id)}
          disabled={release.isPending}
          className="flex items-center gap-1 min-h-[36px] text-xs font-medium px-3 rounded-lg bg-green-50 text-green-700 hover:bg-green-100"
        >
          <PlayCircle size={14} /> Release
        </button>
      ) : (
        <button
          onClick={() => setModal({ type: 'hold', booking: b })}
          className="flex items-center gap-1 min-h-[36px] text-xs font-medium px-3 rounded-lg bg-yellow-50 text-yellow-700 hover:bg-yellow-100"
        >
          <PauseCircle size={14} /> Hold
        </button>
      )}
      <button
        onClick={() => setModal({ type: 'cancel', booking: b })}
        className="flex items-center gap-1 min-h-[36px] text-xs font-medium px-3 rounded-lg bg-red-50 text-red-600 hover:bg-red-100"
      >
        <XCircle size={14} /> Cancel
      </button>
    </div>
  )

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Bookings</h1>
          <p className="text-sm text-gray-500">View, hold, or cancel farmer bookings.</p>
        </div>
        {bookings && <span className="text-sm text-gray-500">{bookings.length} bookings</span>}
      </div>

      {/* Filters */}
      <div className="card flex flex-wrap gap-3 items-end">
        <Filter size={15} className="text-gray-400 self-center" />
        <div>
          <label className="block text-xs text-gray-500 mb-1">Status</label>
          <select
            className="input text-sm py-1.5"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="">All statuses</option>
            {ALL_STATUSES.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">From date</label>
          <input type="date" className="input text-sm py-1.5" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">To date</label>
          <input type="date" className="input text-sm py-1.5" value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </div>
        {filtered && (
          <button
            onClick={clearFilters}
            className="text-xs text-gray-500 hover:text-red-500 self-end pb-1.5"
          >
            Clear filters
          </button>
        )}
      </div>

      {isLoading ? <TableSkeleton cols={6} /> : !bookings ? (
        <ErrorState title="We could not load the bookings" error={error} onRetry={() => refetch()} />
      ) : bookings.length === 0 ? (
        <EmptyState icon={CalendarDays}
          title={filtered ? 'No bookings match these filters' : 'No bookings yet'}
          description={filtered ? undefined : 'Bookings appear here as soon as a farmer pays for one.'}
          action={filtered && <button onClick={clearFilters} className="btn-secondary">Clear filters</button>} />
      ) : (
        <>
          <Table.CardList items={bookings} getKey={(b) => b.booking_id} render={(b) => (
            <>
              <button className="w-full text-left space-y-1.5" onClick={() => setSelectedBooking(b)}>
                <span className="flex items-start justify-between gap-3">
                  <span className="font-medium text-gray-900">#{b.booking_id} · {b.farmers?.full_name ?? '—'}</span>
                  <StatusBadge status={b.service_status} />
                </span>
                <span className="block text-xs text-gray-600">
                  {formatTimeRangeIST(b.scheduled_start, b.scheduled_end)}
                </span>
                <span className="flex items-center justify-between text-xs text-gray-600">
                  <span>{b.base_stations?.station_serial_no ?? '—'} · {b.booking_fields.length} field{b.booking_fields.length !== 1 && 's'}</span>
                  <span className="text-sm font-medium text-gray-900">{formatINR(b.total_cost)}</span>
                </span>
              </button>
              {actions(b)}
            </>
          )} />

          <Table className="hidden sm:block">
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell sticky>Booking</Table.HeaderCell>
                  <Table.HeaderCell>Station</Table.HeaderCell>
                  <Table.HeaderCell>Scheduled</Table.HeaderCell>
                  <Table.HeaderCell>Fields</Table.HeaderCell>
                  <Table.HeaderCell>Cost</Table.HeaderCell>
                  <Table.HeaderCell>Status</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {bookings.map((b) => (
                  <Table.Row key={b.booking_id} className="cursor-pointer" onClick={() => setSelectedBooking(b)}>
                    <Table.Cell sticky>
                      <button className="text-left">
                        <span className="block font-medium">#{b.booking_id} · {b.farmers?.full_name ?? '—'}</span>
                        <span className="block text-xs text-gray-500">{b.farmers?.mobile_number}</span>
                      </button>
                    </Table.Cell>
                    <Table.Cell>{b.base_stations?.station_serial_no ?? '—'}</Table.Cell>
                    <Table.Cell className="min-w-[180px]">{formatTimeRangeIST(b.scheduled_start, b.scheduled_end)}</Table.Cell>
                    <Table.Cell>{b.booking_fields.length}</Table.Cell>
                    <Table.Cell className="font-medium whitespace-nowrap">{formatINR(b.total_cost)}</Table.Cell>
                    <Table.Cell>
                      <StatusBadge status={b.service_status} />
                      <p className="text-xs text-gray-500 truncate max-w-[160px] mt-1">
                        {readBookingNotes(b.notes).reason}
                      </p>
                    </Table.Cell>
                    <Table.Cell>{actions(b)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Table>
        </>
      )}

      {modal?.type === 'cancel' && (
        <ActionModal
          title={`Cancel Booking #${modal.booking.booking_id}`}
          label="Yes, Cancel"
          withReason
          onClose={() => setModal(null)}
          onConfirm={(reason) => cancel.mutate({ booking: modal.booking, reason })}
        />
      )}
      {modal?.type === 'hold' && (
        <ActionModal
          title={`Place Booking #${modal.booking.booking_id} On Hold`}
          label="Place On Hold"
          withReason
          onClose={() => setModal(null)}
          onConfirm={(reason) => hold.mutate({ booking: modal.booking, reason })}
        />
      )}

      {selectedBooking && (
        <>
          <div 
            className="fixed inset-0 bg-black/20 z-[55] backdrop-blur-[1px]" 
            onClick={() => setSelectedBooking(null)} 
          />
          <BookingDetailsDrawer 
            booking={selectedBooking} 
            onClose={() => setSelectedBooking(null)} 
          />
        </>
      )}
    </div>
  )
}
