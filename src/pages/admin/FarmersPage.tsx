import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { ChevronRight, Tractor } from 'lucide-react'
import { adminApi, type FarmerRow } from '@/api/admin'
import { EmptyState, ErrorState, Table, TableSkeleton } from '@/components/ui'
import { formatDateIST } from '@/utils/format'

const detailUrl = (f: FarmerRow) => `/admin/farmers/${f.farmer_id}`
const nameOf = (f: FarmerRow) => f.full_name || 'No name given'

function ActiveBadge({ active }: { active: boolean }) {
  return <span className={active ? 'badge-green' : 'badge-gray'}>{active ? 'Active' : 'Inactive'}</span>
}

export default function FarmersPage() {
  const navigate = useNavigate()
  const { data: farmers, isLoading, error, refetch } = useQuery({
    queryKey: ['admin-farmers'],
    queryFn: adminApi.listFarmers,
  })

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Farmers{farmers && ` (${farmers.length})`}</h1>
        <p className="text-gray-500 text-sm">Select a farmer to view bookings, wallet, and fields.</p>
      </div>

      {isLoading ? <TableSkeleton cols={4} /> : !farmers ? (
        <ErrorState title="We could not load the farmers" error={error} onRetry={() => refetch()} />
      ) : farmers.length === 0 ? (
        <EmptyState icon={Tractor} title="No farmers yet" description="Farmers appear here as soon as they register." />
      ) : (
        <>
          <Table.CardList items={farmers} getKey={(f) => f.farmer_id} render={(f) => (
            <Link to={detailUrl(f)} className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className="font-medium text-gray-900 truncate">{nameOf(f)}</p>
                <p className="text-xs text-gray-500 mt-0.5">
                  {f.mobile_number || 'No mobile number'} · Joined {formatDateIST(f.created_at)}
                </p>
              </div>
              <ActiveBadge active={f.is_active} />
              <ChevronRight size={16} className="text-gray-400 flex-shrink-0" aria-hidden />
            </Link>
          )} />

          <Table className="hidden sm:block">
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell sticky>Name</Table.HeaderCell>
                  <Table.HeaderCell>Mobile</Table.HeaderCell>
                  <Table.HeaderCell>Joined</Table.HeaderCell>
                  <Table.HeaderCell>Status</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Open</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {farmers.map((f) => (
                  <Table.Row key={f.farmer_id} className="cursor-pointer" onClick={() => navigate(detailUrl(f))}>
                    <Table.Cell sticky className="font-medium">
                      <Link to={detailUrl(f)} onClick={(e) => e.stopPropagation()}>{nameOf(f)}</Link>
                    </Table.Cell>
                    <Table.Cell>{f.mobile_number || '—'}</Table.Cell>
                    <Table.Cell className="whitespace-nowrap">{formatDateIST(f.created_at)}</Table.Cell>
                    <Table.Cell><ActiveBadge active={f.is_active} /></Table.Cell>
                    <Table.Cell className="text-gray-400"><ChevronRight size={16} aria-hidden /></Table.Cell>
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
