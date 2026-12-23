import { AuthShell, PortalLinks } from './AuthShell'
import { SignInForm } from './SignInForm'

export default function OperatorLoginPage() {
  return (
    <AuthShell
      title="Operator sign-in"
      subtitle="Verify fields and run spray missions."
      eyebrow={
        <span className="inline-block px-3 py-1 rounded-full bg-neutral-100 text-neutral-700 text-[11px] font-semibold uppercase tracking-wider border border-neutral-200">
          Pilot portal
        </span>
      }
      footer={<PortalLinks exclude="operator" />}
    >
      <SignInForm
        role="Operator"
        redirectTo="/operator"
        emailPlaceholder="operator@hecterra.in"
        successMessage="Signed in"
      />
    </AuthShell>
  )
}
