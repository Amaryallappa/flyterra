import { Suspense, useEffect } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from 'react-router-dom'
import { AuthProvider, useAuth } from '@/contexts/AuthContext'
import { Button, ErrorState, PageLoader } from '@/components/ui'
import { lazyPage } from '@/utils/lazyPage'

// Public pages load up front: they are what a visitor sees first.
import LandingPage    from '@/pages/public/LandingPage'
import LoginPage      from '@/pages/public/LoginPage'
import OperatorLoginPage from '@/pages/public/OperatorLoginPage'
import AdminLoginPage from '@/pages/public/AdminLoginPage'
import RegisterPage   from '@/pages/public/RegisterPage'
import ForgotPasswordPage from '@/pages/public/ForgotPasswordPage'
import ResetPasswordPage from '@/pages/public/ResetPasswordPage'
import NotFoundPage   from '@/pages/public/NotFoundPage'

// Everything behind a sign-in is fetched when it is first opened. That keeps the
// sign-in page light: the maps, the video player and the admin console only come
// down with the pages that use them.

// Farmer pages
const FarmerLayout      = lazyPage(() => import('@/pages/farmer/FarmerLayout'))
const FarmerDashboard   = lazyPage(() => import('@/pages/farmer/FarmerDashboard'))
const FieldsPage        = lazyPage(() => import('@/pages/farmer/FieldsPage'))
const AddFieldPage      = lazyPage(() => import('@/pages/farmer/AddFieldPage'))
const BookServicePage   = lazyPage(() => import('@/pages/farmer/BookServicePage'))
const BookingsPage      = lazyPage(() => import('@/pages/farmer/BookingsPage'))
const BookingDetailPage = lazyPage(() => import('@/pages/farmer/BookingDetailPage'))
const ProfilePage       = lazyPage(() => import('@/pages/farmer/ProfilePage'))

// Operator pages
const OperatorLayout    = lazyPage(() => import('@/pages/operator/OperatorLayout'))
const OperatorDashboard = lazyPage(() => import('@/pages/operator/OperatorDashboard'))
const FieldVerifyPage   = lazyPage(() => import('@/pages/operator/FieldVerifyPage'))
const OperatorJobsPage  = lazyPage(() => import('@/pages/operator/OperatorJobsPage'))
const OperatorDronePage = lazyPage(() => import('@/pages/operator/OperatorDronePage'))
const DroneControlStationPage = lazyPage(() => import('@/pages/operator/DroneControlStationPage'))

// Admin pages
const AdminLayout            = lazyPage(() => import('@/pages/admin/AdminLayout'))
const AdminDashboard         = lazyPage(() => import('@/pages/admin/AdminDashboard'))
const StationsPage           = lazyPage(() => import('@/pages/admin/StationsPage'))
const DronesPage             = lazyPage(() => import('@/pages/admin/DronesPage'))
const BatteriesPage          = lazyPage(() => import('@/pages/admin/BatteriesPage'))
const UsersPage              = lazyPage(() => import('@/pages/admin/UsersPage'))
const OperatorsPage          = lazyPage(() => import('@/pages/admin/OperatorsPage'))
const SettingsPage           = lazyPage(() => import('@/pages/admin/SettingsPage'))
const AdminBookingsPage      = lazyPage(() => import('@/pages/admin/AdminBookingsPage'))
const FarmersPage            = lazyPage(() => import('@/pages/admin/FarmersPage'))
const FarmerDetailPage       = lazyPage(() => import('@/pages/admin/FarmerDetailPage'))
const MediaManagementPage    = lazyPage(() => import('@/pages/admin/MediaManagementPage'))
const ChemicalsPage          = lazyPage(() => import('@/pages/admin/ChemicalsPage'))
const StationTanksPage       = lazyPage(() => import('@/pages/admin/StationTanksPage'))
const DoseVerificationPage   = lazyPage(() => import('@/pages/admin/DoseVerificationPage'))
const PricesPage             = lazyPage(() => import('@/pages/admin/PricesPage'))
const StationLivePage        = lazyPage(() => import('@/pages/admin/StationLivePage'))
const CoveragePage           = lazyPage(() => import('@/pages/admin/CoveragePage'))
const SoftwareUpdatesPage    = lazyPage(() => import('@/pages/admin/SoftwareUpdatesPage'))
const AdminNotificationsPage = lazyPage(() => import('@/pages/admin/NotificationsPage'))

/** Signed in, but the account itself could not be read. Sending the person to the
 *  sign-in page here would look as if they had been logged out. */
function AccountUnavailable() {
  const { error, refresh, logout } = useAuth()
  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col items-center justify-center p-4">
      <ErrorState
        title="We could not load your account"
        message={error ?? undefined}
        onRetry={refresh}
        className="py-0"
      />
      <Button variant="ghost" size="sm" onClick={logout} className="mt-3">Sign out</Button>
    </div>
  )
}

/**
 * An Admin is a superset of both other roles: the customer asked for
 * "all functionalities of both", so /farmer and /operator list 'Admin' too.
 * The reverse never holds — a Farmer cannot reach /operator or /admin, and an
 * Operator cannot reach /admin. Every role's own area still lists only itself
 * plus Admin, so widening one area never widens another.
 */
