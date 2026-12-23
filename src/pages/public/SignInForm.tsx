import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Eye, EyeOff, Lock, Mail, AlertCircle } from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuth } from '@/contexts/AuthContext'
import { apiErrorMsg } from '@/api/client'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Field'

const schema = z.object({
  email: z.string().min(1, 'Enter your email address').email('That does not look like an email address'),
  password: z.string().min(1, 'Enter your password'),
})

type Form = z.infer<typeof schema>

export type Role = 'Farmer' | 'Operator' | 'Admin'

/**
 * One sign-in form, used by all three portals.
 *
 * Errors are shown in the form as well as in a toast: a toast on a phone can be
 * missed or dismissed before it is read, and then the user is staring at a form
 * that simply did nothing.
 */
export function SignInForm({
  role, redirectTo, submitLabel = 'Sign in', emailLabel = 'Email address',
  emailPlaceholder, passwordLabel = 'Password', successMessage,
}: {
  role: Role
  redirectTo: string
  submitLabel?: string
  emailLabel?: string
  emailPlaceholder?: string
  passwordLabel?: string
  successMessage: string
}) {
  const navigate = useNavigate()
  const { login } = useAuth()
  const [showPwd, setShowPwd] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const { register, handleSubmit, formState: { errors, isSubmitting } } =
    useForm<Form>({ resolver: zodResolver(schema) })

  const onSubmit = async (data: Form) => {
    setFormError(null)
    try {
      await login(data.email.trim(), data.password, role)
      toast.success(successMessage)
      navigate(redirectTo, { replace: true })
    } catch (err) {
      const message = apiErrorMsg(err, 'We could not sign you in. Please check your details and try again.')
      setFormError(message)
      toast.error(message)
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-5" noValidate>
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
        {...register('email')}
        type="email"
        label={emailLabel}
        icon={Mail}
        placeholder={emailPlaceholder}
        autoComplete="email"
        autoCapitalize="none"
        spellCheck={false}
        inputMode="email"
        error={errors.email?.message}
      />

      <Input
        {...register('password')}
        type={showPwd ? 'text' : 'password'}
        label={passwordLabel}
        icon={Lock}
        placeholder="Your password"
        autoComplete="current-password"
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

      <div className="-mt-2 text-right">
        <Link to={`/forgot-password?from=${role.toLowerCase()}`}
          className="text-sm text-neutral-600 hover:text-neutral-900 hover:underline rounded">
          Forgot password?
        </Link>
      </div>

      <Button type="submit" fullWidth size="lg" loading={isSubmitting} loadingText="Signing in…">
        {submitLabel}
      </Button>
    </form>
  )
}
