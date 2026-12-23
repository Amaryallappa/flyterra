/**
 * Admin notifications — /admin/notifications
 *
 * RLS keeps this to the signed-in admin's own rows (`account_id = auth.uid()`),
 * so two admins see two different inboxes. Coverage_Request rows deep-link to
 * the field on the coverage map.
 */
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  Bell, BellOff, Loader2, MapPin, CheckCheck, Inbox, AlertTriangle, CircleCheck,
} from 'lucide-react'
import toast from 'react-hot-toast'
import {
  notificationsApi, subscribeNotifications, kindLabel, type AppNotification,
} from '@/api/notifications'
import { useAuth } from '@/contexts/AuthContext'
import { supabaseErrorMsg } from '@/api/supabase'
import { formatDateTimeIST } from '@/utils/format'

function kindBadge(kind: AppNotification['kind']) {
  if (kind === 'Coverage_Request') return <span className="badge-orange">{kindLabel(kind)}</span>
  if (kind === 'Coverage_Opened') return <span className="badge-green">{kindLabel(kind)}</span>
  return <span className="badge-gray">{kindLabel(kind)}</span>
}

export default function NotificationsPage() {
  const { user } = useAuth()
  const [rows, setRows] = useState<AppNotification[]>([])
  const [filter, setFilter] = useState<'all' | 'unread'>('all')

  const q = useQuery({ queryKey: ['notifications'], queryFn: () => notificationsApi.list(200) })
  useEffect(() => { if (q.data) setRows(q.data) }, [q.data])

  useEffect(() => {
    if (!user?.account_id) return
    return subscribeNotifications(user.account_id, (row, event) => {
      setRows((prev) => {
        if (event === 'DELETE') return prev.filter((r) => r.notification_id !== row.notification_id)
        const without = prev.filter((r) => r.notification_id !== row.notification_id)
        return [row, ...without].sort((a, b) => b.created_at.localeCompare(a.created_at))
      })
      if (event === 'INSERT') toast(row.title, { icon: '🔔' })
    })
  }, [user?.account_id])

  const markRead = async (id: number) => {
    setRows((prev) => prev.map((r) => r.notification_id === id ? { ...r, is_read: true } : r))
    try { await notificationsApi.markRead(id) }
    catch (e) { toast.error(supabaseErrorMsg(e, 'Could not mark that as read')); q.refetch() }
  }

  const markAll = async () => {
    setRows((prev) => prev.map((r) => ({ ...r, is_read: true })))
    try { await notificationsApi.markAllRead(); toast.success('All notifications marked read') }
    catch (e) { toast.error(supabaseErrorMsg(e, 'Could not mark everything read')); q.refetch() }
  }

  const unread = rows.filter((r) => !r.is_read).length
  const shown = filter === 'unread' ? rows.filter((r) => !r.is_read) : rows

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-neutral-900 flex items-center gap-2">
            <Bell size={20} className="text-neutral-400" /> Notifications
            {unread > 0 && <span className="badge-red">{unread} unread</span>}
          </h1>
          <p className="text-sm text-neutral-500 mt-0.5">
            Coverage requests from farmers outside any base-station radius land here, live.
          </p>
        </div>
        <div className="flex gap-2">
          {(['all', 'unread'] as const).map((f) => (
            <button key={f} onClick={() => setFilter(f)}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium capitalize border transition-all ${
                filter === f ? 'bg-neutral-900 text-white border-neutral-900' : 'bg-white border-neutral-200 text-neutral-600 hover:border-neutral-400'
              }`}>{f}</button>
          ))}
          <button onClick={markAll} disabled={unread === 0} className="btn-secondary text-sm flex items-center gap-1.5 disabled:opacity-40">
            <CheckCheck size={14} /> Mark all read
          </button>
        </div>
      </div>

      {q.isLoading ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin text-neutral-400" size={24} /></div>
      ) : q.isError ? (
        <div className="card border-rose-200 bg-rose-50 text-rose-700">
          <p className="font-semibold flex items-center gap-2"><AlertTriangle size={16} /> Could not load notifications.</p>
          <p className="text-sm mt-1">{supabaseErrorMsg(q.error)}</p>
        </div>
      ) : shown.length === 0 ? (
        <div className="card text-center py-16">
          <BellOff size={26} className="text-neutral-300 mx-auto" />
          <p className="font-medium text-neutral-600 mt-3">
            {filter === 'unread' ? 'Nothing unread' : 'No notifications yet'}
          </p>
          <p className="text-sm text-neutral-400 mt-1 max-w-md mx-auto">
            Row-level security limits this list to the notifications addressed to
            <span className="font-medium"> {user?.username}</span>. When a farmer adds a field outside every
            station's service radius the backend writes a coverage request here.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {shown.map((n) => (
            <div key={n.notification_id}
              className={`card !p-4 flex items-start gap-3 ${n.is_read ? 'opacity-70' : 'border-neutral-300'}`}>
              <div className={`mt-0.5 shrink-0 ${n.is_read ? 'text-neutral-300' : 'text-neutral-800'}`}>
                {n.kind === 'Coverage_Request' ? <Inbox size={18} />
                  : n.kind === 'Coverage_Opened' ? <CircleCheck size={18} /> : <Bell size={18} />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className={`text-sm ${n.is_read ? 'font-medium text-neutral-600' : 'font-bold text-neutral-900'}`}>{n.title}</p>
                  {kindBadge(n.kind)}
                  {!n.is_read && <span className="h-2 w-2 rounded-full bg-sky-500" />}
                </div>
                {n.body && <p className="text-sm text-neutral-500 mt-1 whitespace-pre-line">{n.body}</p>}
                <div className="flex flex-wrap items-center gap-3 mt-2">
                  <span className="text-[11px] text-neutral-400">{formatDateTimeIST(n.created_at)}</span>
                  {n.field_id != null && (
                    <Link to={`/admin/coverage?field=${n.field_id}`}
                      className="text-[11px] font-semibold text-neutral-700 hover:text-neutral-900 flex items-center gap-1">
                      <MapPin size={11} /> Show field {n.field_id} on the coverage map
                    </Link>
                  )}
                  {n.booking_id != null && (
                    <Link to="/admin/bookings" className="text-[11px] font-semibold text-neutral-700 hover:text-neutral-900">
                      Booking #{n.booking_id}
                    </Link>
                  )}
                </div>
              </div>
              {!n.is_read && (
                <button onClick={() => markRead(n.notification_id)}
                  className="text-[11px] font-medium text-neutral-400 hover:text-neutral-800 shrink-0">
                  Mark read
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
