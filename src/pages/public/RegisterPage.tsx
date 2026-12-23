import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Eye, EyeOff, Mail, Phone, User, AlertCircle, Check } from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuth } from '@/contexts/AuthContext'
import { apiErrorMsg } from '@/api/client'
import { formatMobileNumber, MOBILE_REGEX } from '@/utils/format'
import { AuthShell } from './AuthShell'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Field'

const schema = z.object({
  full_name: z.string().trim().min(2, 'Enter your full name'),
  mobile_number: z.string().regex(MOBILE_REGEX, 'Enter a 10-digit mobile number'),
  email: z.string().min(1, 'Enter your email address').email('That does not look like an email address'),
  password: z.string().min(8, 'Use at least 8 characters'),
  confirm: z.string().min(1, 'Type your password again'),
}).refine((d) => d.password === d.confirm, {
  message: 'The two passwords do not match',
  path: ['confirm'],
})

type Form = z.infer<typeof schema>

/** Four quick checks, shown live, so nobody is told "too short" only on submit. */
function PasswordChecks({ value }: { value: string }) {
  const rules = [
    { label: 'At least 8 characters', ok: value.length >= 8 },
    { label: 'A letter', ok: /[a-zA-Z]/.test(value) },
    { label: 'A number', ok: /\d/.test(value) },
  ]
  if (!value) return null
  return (
    <ul className="mt-2 space-y-1">
      {rules.map((r) => (
        <li
          key={r.label}
          className={`flex items-center gap-1.5 text-xs ${r.ok ? 'text-emerald-700' : 'text-neutral-600'}`}
        >
          <Check size={12} aria-hidden className={r.ok ? 'opacity-100' : 'opacity-30'} />
          {r.label}
        </li>
      ))}
    </ul>
  )
}

export default function RegisterPage() {
  const navigate = useNavigate()
  const { login } = useAuth()
  const [showPwd, setShowPwd] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const { register, handleSubmit, setValue, watch, formState: { errors, isSubmitting } } =
    useForm<Form>({ resolver: zodResolver(schema), mode: 'onBlur' })

  const password = watch('password') ?? ''

  const handleMobileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setValue('mobile_number', formatMobileNumber(e.target.value), { shouldValidate: true })
  }

  const onSubmit = async (data: Form) => {
    setFormError(null)
    try {
      const res = await fetch('/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: data.email.trim(),
          password: data.password,
          full_name: data.full_name.trim(),
          mobile_number: data.mobile_number,
        }),
      })

      // A non-JSON body here means the function did not run at all (a 404 from
      // the dev server, or a Netlify build problem). Say that, rather than
      // throwing an unreadable JSON parse error at the user.
      let result: Record<string, unknown> = {}
      try {
        result = await res.json()
      } catch {
        if (!res.ok) throw new Error('Registration is unavailable right now. Please try again shortly.')
      }

      if (!res.ok) {
        throw new Error(
          (result.details as string) || (result.error as string) ||
          'We could not create your account. Please check your details and try again.',
        )
      }

      toast.success('Account created')
      await login(data.email.trim(), data.password, 'Farmer')
      navigate('/farmer', { replace: true })
    } catch (err) {
      const message = apiErrorMsg(err, 'We could not create your account. Please try again.')
      setFormError(message)
      toast.error(message)
    }
  }

  return (
    <AuthShell
      title="Create your farmer account"
      subtitle="Takes under a minute. You can draw your first field straight after."
      footer={
        <p className="text-center text-sm text-neutral-600">
          Already have an account?{' '}
          <Link to="/login" className="text-neutral-900 font-semibold hover:underline rounded">
            Sign in
          </Link>
        </p>
      }
    >
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
        {formError && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-sm text-rose-800"
          >
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
            <span>{formError}</span>
          </div>
        )}

        <Input
          {...register('full_name')}
          label="Full name"
          icon={User}
          placeholder="Ramesh Kumar"
          autoComplete="name"
          required
          error={errors.full_name?.message}
        />

        <Input
          {...register('mobile_number')}
          onChange={handleMobileChange}
          label="Mobile number"
          icon={Phone}
          placeholder="9876543210"
          inputMode="numeric"
          autoComplete="tel-national"
          maxLength={10}
          required
          hint="10 digits, no country code."
          error={errors.mobile_number?.message}
        />

        <Input
          {...register('email')}
          type="email"
          label="Email address"
          icon={Mail}
          placeholder="ramesh@example.com"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          inputMode="email"
          required
          error={errors.email?.message}
        />

        <div>
          <Input
            {...register('password')}
            type={showPwd ? 'text' : 'password'}
            label="Password"
            autoComplete="new-password"
            required
            error={errors.password?.message}
            trailing={
              <button
                type="button"
                onClick={() => setShowPwd((v) => !v)}
                aria-label={showPwd ? 'Hide password' : 'Show password'}
                aria-pressed={showPwd}
                className="p-1 rounded text-neutral-500 hover:text-neutral-800 transition-colors"
              >
                {showPwd ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
              </button>
            }
          />
          <PasswordChecks value={password} />
        </div>

        <Input
          {...register('confirm')}
          type={showPwd ? 'text' : 'password'}
          label="Confirm password"
          autoComplete="new-password"
          required
          error={errors.confirm?.message}
        />

        <Button type="submit" fullWidth size="lg" loading={isSubmitting} loadingText="Creating your account…">
          Create account
        </Button>

        <p className="text-xs text-neutral-600 text-center pt-1">
          We only use your mobile number to reach you about your sprays.
        </p>
      </form>
    </AuthShell>
  )
}
