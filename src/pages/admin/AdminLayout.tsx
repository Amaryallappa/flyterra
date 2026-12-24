import { NavLink, useNavigate, Link } from 'react-router-dom'
import {
  LayoutDashboard, Radio, Cpu, Battery, Users, HardHat, LogOut, Menu, X, Settings2,
  BookOpen, Tractor, Film, FlaskConical, Gauge, ShieldCheck, SlidersHorizontal,
  Layers, Bell, Activity, ArrowUpRight, ClipboardList, IndianRupee, Map, Plane, DownloadCloud,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '@/contexts/AuthContext'
import { PageOutlet } from '@/components/PageOutlet'
import { usePageTitle } from '@/hooks/usePageTitle'
import { notificationsApi, subscribeNotifications } from '@/api/notifications'

const nav = [
  { to: '/admin',              icon: LayoutDashboard, label: 'Dashboard',  end: true },
  { to: '/admin/media',        icon: Film,            label: 'Media Assets' },
  { to: '/admin/stations',     icon: Radio,           label: 'Stations' },
  { to: '/admin/coverage',     icon: Layers,          label: 'Coverage' },
  { to: '/admin/drones',       icon: Cpu,             label: 'Drones' },
  { to: '/admin/batteries',    icon: Battery,         label: 'Batteries' },
  { to: '/admin/updates',      icon: DownloadCloud,   label: 'Software Updates' },
  { to: '/admin/chemicals',    icon: FlaskConical,    label: 'Chemicals' },
  { to: '/admin/prices',       icon: IndianRupee,     label: 'Prices' },
  { to: '/admin/tanks',        icon: Gauge,           label: 'Station Tanks' },
  { to: '/admin/verification', icon: ShieldCheck,     label: 'Dose Verification' },
  { to: '/admin/operators',    icon: HardHat,         label: 'Operators' },
  { to: '/admin/farmers',      icon: Tractor,         label: 'Farmers' },
  { to: '/admin/users',        icon: Users,           label: 'Users' },
  { to: '/admin/bookings',     icon: BookOpen,        label: 'Bookings' },
  { to: '/admin/notifications', icon: Bell,           label: 'Notifications' },
  { to: '/admin/settings',     icon: Settings2,       label: 'Settings' },
]

/** Admin holds every farmer and operator permission, so the nav offers a way
 *  across. Both areas show a banner while an admin is inside them. */
const crossRole = [
  { to: '/farmer',   label: 'Farmer area',   icon: Tractor },
  { to: '/operator', label: 'Operator area', icon: HardHat },
  { to: '/operator/drones', label: 'Drone telemetry', icon: Plane },
  { to: '/operator/jobs',   label: 'Launch jobs',     icon: ClipboardList },
  { to: '/operator/fields', label: 'Verify fields',   icon: Map },
]

function useUnreadCount() {
  const { user } = useAuth()
  const [count, setCount] = useState<number | null>(null)

  const q = useQuery({
    queryKey: ['notifications-unread'],
    queryFn: notificationsApi.unreadCount,
    enabled: !!user,
  })
  useEffect(() => { if (q.data != null) setCount(q.data) }, [q.data])

  useEffect(() => {
    if (!user?.account_id) return
    return subscribeNotifications(user.account_id, (row, event) => {
      // Recount from the row we were handed rather than re-querying: an INSERT
      // of an unread row is +1, an UPDATE that flips is_read is -1.
      setCount((c) => {
        const base = c ?? 0
        if (event === 'INSERT') return row.is_read ? base : base + 1
        if (event === 'UPDATE') return row.is_read ? Math.max(0, base - 1) : base + 1
        return base
      })
    })
  }, [user?.account_id])

  return count ?? 0
}

export default function AdminLayout() {
  const { user, logout } = useAuth()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const unread = useUnreadCount()
  const title = usePageTitle(nav, 'Admin')

  return (
    <div className="flex h-screen bg-gray-50 overflow-hidden">
      <aside className={`
        fixed inset-y-0 left-0 z-50 w-64 bg-white border-r border-gray-100 flex flex-col
        transform transition-transform duration-200
        ${open ? 'translate-x-0' : '-translate-x-full'}
        lg:relative lg:translate-x-0
      `}>
        <div className="h-16 flex items-center gap-3 px-6 border-b border-gray-100">
          <img src="/hecterra logo.svg" alt="HecTerra" className="h-9 w-auto object-contain" />
          <span className="font-bold text-gray-900 tracking-wider text-base">HecTerra</span>
          <button onClick={() => setOpen(false)} aria-label="Close menu" className="ml-auto lg:hidden text-gray-400"><X size={18} /></button>
        </div>
        <div className="px-4 py-3 mx-3 mt-3 bg-neutral-100 rounded-lg">
          <p className="text-xs text-neutral-500 font-medium">Admin Account</p>
          <p className="text-sm font-semibold text-gray-900 truncate">{user?.username}</p>
        </div>
        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {nav.map(({ to, icon: Icon, label, end }) => (
            <NavLink key={to} to={to} end={end} onClick={() => setOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                  isActive ? 'bg-neutral-900 text-white' : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50'
                }`}>
              <Icon size={18} /> <span className="flex-1">{label}</span>
              {to === '/admin/notifications' && unread > 0 && (
                <span className="text-[10px] font-bold bg-rose-600 text-white rounded-full px-1.5 py-0.5 min-w-[18px] text-center">
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </NavLink>
          ))}

          <p className="text-[10px] font-bold uppercase tracking-wide text-neutral-400 px-3 pt-5 pb-1">
            Farmer and operator work
          </p>
          {crossRole.map(({ to, label, icon: Icon }) => (
            <Link key={to} to={to} onClick={() => setOpen(false)}
              className="flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium text-gray-500 hover:text-gray-900 hover:bg-gray-50">
              <Icon size={18} /> <span className="flex-1">{label}</span>
              <ArrowUpRight size={13} className="text-neutral-300" />
            </Link>
          ))}
        </nav>
        <div className="p-3 border-t border-gray-100">
          <button onClick={() => { logout(); navigate('/') }}
            className="flex items-center gap-3 px-3 py-2.5 w-full text-sm text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg">
            <LogOut size={18} /> Sign Out
          </button>
        </div>
      </aside>
      {open && <div className="fixed inset-0 bg-black/50 z-40 lg:hidden" onClick={() => setOpen(false)} />}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-16 bg-white border-b flex items-center gap-3 px-4 lg:px-6">
          <button onClick={() => setOpen(true)} aria-label="Open menu" className="lg:hidden text-gray-500 mr-1"><Menu size={22} /></button>
          <span className="font-semibold text-gray-700 truncate">{title}</span>
          <div className="flex-1" />
          <Link to="/admin/stations" title="Live station consoles"
            className="hidden sm:flex items-center gap-1.5 text-xs font-medium text-neutral-500 hover:text-neutral-900">
            <Activity size={14} /> Live consoles
          </Link>
          <Link to="/admin/notifications" aria-label="Notifications" data-testid="admin-bell"
            className="relative p-2 rounded-lg text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100">
            <Bell size={19} />
            {unread > 0 && (
              <span data-testid="admin-bell-count"
                className="absolute -top-0.5 -right-0.5 text-[10px] font-bold bg-rose-600 text-white rounded-full
                           px-1.5 py-0.5 min-w-[18px] text-center leading-tight">
                {unread > 99 ? '99+' : unread}
              </span>
            )}
          </Link>
        </header>
        <PageOutlet />
      </div>
    </div>
  )
}
