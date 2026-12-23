import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { UserCheck, UserX, Users } from 'lucide-react'
import toast from 'react-hot-toast'
import { adminApi, type UserRow } from '@/api/admin'
import { apiErrorMsg } from '@/api/client'
import { EmptyState, ErrorState, Table, TableSkeleton } from '@/components/ui'
import { formatDateIST } from '@/utils/format'

const roleBadge = { Admin: 'badge-red', Operator: 'badge-blue', Farmer: 'badge-green' }

export default function UsersPage() {
  const qc = useQueryClient()
  const [roleFilter, setRoleFilter] = useState('')
  const { data: users, isLoading, error, refetch } = useQuery({
    queryKey: ['admin-users', roleFilter],
    queryFn: () => adminApi.listUsers(roleFilter),
  })

  const toggle = useMutation({
    mutationFn: (u: UserRow) =>
      u.is_active ? adminApi.deactivateUser(u.account_id) : adminApi.activateUser(u.account_id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin-users'] }); toast.success('Updated') },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not update that user')),
  })

  const toggleButton = (u: UserRow) => u.role !== 'Admin' && (
    <button
      onClick={() => toggle.mutate(u)}
      disabled={toggle.isPending}
      className={`inline-flex items-center gap-1.5 min-h-[36px] px-2 rounded-lg text-xs font-medium text-gray-600 transition-colors disabled:opacity-50 ${
        u.is_active ? 'hover:text-red-600 hover:bg-red-50' : 'hover:text-green-700 hover:bg-green-50'
      }`}>
      {u.is_active ? <><UserX size={16} aria-hidden /> Deactivate</> : <><UserCheck size={16} aria-hidden /> Activate</>}
    </button>
  )
  const badges = (u: UserRow) => (
    <>
      <span className={roleBadge[u.role]}>{u.role}</span>
      <span className={u.is_active ? 'badge-green' : 'badge-gray'}>{u.is_active ? 'Active' : 'Inactive'}</span>
    </>
  )

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <h1 className="text-2xl font-bold text-gray-900">Users{users && ` (${users.length})`}</h1>
        <div className="flex gap-2">
          {['', 'Farmer', 'Operator', 'Admin'].map((r) => (
            <button key={r} onClick={() => setRoleFilter(r)} aria-pressed={roleFilter === r}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium ${
                roleFilter === r ? 'bg-gray-900 text-white' : 'bg-white border border-gray-200 text-gray-600 hover:border-gray-400'
              }`}>
              {r || 'All'}
            </button>
          ))}
        </div>
      </div>

      {isLoading ? <TableSkeleton cols={5} /> : !users ? (
        <ErrorState title="We could not load the users" error={error} onRetry={() => refetch()} />
      ) : users.length === 0 ? (
        <EmptyState icon={Users} title={`No ${roleFilter.toLowerCase()} accounts`}
          description="Choose another role above to see the rest." />
      ) : (
        <>
          <Table.CardList items={users} getKey={(u) => u.account_id} render={(u) => (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-gray-900 truncate">{u.full_name || u.username}</p>
                  <p className="text-xs text-gray-500 truncate">@{u.username}</p>
                </div>
                <div className="flex gap-1.5 flex-shrink-0">{badges(u)}</div>
              </div>
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-gray-500">
                  {u.mobile_number || 'No mobile number'} · Joined {formatDateIST(u.created_at)}
                </p>
                {toggleButton(u)}
              </div>
            </>
          )} />

          <Table className="hidden sm:block">
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell sticky>Name</Table.HeaderCell>
                  <Table.HeaderCell>Mobile</Table.HeaderCell>
                  <Table.HeaderCell>Joined</Table.HeaderCell>
                  <Table.HeaderCell>Role and status</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {users.map((u) => (
                  <Table.Row key={u.account_id}>
                    <Table.Cell sticky>
                      <p className="font-medium">{u.full_name || u.username}</p>
                      <p className="text-xs text-gray-500">@{u.username}</p>
                    </Table.Cell>
                    <Table.Cell>{u.mobile_number || '—'}</Table.Cell>
                    <Table.Cell className="whitespace-nowrap">{formatDateIST(u.created_at)}</Table.Cell>
                    <Table.Cell><div className="flex gap-1.5">{badges(u)}</div></Table.Cell>
                    <Table.Cell className="text-right">{toggleButton(u)}</Table.Cell>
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
