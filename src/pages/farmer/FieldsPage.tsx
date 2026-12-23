import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { fieldsApi, Field, isBookable, notBookableReason } from '@/api/fields'
import { listStationCoverage } from '@/api/coverage'
import { Plus, Trash2, MapPin, CheckCircle2, Clock, Radio, AlertTriangle } from 'lucide-react'
import { CardListSkeleton, ErrorState } from '@/components/ui'
import { apiErrorMsg } from '@/api/client'
import toast from 'react-hot-toast'

function VerificationBadge({ isVerified }: { isVerified: boolean }) {
  if (isVerified)  return <span className="badge-green flex items-center gap-1"><CheckCircle2 size={12} /> Verified</span>
  return <span className="badge-yellow flex items-center gap-1"><Clock size={12} /> Pending Verification</span>
}

/** Whether a base station reaches this field at all. Separate from operator
 *  verification: a field can be verified and still be out of range, and a field
 *  inside a station's area still needs a visit before it can be sprayed. */
function CoverageBadge({ field, stationName }: { field: Field; stationName: string | null }) {
  if (field.coverage_status === 'Covered') {
    const km = field.distance_to_station_m == null ? null : Number(field.distance_to_station_m) / 1000
    return (
      <span data-testid="badge-covered"
        className="badge-green flex items-center gap-1" title={stationName ? `Base station ${stationName}` : undefined}>
        <Radio size={12} /> Covered{stationName ? ` · ${stationName}` : ''}{km != null ? ` · ${km.toFixed(1)} km` : ''}
      </span>
    )
  }
  if (field.coverage_status === 'Outside_Coverage') {
    const km = field.distance_to_station_m == null ? null : Number(field.distance_to_station_m) / 1000
    return (
      <span data-testid="badge-uncovered" className="badge-yellow flex items-center gap-1">
        <AlertTriangle size={12} /> Not serviced yet
        {stationName ? ` · nearest ${stationName}` : ''}
        {km != null ? ` · ${km.toFixed(0)} km` : ''}
      </span>
    )
  }
  return (
    <span data-testid="badge-coverage-pending" className="badge-gray flex items-center gap-1">
      <Clock size={12} /> Coverage pending
    </span>
  )
}

export default function FieldsPage() {
  const qc = useQueryClient()
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['fields'], queryFn: fieldsApi.list })

  // Only to put a serial number on the badge — the coverage decision itself is
  // already stored on the field.
  const { data: stations = [] } = useQuery({
    queryKey: ['station-coverage'],
    queryFn: listStationCoverage,
    staleTime: 5 * 60_000,
  })
  const stationName = (id: number | null) =>
    stations.find((s) => s.station_id === id)?.station_serial_no ?? null

  const del = useMutation({
    mutationFn: (id: number) => fieldsApi.delete(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['fields'] }); toast.success('Field deleted') },
    onError:   (err) => toast.error(apiErrorMsg(err, 'Could not delete the field')),
  })

  if (isLoading) return <CardListSkeleton />
  if (!data) return (
    <div className="card">
      <ErrorState title="We could not load your fields" error={error} onRetry={() => refetch()} />
    </div>
  )
  const fields = data

  const awaitingCoverage = fields.filter((f) => f.coverage_status === 'Outside_Coverage')

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">My Fields</h1>
          <p className="text-gray-500 text-sm mt-1">{fields.length} field{fields.length !== 1 ? 's' : ''} registered</p>
        </div>
        <Link to="/farmer/fields/new" className="btn-primary flex items-center gap-2">
          <Plus size={16} /> Add Field
        </Link>
      </div>

      {awaitingCoverage.length > 0 && (
        <div data-testid="coverage-waitlist-banner"
          className="card bg-amber-50 border-amber-200 flex items-start gap-3">
          <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold text-amber-900">
              {awaitingCoverage.length} field{awaitingCoverage.length !== 1 ? 's are' : ' is'} outside our service area
            </p>
            <p className="text-amber-700 mt-0.5">
              We are working on bringing drone spraying to {awaitingCoverage.length !== 1 ? 'these areas' : 'this area'}.
              Our team has been notified and will contact you as soon as a base station reaches you — you do not need to
              do anything.
            </p>
          </div>
        </div>
      )}

      {fields.length === 0 ? (
        <div className="card text-center py-20">
          <MapPin size={48} className="mx-auto text-gray-300 mb-4" />
          <p className="text-gray-500 font-medium">No fields yet</p>
          <p className="text-gray-400 text-sm mt-1">Draw your first field boundary to get started</p>
          <Link to="/farmer/fields/new" className="btn-primary mt-6 inline-flex items-center gap-2">
            <Plus size={16} /> Add First Field
          </Link>
        </div>
      ) : (
        <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4">
          {fields.map((f) => {
            const bookable = isBookable(f)
            const blockedReason = notBookableReason(f)
            return (
              <div key={f.field_id} className="card hover:shadow-md transition-shadow">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-2">
                    <div className="w-10 h-10 bg-green-50 rounded-lg flex items-center justify-center flex-shrink-0">
                      <MapPin size={18} className="text-green-600" />
                    </div>
                    <div>
                      <p className="font-semibold text-gray-900 text-sm">{f.field_name}</p>
                      <p className="text-xs text-gray-500">{f.crop_type}</p>
                    </div>
                  </div>
                  <button
                    aria-label={`Delete ${f.field_name}`}
                    onClick={() => {
                      if (confirm('Delete this field?')) del.mutate(f.field_id)
                    }}
                    className="text-gray-300 hover:text-red-500 transition-colors p-1">
                    <Trash2 size={14} />
                  </button>
                </div>

                <div className="mt-4 flex items-center justify-between">
                  <div>
                    <p className="text-2xl font-bold text-gray-900">{Number(f.area_acres).toFixed(2)}</p>
                    <p className="text-xs text-gray-500">acres</p>
                  </div>
                  <VerificationBadge isVerified={f.is_verified} />
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                  <CoverageBadge
                    field={f}
                    stationName={stationName(f.coverage_status === 'Covered' ? f.station_id : f.nearest_station_id)}
                  />
                </div>

                {bookable ? (
                  <Link to="/farmer/book" className="mt-4 btn-primary text-xs py-1.5 w-full block text-center">
                    Book Spray
                  </Link>
                ) : (
                  <div className="mt-4">
                    <button
                      type="button"
                      disabled
                      title={blockedReason ?? undefined}
                      data-testid="book-disabled"
                      className="btn-primary text-xs py-1.5 w-full block text-center opacity-40 cursor-not-allowed">
                      Book Spray
                    </button>
                    {blockedReason && (
                      <p className="text-[11px] text-gray-500 mt-1.5 leading-snug">{blockedReason}</p>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
