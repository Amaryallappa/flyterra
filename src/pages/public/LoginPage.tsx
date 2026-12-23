import { Link } from 'react-router-dom'
import { AuthShell, PortalLinks } from './AuthShell'
import { SignInForm } from './SignInForm'

export default function LoginPage() {
  return (
    <AuthShell
      title="Sign in to HecTerra"
      subtitle="Book a drone spray for your fields."
      footer={
        <div className="flex flex-col gap-4">
          <p className="text-center text-sm text-neutral-600">
            New to HecTerra?{' '}
            <Link to="/register" className="text-neutral-900 font-semibold hover:underline rounded">
              Create a free account
            </Link>
          </p>
          <PortalLinks exclude="farmer" />
        </div>
      }
    >
      <SignInForm
        role="Farmer"
        redirectTo="/farmer"
        emailPlaceholder="you@example.com"
        successMessage="Welcome back"
      />
    </AuthShell>
  )
}
