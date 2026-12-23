import { Link } from 'react-router-dom'
import { useAuth } from '@/contexts/AuthContext'
import { AuthShell } from './AuthShell'

export default function NotFoundPage() {
  const { user } = useAuth()

  return (
    <AuthShell
      eyebrow={<span className="text-sm font-semibold text-neutral-600">Error 404</span>}
      title="We could not find that page"
      subtitle="The address may be mistyped, or the page may have moved."
    >
      <div className="flex flex-col gap-3">
        {user && <Link to="/dashboard" className="btn-primary">Go to my dashboard</Link>}
        <Link to="/" className={user ? 'btn-secondary' : 'btn-primary'}>Go to the home page</Link>
      </div>
    </AuthShell>
  )
}
