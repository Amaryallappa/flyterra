import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { bookingsApi, BookingDetail } from '@/api/bookings'
import { formatAcres, formatDateIST, formatDuration, formatINR, formatLitres, formatTimeIST, formatTimeRangeIST } from '@/utils/format'
import { CardListSkeleton, EmptyState, ErrorState } from '@/components/ui'
import { ArrowLeft, Calendar, ClipboardList } from 'lucide-react'


function statusBadge(status: string) {
  const map: Record<string, string> = {
    Pending: 'badge-yellow', Confirmed: 'badge-blue', In_Progress: 'badge-green',
    Completed: 'badge-green', Cancelled: 'badge-gray',
  }
  return <span className={`${map[status] ?? 'badge-gray'} text-sm`}>{status.replace('_', ' ')}</span>
}

export default function BookingDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const bookingId = Number(id)
  const validId = Number.isInteger(bookingId) && bookingId > 0

  const { data: booking, isLoading, error, refetch } = useQuery<BookingDetail>({
    queryKey: ['booking', bookingId],
    queryFn: () => bookingsApi.get(bookingId),
    enabled: validId,
  })

  if (isLoading) return <CardListSkeleton />

  if (!booking) return (
    <div className="card">
      {error
        ? <ErrorState title="We could not load this booking" error={error} onRetry={() => refetch()} />
        : <EmptyState title="Booking not found" description="It may have been removed, or the link is wrong." />}
    </div>
  )

  const isLive = booking.service_status === 'In_Progress'
  const totalAcres = booking.total_acres

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center gap-3">
        <button onClick={() => navigate(-1)} aria-label="Back" className="text-gray-400 hover:text-gray-600">
          <ArrowLeft size={20} />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold text-gray-900">Booking #{booking.booking_id}</h1>
            {statusBadge(booking.service_status)}
          </div>
          <div className="flex items-center gap-1.5 text-xs text-gray-700">
            <Calendar size={13} className="text-gray-400" />
            <span>{formatTimeRangeIST(booking.scheduled_start, booking.scheduled_end)}</span>
          </div>
        </div>
      </div>


      <div className="space-y-6">
          <div className="card">
            <h2 className="font-semibold text-gray-900 mb-4">Booking Details</h2>
            <div className="space-y-3 text-sm">
              {[
                ['Fields', booking.fields.map((f: { field_name: string }) => f.field_name).join(', ')],
                ...booking.fields
                  .filter((f: { crop_variety?: string | null; planting_date?: string | null }) => f.crop_variety || f.planting_date)
                  .map((f: { field_name: string; crop_variety?: string | null; planting_date?: string | null }) => [
                    `Crop · ${f.field_name}`,
                    `${f.crop_variety ?? '—'}${f.planting_date ? `, planted ${formatDateIST(f.planting_date)}` : ''}`,
                  ]),
                ['Total Area', formatAcres(totalAcres)],
                ['Date', formatDateIST(booking.scheduled_start)],
                ['Time', `${formatTimeIST(booking.scheduled_start, { suffix: false })} – ${formatTimeIST(booking.scheduled_end)}`],
                ...(booking.price_breakdown ? [
                  ['Service', formatINR(booking.price_breakdown.service_cost)],
                  ['Chemicals', formatINR(booking.price_breakdown.chemical_cost)],
                  [`GST (${booking.price_breakdown.gst_percent}%)`, formatINR(booking.price_breakdown.gst_amount)],
                ] : []),
                ['Amount Paid', formatINR(booking.total_cost)],
              ].map(([label, value]) => (
                <div key={label} className="flex justify-between border-b border-gray-50 pb-2 last:border-0 last:pb-0">
                  <span className="text-gray-500">{label}</span>
                  <span className="font-medium text-gray-900 text-right max-w-xs">{value}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Cartridge Usage */}
          {booking.cartridges && booking.cartridges.length > 0 && (
            <div className="card">
              <h2 className="font-semibold text-gray-900 mb-4 text-sm">Cartridge Usage</h2>
              <div className="grid gap-2">
                {booking.cartridges.map((c: { label: string; ml_per_acre: number; total_ml: number }) => (
                  <div key={c.label} className="bg-gray-50 rounded-lg p-3 flex justify-between items-center text-sm">
                    <div>
                      <p className="font-medium text-gray-700">{c.label}</p>
                      <p className="text-[10px] text-gray-400">{c.ml_per_acre} ml/acre</p>
                    </div>
                    <p className="font-bold text-gray-900">
                      {formatLitres(c.total_ml, 'ml')}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Time breakdown */}
          <div className="card">
            <h2 className="font-semibold text-gray-900 mb-3 text-sm">Time Breakdown</h2>
            <div className="space-y-2 text-xs text-gray-500">
              {[
                ['Spray time', formatDuration(booking.t_req_breakdown.spray_time_mins)],
                ['Setup', formatDuration(booking.t_req_breakdown.setup_time_mins)],
                ['Refills', `${booking.t_req_breakdown.n_refills} cycles`],
                ['Est. Total', booking.t_req_breakdown.total_hours],
              ].map(([l, v]) => (
                <div key={l} className="flex justify-between">
                  <span>{l}</span>
                  <span className="font-medium text-gray-700">{v}</span>
                </div>
              ))}
            </div>
          </div>

          {!isLive && booking.service_status === 'Confirmed' && (
            <div className="bg-blue-50 text-blue-700 text-sm rounded-xl p-4">
              <p className="font-medium">Booking Confirmed</p>
              <p className="text-blue-600 mt-1">The drone will start at your scheduled time. Stay tuned for live updates.</p>
            </div>
          )}

          {booking.service_status === 'Completed' && (
            <div className="bg-green-50 text-green-700 text-sm rounded-xl p-4">
              <p className="font-medium flex items-center gap-1.5"><ClipboardList size={14} /> Spray Complete!</p>
              <p className="text-green-600 mt-1">Your field has been fully sprayed.</p>
            </div>
          )}
      </div>
    </div>
  )
}
