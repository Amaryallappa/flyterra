import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { AlertCircle, CheckCircle2, Eye, EyeOff, Lock } from 'lucide-react'
import { supabase } from '@/api/supabase'
import { authApi } from '@/api/auth'
import { apiErrorMsg } from '@/api/client'
import { AuthShell } from './AuthShell'
import { PageLoader } from '@/components/ui'
import { PasswordChecks } from '@/components/PasswordChecks'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Field'

const schema = z.object({
  password: z.string().min(8, 'Use at least 8 characters'),
  confirm: z.string().min(1, 'Type your password again'),
}).refine((d) => d.password === d.confirm, {
  message: 'The two passwords do not match',
  path: ['confirm'],
})
type Form = z.infer<typeof schema>

/**
 * What the emailed link carried. Read once while the app starts, because the
 * Supabase client signs the visitor in from it and then clears it from the
 * address bar.
 */
const linkToken = (() => {
  const hash = new URLSearchParams(window.location.hash.slice(1))
  return hash.get('type') === 'recovery' ? hash.get('access_token') : null
})()

/**
 * The scanner-safe link: the email points at this page with
 * `?token_hash=…&type=recovery` and nothing is spent until the person presses
 * Continue here. (A plain link is spent by whatever opens it first, and some
 * mail apps and virus scanners open every link to check it.)
 */
const linkHash = (() => {
  const q = new URLSearchParams(window.location.search)
  return q.get('type') === 'recovery' ? q.get('token_hash') : null
})()

/** Remembers whose reset is in progress, so a page refresh does not lose it. */
const RESET_FOR = 'password_reset_for'

const SIGN_IN = { Farmer: '/login', Operator: '/operator/login', Admin: '/admin/login' } as const

type Stage = 'checking' | 'confirm' | 'bad-link' | 'ready' | 'done'

export default function ResetPasswordPage() {
  const [stage, setStage] = useState<Stage>('checking')
  const [signIn, setSignIn] = useState<string>(SIGN_IN.Farmer)
  const [showPwd, setShowPwd] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const { register, handleSubmit, watch, formState: { errors, isSubmitting } } =
    useForm<Form>({ resolver: zodResolver(schema), mode: 'onBlur' })

  const [verifying, setVerifying] = useState(false)

  useEffect(() => {
    let live = true
    if (linkHash) { setStage('confirm'); return }
    // Being signed in is not enough. The session has to be the one this link
    // opened, or a stale link opened on a shared phone would change the password
    // of whoever happened to be signed in there.
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!live) return
      const fromLink = !!session && !!linkToken && session.access_token === linkToken
      const resumed = !!session && sessionStorage.getItem(RESET_FOR) === session.user.id
      if (fromLink) sessionStorage.setItem(RESET_FOR, session.user.id)
      setStage(fromLink || resumed ? 'ready' : 'bad-link')
    }, () => { if (live) setStage('bad-link') })
    return () => { live = false }
  }, [])

  const useLink = async () => {
    if (!linkHash) return
    setVerifying(true)
    setFormError(null)
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: linkHash, type: 'recovery' })
    setVerifying(false)
    window.history.replaceState(null, '', '/reset-password')   // never reuse it
    if (error || !data.session) { setStage('bad-link'); return }
    sessionStorage.setItem(RESET_FOR, data.session.user.id)
    setStage('ready')
  }

  const onSubmit = async ({ password }: Form) => {
    setFormError(null)
    const { error } = await supabase.auth.updateUser({ password })
    if (error) {
      setFormError(apiErrorMsg(error, 'We could not save your new password. Please try again.'))
      return
    }
    sessionStorage.removeItem(RESET_FOR)
    const profile = await authApi.me().catch(() => null)
    if (profile) setSignIn(SIGN_IN[profile.role])
    // Everywhere, not just here: a reset is often because someone else got in.
    await supabase.auth.signOut({ scope: 'global' })
    setStage('done')
  }

  if (stage === 'checking') return <PageLoader />

  if (stage === 'confirm') {
    return (
      <AuthShell title="Reset your password"
        subtitle="Press Continue to choose a new password for your HecTerra account.">
        <Button type="button" className="w-full justify-center" loading={verifying} onClick={useLink}>
          Continue
        </Button>
      </AuthShell>
    )
  }

  if (stage === 'bad-link') {
    return (
      <AuthShell title="This link no longer works"
        subtitle="Reset links can be used once and expire after a short time.">
        <Link to="/forgot-password" className="btn-primary w-full justify-center">Email me a new link</Link>
      </AuthShell>
    )
  }

  if (stage === 'done') {
    return (
      <AuthShell title="Your password is changed"
        subtitle="We signed you out on every device. Sign in with the new password.">
        <CheckCircle2 size={32} className="mx-auto text-emerald-600 mb-5" aria-hidden />
        <Link to={signIn} className="btn-primary w-full justify-center">Sign in</Link>
      </AuthShell>
    )
  }

  return (
    <AuthShell title="Set a new password">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-5" noValidate>
        {formError && (
          <div role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-sm text-rose-800">
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>{formError}</span>
          </div>
        )}
        <div>
          <Input
            {...register('password')}
            type={showPwd ? 'text' : 'password'}
            label="New password"
            icon={Lock}
            autoComplete="new-password"
            error={errors.password?.message}
            trailing={
              <button type="button" onClick={() => setShowPwd((v) => !v)}
                aria-label={showPwd ? 'Hide password' : 'Show password'} aria-pressed={showPwd}
                className="p-1 rounded text-neutral-500 hover:text-neutral-800 transition-colors">
                {showPwd ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
              </button>
            }
          />
          <PasswordChecks value={watch('password') ?? ''} />
        </div>
        <Input
          {...register('confirm')}
          type={showPwd ? 'text' : 'password'}
          label="Type it again"
          icon={Lock}
          autoComplete="new-password"
          error={errors.confirm?.message}
        />
        <Button type="submit" fullWidth size="lg" loading={isSubmitting} loadingText="Saving…">
          Save new password
        </Button>
      </form>
    </AuthShell>
  )
}
