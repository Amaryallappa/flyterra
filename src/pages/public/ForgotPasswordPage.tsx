import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { AlertCircle, Mail, MailCheck } from 'lucide-react'
import { supabase } from '@/api/supabase'
import { AuthShell } from './AuthShell'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Field'

const schema = z.object({
  email: z.string().trim().min(1, 'Enter your email address').email('That does not look like an email address'),
})
type Form = z.infer<typeof schema>

const SIGN_IN: Record<string, string> = { operator: '/operator/login', admin: '/admin/login' }

export default function ForgotPasswordPage() {
  const [params] = useSearchParams()
  const signIn = SIGN_IN[params.get('from') ?? ''] ?? '/login'
  // set by LinkErrorRedirect when an emailed link came back refused
  const linkExpired = params.get('link') === 'expired'
  const [sent, setSent] = useState(false)
  const [offline, setOffline] = useState(false)
  const { register, handleSubmit, formState: { errors, isSubmitting } } =
    useForm<Form>({ resolver: zodResolver(schema) })

  const onSubmit = async ({ email }: Form) => {
    setOffline(false)
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password`,
    })
    // Whatever the server answered, the screen says the same thing. A different
    // message for "no such account" or "sent too many" would tell a stranger
    // which addresses are registered. Only a request that never arrived is
    // reported, because that is about their connection and not the address.
    if (error?.name === 'AuthRetryableFetchError' && !error.status) setOffline(true)
    else setSent(true)
  }

  const back = (
    <p className="text-center text-sm text-neutral-600">
      <Link to={signIn} className="font-medium text-neutral-900 hover:underline rounded">Back to sign in</Link>
    </p>
  )

  if (sent) {
    return (
      <AuthShell title="Check your email" footer={back}>
        <div role="status" className="text-center">
          <MailCheck size={32} className="mx-auto text-emerald-600 mb-4" aria-hidden />
          <p className="text-sm text-neutral-700 leading-relaxed">
            If that address has a HecTerra account, a link to set a new password is on its way.
            It can take a few minutes, and it may land in your spam folder.
          </p>
          <Button variant="ghost" size="sm" className="mt-5" onClick={() => setSent(false)}>
            Use a different address
          </Button>
        </div>
      </AuthShell>
    )
  }

  return (
    <AuthShell title="Forgot your password?" subtitle="We will email you a link to set a new one." footer={back}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-5" noValidate>
        {linkExpired && (
          <div role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-sm text-amber-900">
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>That email link has expired or was already used. Each link works once. Enter your email
              below for a new one, and open only the newest email.</span>
          </div>
        )}
        {offline && (
          <div role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-sm text-rose-800">
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>We could not reach the server. Check your internet connection and try again.</span>
          </div>
        )}
        <Input
          {...register('email')}
          type="email"
          label="Email address"
          icon={Mail}
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          inputMode="email"
          error={errors.email?.message}
        />
        <Button type="submit" fullWidth size="lg" loading={isSubmitting} loadingText="Sending…">
          Email me a link
        </Button>
      </form>
    </AuthShell>
  )
}