function RoleGuard({ roles, children, loginPath = "/login" }: { roles: string[]; children: React.ReactNode, loginPath?: string }) {
  const { user, loading, error } = useAuth()
  if (loading) return <PageLoader />
  if (!user) return error ? <AccountUnavailable /> : <Navigate to={loginPath} replace />
  if (!roles.includes(user.role)) {
    // Logged in but wrong role for this area — send them to their own dashboard
    if (user.role === 'Farmer') return <Navigate to="/farmer" replace />
    if (user.role === 'Operator') return <Navigate to="/operator" replace />
    if (user.role === 'Admin') return <Navigate to="/admin" replace />
    return <Navigate to="/" replace />
  }
  return <Suspense fallback={<PageLoader />}>{children}</Suspense>
}

function AuthRedirect() {
  const { user, loading, error } = useAuth()
  if (loading) return <PageLoader />
  if (!user) return error ? <AccountUnavailable /> : <Navigate to="/login" replace />
  if (user.role === 'Farmer')   return <Navigate to="/farmer" replace />
  if (user.role === 'Operator') return <Navigate to="/operator" replace />
  if (user.role === 'Admin')    return <Navigate to="/admin" replace />
  return <Navigate to="/" replace />
}

/**
 * Supabase sends a refused email link (expired, or already used) back to the
 * site as `#error=…&error_code=otp_expired`. Without this the person lands on
 * the home page with no word of what went wrong.
 */
function LinkErrorRedirect() {
  const navigate = useNavigate()
  useEffect(() => {
    const h = new URLSearchParams(window.location.hash.slice(1))
    if (!h.get('error_code') && !h.get('error')) return
    window.history.replaceState(null, '', window.location.pathname)
    navigate('/forgot-password?link=expired', { replace: true })
  }, [navigate])
  return null
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LinkErrorRedirect />
        <Routes>
          {/* Public */}
          <Route path="/"         element={<LandingPage />} />
          <Route path="/login"    element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password"  element={<ResetPasswordPage />} />
          <Route path="/dashboard" element={<AuthRedirect />} />

          {/* Role-specific login pages outside protected areas for convenience */}
          <Route path="/operator/login" element={<OperatorLoginPage />} />
          <Route path="/admin/login"    element={<AdminLoginPage />} />

          {/* Farmer */}
          <Route path="/farmer" element={<RoleGuard roles={['Farmer', 'Admin']} loginPath="/login"><FarmerLayout /></RoleGuard>}>
            <Route index                    element={<FarmerDashboard />} />
            <Route path="fields"            element={<FieldsPage />} />
            <Route path="fields/new"        element={<AddFieldPage />} />
            <Route path="book"              element={<BookServicePage />} />
            <Route path="bookings"          element={<BookingsPage />} />
            <Route path="bookings/:id"      element={<BookingDetailPage />} />
            <Route path="profile"           element={<ProfilePage />} />
          </Route>

          {/* Operator */}
          <Route path="/operator" element={<RoleGuard roles={['Operator', 'Admin']} loginPath="/operator/login"><OperatorLayout /></RoleGuard>}>
            <Route index                    element={<OperatorDashboard />} />
            <Route path="fields"            element={<FieldVerifyPage />} />
            <Route path="jobs"              element={<OperatorJobsPage />} />
            <Route path="drones"            element={<OperatorDronePage />} />
          </Route>

          {/* Full screen, so it sits outside the operator layout but behind the same guard. */}
          <Route path="/operator/drones/:id/control" element={
            <RoleGuard roles={['Operator', 'Admin']} loginPath="/operator/login"><DroneControlStationPage /></RoleGuard>
          } />

          {/* Admin */}
          <Route path="/admin" element={<RoleGuard roles={['Admin']} loginPath="/admin/login"><AdminLayout /></RoleGuard>}>
            <Route index                    element={<AdminDashboard />} />
            <Route path="media"             element={<MediaManagementPage />} />
            <Route path="stations"          element={<StationsPage />} />
            <Route path="stations/:id/live"  element={<StationLivePage />} />
            <Route path="coverage"          element={<CoveragePage />} />
            <Route path="notifications"     element={<AdminNotificationsPage />} />
            <Route path="drones"            element={<DronesPage />} />
            <Route path="batteries"         element={<BatteriesPage />} />
            <Route path="updates"           element={<SoftwareUpdatesPage />} />
            <Route path="operators"         element={<OperatorsPage />} />
            <Route path="users"             element={<UsersPage />} />
            <Route path="bookings"          element={<AdminBookingsPage />} />
            <Route path="farmers"           element={<FarmersPage />} />
            <Route path="farmers/:id"       element={<FarmerDetailPage />} />
            <Route path="chemicals"         element={<ChemicalsPage />} />
            <Route path="prices"            element={<PricesPage />} />
            <Route path="tanks"             element={<StationTanksPage />} />
            <Route path="verification"      element={<DoseVerificationPage />} />
            <Route path="drone-rules"       element={<Navigate to="/admin/drones" replace />} />
            <Route path="settings"          element={<SettingsPage />} />
          </Route>

          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  )
}
