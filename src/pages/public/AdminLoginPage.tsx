import { ShieldCheck } from 'lucide-react'
import { AuthShell } from './AuthShell'
import { SignInForm } from './SignInForm'

export default function AdminLoginPage() {
  return (
    <AuthShell
      title="Admin sign-in"
      subtitle="Manage stations, drones, bookings and pricing."
      eyebrow={
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-neutral-100 text-neutral-700 text-[11px] font-semibold uppercase tracking-wider border border-neutral-200">
          <ShieldCheck size={12} aria-hidden /> Admin console
        </span>
      }
    >
      <SignInForm
        role="Admin"
        redirectTo="/admin"
        emailPlaceholder="you@example.com"
        successMessage="Signed in"
      />
    </AuthShell>
  )
}
