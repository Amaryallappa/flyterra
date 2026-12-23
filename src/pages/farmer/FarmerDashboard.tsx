import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { fieldsApi, isBookable, type Field } from '@/api/fields'
import { bookingsApi, type BookingListItem } from '@/api/bookings'
import { Map, CalendarPlus, Clock, CheckCircle2, ChevronRight, AlertTriangle } from 'lucide-react'
import { DashboardSkeleton, ErrorState, Table } from '@/components/ui'
import { formatDateIST, formatINR, formatTimeRangeIST } from '@/utils/format'

function statusBadge(status: string) {
  const map: Record<string, string> = {
    Pending: 'badge-yellow', Confirmed: 'badge-blue', In_Progress: 'badge-green',
    Completed: 'badge-green', Cancelled: 'badge-red',
  }
  return <span className={map[status] ?? 'badge-gray'}>{status.replace('_', ' ')}</span>
}

const fieldNames = (b: BookingListItem) =>
  b.booking_fields?.map((bf) => bf.fields?.field_name).filter(Boolean).join(', ') ?? ''

const FIRST_FIELD_SENT = 'ht-first-field-sent'

export default function FarmerDashboard() {
  const fieldsQ   = useQuery({ queryKey: ['fields'],   queryFn: fieldsApi.list })
  const bookingsQ = useQuery({ queryKey: ['bookings'], queryFn: () => bookingsApi.list() })
  const navigate = useNavigate()

  // No field yet: go straight to drawing the first one. Only once per visit,
  // so the farmer can still come back here with the Dashboard link.
  const noFields = !!fieldsQ.data && fieldsQ.data.length === 0
  useEffect(() => {
    if (!noFields || sessionStorage.getItem(FIRST_FIELD_SENT)) return
    sessionStorage.setItem(FIRST_FIELD_SENT, '1')
    navigate('/farmer/fields/new', { replace: true })
  }, [noFields, navigate])

  if (fieldsQ.isLoading || bookingsQ.isLoading) return <DashboardSkeleton />
  // Without this a failed request looked like an account with no fields, and
  // told a farmer who has several to go and add a first one.
  if (!fieldsQ.data || !bookingsQ.data) return (
    <div className="card">
      <ErrorState title="We could not load your dashboard" error={fieldsQ.error ?? bookingsQ.error}
        onRetry={() => { fieldsQ.refetch(); bookingsQ.refetch() }} />
    </div>
  )
  const fields = fieldsQ.data
  const bookings = bookingsQ.data

  // A field only counts as ready when a base station covers it AND an operator
  // has verified it — the two gates the booking wizard enforces.
  const readyFields     = fields.filter((f: Field) => isBookable(f)).length
  const awaitingCoverage = fields.filter((f: Field) => f.coverage_status === 'Outside_Coverage')
  const activeBookings  = bookings.filter((b) => ['Confirmed', 'In_Progress'].includes(b.service_status))
  const recentBookings  = [...bookings].sort((a, b) => b.booking_id - a.booking_id).slice(0, 5)

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>
        <p className="text-gray-500 text-sm mt-1">Overview of your fields and upcoming sprays.</p>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'My Fields',        value: fields.length,         icon: Map,          color: 'bg-blue-50 text-blue-600' },
          { label: 'Ready to Spray',   value: readyFields,           icon: CheckCircle2, color: 'bg-green-50 text-green-600' },
          { label: 'Active Bookings',  value: activeBookings.length, icon: Clock,        color: 'bg-yellow-50 text-yellow-600' },
          { label: 'Total Bookings',   value: bookings.length,       icon: CalendarPlus, color: 'bg-purple-50 text-purple-600' },
        ].map(({ label, value, icon: Icon, color }) => (
          <div key={label} className="card">
            <div className={`w-10 h-10 rounded-lg flex items-center justify-center ${color} mb-3`}>
              <Icon size={20} />
            </div>
            <div className="text-2xl font-bold text-gray-900">{value}</div>
            <div className="text-sm text-gray-500 mt-0.5">{label}</div>
          </div>
        ))}
      </div>

      {/* First run — shown if the farmer comes back here before adding a field. */}
      {fields.length === 0 && (
        <div data-testid="dashboard-no-fields"
          className="card border-2 border-dashed border-brand-300 bg-brand-50 text-center py-10">
          <Map size={40} className="mx-auto text-brand-500 mb-3" />
          <p className="font-semibold text-gray-900">Start by adding your first field</p>
          <p className="text-sm text-gray-600 mt-1 max-w-md mx-auto">
            Draw the boundary on a satellite map and we will tell you straight away whether a base station
            serves your area.
          </p>
          <Link to="/farmer/fields/new" className="btn-primary mt-5 inline-flex items-center gap-2">
            <Map size={16} /> Add My First Field
          </Link>
        </div>
      )}

      {/* Areas we do not reach yet */}
      {awaitingCoverage.length > 0 && (
        <Link to="/farmer/fields" data-testid="dashboard-coverage-banner"
          className="card bg-amber-50 border-amber-200 hover:shadow-md transition-shadow flex items-start gap-3">
          <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold text-amber-900">
              {awaitingCoverage.length === 1
                ? `"${awaitingCoverage[0].field_name}" is outside our service area`
                : `${awaitingCoverage.length} fields are outside our service area`}
            </p>
            <p className="text-amber-700 mt-0.5">
              We're working on bringing drone spraying to{' '}
              {awaitingCoverage.length === 1 ? 'this area' : 'these areas'}. Our team has been notified and will contact
              you as soon as a base station reaches you.
            </p>
          </div>
          <ChevronRight size={18} className="text-amber-400 ml-auto flex-shrink-0" />
        </Link>
      )}

      {/* Quick actions */}
      <div className="grid md:grid-cols-2 gap-4">
        <Link to="/farmer/fields/new"
          className="card hover:shadow-md transition-shadow border-dashed border-2 border-brand-200 hover:border-brand-400 flex items-center gap-4 cursor-pointer">
          <div className="w-12 h-12 bg-brand-50 rounded-xl flex items-center justify-center flex-shrink-0">
            <Map size={22} className="text-brand-600" />
          </div>
          <div>
            <p className="font-semibold text-gray-900">Add New Field</p>
            <p className="text-sm text-gray-500">Draw field boundary on map</p>
          </div>
          <ChevronRight size={18} className="text-gray-400 ml-auto" />
        </Link>

        <Link to="/farmer/book"
          className="card hover:shadow-md transition-shadow bg-brand-600 text-white flex items-center gap-4 cursor-pointer">
          <div className="w-12 h-12 bg-white/20 rounded-xl flex items-center justify-center flex-shrink-0">
            <CalendarPlus size={22} className="text-white" />
          </div>
          <div>
            <p className="font-semibold">Book a Spray</p>
            <p className="text-sm text-brand-200">Pick date, time & chemicals</p>
          </div>
          <ChevronRight size={18} className="text-white/70 ml-auto" />
        </Link>
      </div>

      {/* Active sprays */}
      {activeBookings.length > 0 && (
        <div className="card">
          <h2 className="font-semibold text-gray-900 mb-4">Active Sprays</h2>
          <div className="space-y-3">
            {activeBookings.map((b) => (
                <Link key={b.booking_id} to={`/farmer/bookings/${b.booking_id}`}
                  className="flex items-center justify-between p-3 rounded-lg bg-green-50 hover:bg-green-100 transition-colors">
                  <div>
                    <p className="font-medium text-gray-900 text-sm">
                      Booking #{b.booking_id}{fieldNames(b) ? ` · ${fieldNames(b)}` : ''}
                    </p>
                    <p className="text-xs text-gray-500">
                      {formatTimeRangeIST(b.scheduled_start, b.scheduled_end)}
                    </p>
                  </div>
                  {statusBadge(b.service_status)}
                </Link>
            ))}
          </div>
        </div>
      )}

      {/* Recent bookings */}
      <div className="card">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-semibold text-gray-900">Recent Bookings</h2>
          <Link to="/farmer/bookings" className="text-sm text-brand-600 hover:underline">View all</Link>
        </div>

        {recentBookings.length === 0 ? (
          <div className="text-center py-12 text-gray-400">
            <CalendarPlus size={40} className="mx-auto mb-3 opacity-40" />
            <p>No bookings yet</p>
            <Link to="/farmer/book" className="btn-primary text-sm mt-4 inline-block">Book Your First Spray</Link>
          </div>
        ) : (
          <>
            <Table.CardList items={recentBookings} getKey={(b) => b.booking_id} render={(b) => (
              <Link to={`/farmer/bookings/${b.booking_id}`} className="block">
                <span className="flex items-start justify-between gap-3">
                  <span className="font-medium text-gray-900">{fieldNames(b) || `Booking #${b.booking_id}`}</span>
                  {statusBadge(b.service_status)}
                </span>
                <span className="flex justify-between text-sm text-gray-600 mt-1">
                  <span>{formatDateIST(b.scheduled_start)}</span>
                  <span className="font-medium text-gray-900">{formatINR(b.total_cost)}</span>
                </span>
              </Link>
            )} />

            <Table className="hidden sm:block">
              <Table.Root>
                <Table.Head>
                  <tr>
                    {['Date', 'Fields', 'Cost', 'Status'].map((h) => <Table.HeaderCell key={h}>{h}</Table.HeaderCell>)}
                  </tr>
                </Table.Head>
                <Table.Body>
                  {recentBookings.map((b) => (
                    <Table.Row key={b.booking_id}>
                      <Table.Cell className="whitespace-nowrap">
                        <Link to={`/farmer/bookings/${b.booking_id}`} className="hover:underline">{formatDateIST(b.scheduled_start)}</Link>
                      </Table.Cell>
                      <Table.Cell className="truncate max-w-[240px]">{fieldNames(b) || '—'}</Table.Cell>
                      <Table.Cell className="font-medium">{formatINR(b.total_cost)}</Table.Cell>
                      <Table.Cell>{statusBadge(b.service_status)}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </Table>
          </>
        )}
      </div>
    </div>
  )
}
