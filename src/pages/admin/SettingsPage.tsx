import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, CheckCircle2, CreditCard, Loader2, RotateCw } from 'lucide-react'
import { adminApi } from '@/api/admin'
import { apiErrorMsg } from '@/api/client'

const WEBHOOK_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/razorpay-webhook`

function StatusRow({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <li className="flex items-start gap-3 py-3">
      {ok
        ? <CheckCircle2 size={18} className="text-green-600 mt-0.5 shrink-0" aria-label="Ready" />
        : <AlertTriangle size={18} className="text-amber-600 mt-0.5 shrink-0" aria-label="Needs action" />}
      <div>
        <p className="text-sm font-medium text-gray-900">{label}</p>
        <p className="text-sm text-gray-500">{detail}</p>
      </div>
    </li>
  )
}

const code = 'font-mono text-xs bg-gray-100 px-1 py-0.5 rounded break-all'

export default function SettingsPage() {
  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['admin-payment-status'],
    queryFn: adminApi.getPaymentStatus,
  })

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Settings</h1>
        <p className="text-sm text-gray-500">Online payment setup.</p>
      </div>

      <div className="card space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-semibold text-gray-900 flex items-center gap-2">
            <CreditCard size={18} className="text-gray-500" /> Razorpay payments
          </h2>
          <button onClick={() => refetch()} disabled={isFetching} className="btn-secondary flex items-center gap-2 text-sm">
            <RotateCw size={14} className={isFetching ? 'animate-spin' : ''} /> Check again
          </button>
        </div>

        {isLoading && (
          <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 size={15} className="animate-spin" /> Checking…</p>
        )}
        {error && <p role="alert" className="text-sm text-red-600">{apiErrorMsg(error, 'Could not check the payment setup.')}</p>}

        {data && (
          <ul className="divide-y divide-gray-100">
            <StatusRow
              ok={data.configured && data.source === 'secrets'}
              label={data.configured ? 'Farmers can pay online' : 'Online payment is off'}
              detail={
                !data.configured ? 'Add both API keys to turn it on.'
                  : data.source === 'secrets' ? 'The API keys are set.'
                    : 'Using temporary test keys. Add your own keys before you take real payments.'
              }
            />
            {data.configured && (
              <StatusRow
                ok={data.mode === 'live'}
                label={data.mode === 'live' ? 'Live mode' : data.mode === 'test' ? 'Test mode' : 'Unknown key type'}
                detail={
                  data.mode === 'live' ? 'Farmers are charged real money.'
                    : data.mode === 'test' ? 'No real money moves.'
                      : 'The key ID should start with rzp_live_ or rzp_test_.'
                }
              />
            )}
            <StatusRow
              ok={data.webhook_configured}
              label={data.webhook_configured ? 'Payment webhook is set' : 'Payment webhook is not set'}
              detail={
                data.webhook_configured
                  ? 'A payment is booked even if the farmer closes the page.'
                  : 'If a farmer closes the page right after paying, the booking is not made.'
              }
            />
            {data.payments_needing_attention > 0 && (
              <StatusRow
                ok={false}
                label={`${data.payments_needing_attention} paid ${data.payments_needing_attention === 1 ? 'order needs' : 'orders need'} attention`}
                detail="The farmer paid, but the slot could not be booked. See Notifications for the payment ID."
              />
            )}
          </ul>
        )}
      </div>

      <div className="card space-y-3 text-sm text-gray-600">
        <h2 className="font-semibold text-gray-900">How to set or change the keys</h2>
        <p>Keys are kept in Supabase, not on this site, so nobody can read them here.</p>
        <ol className="list-decimal pl-5 space-y-2">
          <li>In Razorpay, open Account &amp; Settings, then API Keys, and generate a key.</li>
          <li>
            In Supabase, open Edge Functions, then Secrets, and add <span className={code}>RAZORPAY_KEY_ID</span> and{' '}
            <span className={code}>RAZORPAY_KEY_SECRET</span>.
          </li>
          <li>
            In Razorpay, open Webhooks and add <span className={code}>{WEBHOOK_URL}</span> with the events{' '}
            <span className={code}>payment.captured</span> and <span className={code}>order.paid</span>. Choose a long random secret.
          </li>
          <li>Add that same secret in Supabase as <span className={code}>RAZORPAY_WEBHOOK_SECRET</span>.</li>
          <li>Come back here and press Check again.</li>
        </ol>
      </div>
    </div>
  )
}
