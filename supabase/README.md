# HecTerra server (Supabase)

The web app reads the database directly, protected by row-level security.
Anything that needs more than that is an Edge Function in `functions/`. The
browser calls them at `https://<project>.supabase.co/functions/v1/<name>`.

| Function | Who may call it | What it does |
|---|---|---|
| `register`, `auth-register` | anyone | Create a farmer account |
| `auth-login` | anyone | Sign in (kept for older clients) |
| `booking-slots` | signed in, own fields | Free times for a job |
| `booking-create` | signed in, own fields | Price the job (service + chemicals + GST, from `quote_spray_job()`) and open a payment for that total |
| `booking-verify-payment` | signed in, own payment | Turn a finished payment into a booking |
| `razorpay-webhook` | Razorpay only (signed) | The same, if the browser was closed |
| `operator-actions`, `operations-launch` | operator, admin | Verify fields, confirm, launch, finish or stop jobs |
| `coverage-admin`, `admin-users`, `admin-assets` | admin | Coverage, accounts, stations and drones |

## Secrets

Set these in Supabase under **Edge Functions > Secrets**. Never put them in this
repository, in an `.env` file or in Netlify.

| Name | Value |
|---|---|
| `RAZORPAY_KEY_ID` | API key id from Razorpay |
| `RAZORPAY_KEY_SECRET` | API key secret, shown once when the key is made |
| `RAZORPAY_WEBHOOK_SECRET` | A long random text you choose, also entered in Razorpay |

Supabase provides `SUPABASE_URL` and the service key to every function itself.

Until the two API keys are set, test keys saved earlier in the database are used,
so test payments keep working. Live keys are only ever read from the secrets.

## Razorpay webhook

In Razorpay, open **Webhooks** and add:

- URL: `https://dxuxbmrkoflzbmpegkye.supabase.co/functions/v1/razorpay-webhook`
- Secret: the same text as `RAZORPAY_WEBHOOK_SECRET`
- Events: `payment.captured` and `order.paid`

Test mode and live mode each have their own keys and their own webhook. The admin
Settings page shows whether everything is in place.

A payment makes one booking, however often it is reported. If the slot was taken
in the meantime, the payment is kept in `booking_intents` with the status
`needs_attention`, and the admins and the farmer are notified.

## Deploy

```bash
supabase functions deploy --project-ref dxuxbmrkoflzbmpegkye
```

`config.toml` holds the sign-in setting of each function. A new site address must
be added to `functions/_shared/cors.ts` before the browser may call them from it.
