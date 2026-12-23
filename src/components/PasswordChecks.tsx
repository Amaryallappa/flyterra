import { Check } from 'lucide-react'

/** Quick checks, shown live, so nobody is told "too short" only on submit. */
export function PasswordChecks({ value }: { value: string }) {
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
