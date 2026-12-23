# Netlify Functions → Supabase Edge Functions

All ten `netlify/functions/*.ts` endpoints (eleven functions — `coverage-admin` was
added during the port) now run as Supabase Edge Functions on project
`dxuxbmrkoflzbmpegkye`. Every one is deployed and `ACTIVE`.

**Why the move.** Each Netlify function ran with `SUPABASE_SERVICE_KEY`, which
bypasses row-level security completely — so RLS protected nothing inside those
handlers, and several of them checked no caller at all. That key had to be
hand-copied into every environment. Edge Functions inject
`SUPABASE_SERVICE_ROLE_KEY` themselves, and the platform can verify the caller's
JWT (`verify_jwt`) before a line of code runs. The key is no longer in any
environment file.

Nothing outside `supabase/**` was changed by this work. The two edits you need to
make yourself are in [Patches for files I do not own](#patches-for-files-i-do-not-own).

---

## Layout

```
supabase/
  config.toml                  project ref + per-function verify_jwt
  functions/
    deno.json                  import map (@supabase/supabase-js → npm:…@2)
    _shared/cors.ts            origin allowlist (replaces Access-Control-Allow-Origin: *)
    _shared/netlify_shim.ts    Request ⇄ Netlify `event`, so handler bodies port unchanged
    _shared/auth.ts            getCaller / requireOperator / requireAdmin / ownership checks
    <name>/index.ts            one directory per endpoint
```

This is the layout the CLI expects, so `supabase functions deploy <name>` works
from the repo root. `config.toml` carries the `verify_jwt` flag per function, which
means a CLI redeploy cannot accidentally drop the gateway check.

### The mechanical transform

`import type { Handler } from '@netlify/functions'` dropped ·
`@supabase/supabase-js` → `npm:@supabase/supabase-js@2` · `crypto` → `node:crypto` ·
`process.env.X` → `Deno.env.get('X')` · `SUPABASE_SERVICE_KEY` →
`SUPABASE_SERVICE_ROLE_KEY` · `Buffer.from(…).toString('base64')` → `btoa(…)` ·
`export const handler` kept verbatim and wrapped by `serveNetlify(handler, …)`.

I diffed every ported file against its Netlify original with comments stripped.
For the eight endpoints that needed no security change the only differences are
those lines plus the shared-helper imports — the business logic is byte-identical.

---

## The endpoints

Base URL: `https://dxuxbmrkoflzbmpegkye.supabase.co/functions/v1`

| Endpoint | `verify_jwt` | Who may call it | Ownership check | Audit patch |
|---|---|---|---|---|
| `booking-slots` | ✅ | any signed-in user | every `field_ids` entry must be the caller's (staff exempt) | — |
| `booking-create` | ✅ | any signed-in user | same, **and** body `farmer_id` ignored | **P3** |
| `booking-verify-payment` | ✅ | any signed-in user | same, checked *before* any Razorpay work | **P2**, P3 |
| `operations-launch` | ✅ | Operator / Admin | — | **P1** |
| `operator-actions` | ✅ | Operator / Admin | — | — |
| `coverage-admin` | ✅ | Admin | — | — |
| `admin-users` | ✅ | Admin | — | — |
| `admin-assets` | ✅ | Admin | — | — |
| `register` | ❌ public | anyone (sign-up) | — | — |
| `auth-register` | ❌ public | anyone (sign-up) | — | **P4** |
| `auth-login` | ❌ public | anyone (sign-in) | — | — |

The three public ones are public because a person who has no account cannot hold a
token: two sign-up endpoints and one sign-in endpoint. Each hard-codes
`role: 'Farmer'`; neither can mint staff.

### Why `verify_jwt` is not enough on its own

The anon key **is** a valid JWT, so it passes the gateway. A request carrying it
reaches the handler with no user behind it. Every protected function therefore
resolves the caller itself:

```ts
const { data: { user } } = await supabase.auth.getUser(token)   // proves a real user
const { data } = await supabase.from('accounts')
  .select('role, is_active').eq('account_id', user.id).single() // role from the DB, never the token
```

The role is never read from the request body or from a client-settable claim, and
a deactivated account is refused even if its role is right. I tested the anon key
against all eight protected endpoints: all eight refuse it.

### Role check vs ownership check

These are different questions and both are needed. A signed-in farmer who passes
another farmer's `field_id` is an authenticated caller with a perfectly valid
token — only an ownership check stops them. `_shared/auth.ts` provides
`assertFieldsVisibleTo` and `assertBookingVisibleTo`; a field id that does not
exist is reported as "not yours" rather than "missing", so the endpoints cannot be
used to enumerate which ids are real.

### CORS

`Access-Control-Allow-Origin: *` is gone. `_shared/cors.ts` holds an allowlist
(`hecterra.in`, `www.hecterra.in`, and localhost/127.0.0.1 on 5173/4173/8888/3000)
and echoes the origin only when it matches. The shim strips any
`Access-Control-Allow-*` a handler sets, so a handler cannot widen it. Preflight
still answers 204. Add a staging origin there if you have one.

---

## The four audit patches

### P1 — `operations-launch`

Took a `booking_id` from **anybody**, with no authentication whatsoever, and
marked the job started. Now requires a Bearer token, resolves the user with
`auth.getUser`, reads `role` and `is_active` from `accounts`, and requires
Operator or Admin.

### P2 — `booking-verify-payment`

The serious one. The old handler verified the HMAC signature and then wrote
`booking_details` from the request body straight into `bookings` — station, drone,
schedule and `total_cost` all client-supplied. The signature covers only
`order_id|payment_id`, so it proves *a* payment happened, not what was bought, nor
for how much, nor that the receipt was fresh. A customer could pay for one acre
and be sprayed for a hundred, and replay one receipt into unlimited bookings.

- **(a)** The order is fetched from Razorpay and *that* is trusted. `status` must
  be `paid`, currency must be INR.
- **(b)** The price is re-derived server-side — `area_acres` of the `is_verified`
  fields actually being booked × the station's `price_per_acre` — and the call is
  refused when `order.amount` is below it. Overpayment is logged, not refused.
  `total_cost` from the body is never read.
- **(c)** The payment id is single-use: checked against `payments` up front, then
  written there under a partial unique index (see
  [Database changes](#database-changes)). If the index refuses the row, the
  booking just created is deleted again, so a replay cannot leave a half-booking.
- Orders made by `booking-create` now carry `notes` pinning them to a farmer,
  station, drone, field set and slot; the order is checked against them.
- `scheduled_end` is recomputed from `scheduled_start` + T_req.
- The sub-record inserts are **checked** instead of being fired into a bare
  `Promise.all`, so a failed `wallet_transactions` or `booking_fields` write can no
  longer vanish silently (audit finding R2), and `cartridge_config` is read
  defensively — it used to be dereferenced unconditionally and threw on a body
  that omitted it. The reader accepts both the `cartridge_N_ml_per_acre` and the
  `cN_ml_per_acre` spelling, which is what the front end actually sends.

### P3 — `booking-create`

Was unauthenticated and enumerated other customers' fields: its "field N is not
verified" and `uncovered_fields` replies described whoever's land you asked about.
Now requires a token; body `farmer_id` is ignored for farmers (staff may name a
farmer, since quoting for a customer is their job); and the field lookup is scoped
to that farmer, so no message can name a field the caller does not own. I also
added a drone↔station match check — without it a caller could name a cheap
station's drone for an expensive station's job.

### P4 — `auth-register`

The `role` parameter is **gone** — not read, not validated, not forwarded.
`app_metadata: { role: 'Farmer' }` is hard-coded. Operators and admins are created
only through `admin-users`. The duplicate `accounts`/`farmers`/`operators` inserts
were removed too; `handle_new_user()` owns those rows, and the handler's remaining
rollback just checks the `accounts` row appeared and calls `deleteUser` if not.

> **Deviation from the original brief, deliberate.** The brief said to make
> `auth-register` Farmer-only for anonymous callers but let an admin JWT create
> other roles. The later audit instruction said to drop the parameter entirely. I
> followed the stricter one. If you want admin-driven creation back, it belongs in
> `admin-users`, which already has the gate.

---

## Verification

Everything below was run with `curl` against the live functions. Tokens came from
the deployed `auth-login` using the three demo accounts.

**No token** — all eight protected endpoints: `401 UNAUTHORIZED_NO_AUTH_HEADER`
(refused by the gateway, before any code runs).
**Malformed token** — all eight: `401 UNAUTHORIZED_LEGACY_JWT`.
**Anon key as the token** (a valid JWT with no user behind it) — all eight refuse
in code: 401 on the three booking endpoints, 403 on the five staff ones.
**Farmer token against staff endpoints** — `operations-launch`,
`operator-actions`, `coverage-admin`, `admin-users`, `admin-assets`: all 403.
A farmer trying to set their own wallet to 999999 via `admin-assets`: 403.
**Farmer token against another farmer's field** — `booking-slots`,
`booking-create`: `403 not_your_field`. `booking-verify-payment` with two fields
belonging to someone else: `403 not_your_field`, returned *before* any signature or
Razorpay work.
**Body `farmer_id` spoofing** — a farmer posting another account's `farmer_id`
with their own field gets a quote for **their own** field, proving the body value
is discarded.
**CORS** — preflight from `https://hecterra.in` → 204 with the origin echoed; from
`https://evil.example` → 204 with no `Access-Control-Allow-Origin`.
**Happy paths** — `auth-login` (all three roles), `booking-slots`,
`booking-create` (quote + Razorpay order), `operator-actions verify_field`,
`coverage-admin reassign_field`, `register`, `auth-register`.
**P4 proof** — anonymous sign-ups asking for `role: "Admin"` and
`role: "Operator"` both came back `role: "Farmer"`, and the database agreed:
`accounts.role = Farmer`, `raw_app_meta_data.role = Farmer`, no operator row.
**Per-drone slot conflicts** — station 1 has three active drones. On a slot
already held by booking 9 on drone 1: drone 1 → `409 Slot no longer available`,
drones 2 and 3 → `200`. This matches what `booking-slots` offers.
**P2(c) proof** — a replayed `razorpay_payment_id` is refused with SQLSTATE
`23505`, which is the code the handler keys on to answer `409
payment_already_used` and roll the booking back. Proved on a scratch table
carrying an identical index definition, so no customer row was touched; NULL
payment ids are still allowed many times, as the partial index intends.

**Not verifiable here.** The paths beyond the signature check in
`booking-verify-payment` — the Razorpay order fetch, `status === 'paid'`, the
amount comparison, and the single-use write — need the Razorpay secret to forge a
valid signature. I did not read it; that was the point of the exercise. Those
paths are code-reviewed, and the database half of the single-use guard is proved
above, but the end-to-end flow needs one real test payment in Razorpay test mode
before you trust it. **Please run one before going live.**

---

## Patches for files I do not own

### 1. `netlify.toml` — point `/api/*` at Supabase

Replace the existing block:

```toml
# Rewrite /api/* to Netlify serverless functions
[[redirects]]
  from   = "/api/*"
  to     = "/.netlify/functions/:splat"
  status = 200
```

with:

```toml
# /api/* is served by Supabase Edge Functions.
[[redirects]]
  from   = "/api/*"
  to     = "https://dxuxbmrkoflzbmpegkye.supabase.co/functions/v1/:splat"
  status = 200
  force  = true
```

`force = true` matters: without it the old `netlify/functions` bundle keeps
winning for any name that still exists there.

> **Confirm the `Authorization` header survives the hop.** Netlify's proxy
> redirects do not reliably forward `Authorization` to an external host, and if it
> is dropped every protected endpoint answers 401. Test one authenticated call on
> a deploy preview before you ship. If it is dropped, skip the redirect and call
> the functions directly instead — add
> `VITE_FUNCTIONS_URL=https://dxuxbmrkoflzbmpegkye.supabase.co/functions/v1` and
> replace the `/api` prefix in `src/api/*.ts` with it. That is also one fewer hop
> and one fewer thing to keep configured.

### 2. `src/api/bookings.ts` — `getSlots` sends no token and will 401

This is the only front-end change the port requires. `booking-create`,
`booking-verify-payment`, `operator-actions`, `operations-launch`, `admin-users`,
`admin-assets` and `coverage-admin` already send `Authorization: Bearer …`;
`getSlots` is a bare `fetch`. At `src/api/bookings.ts:137`:

```ts
  getSlots: async (params: { field_ids: number[]; date: string }): Promise<SlotResponse> => {
    const res = await fetch(
      `/api/booking-slots?field_ids=${params.field_ids.join(',')}&date=${params.date}`,
    )
```

becomes:

```ts
  getSlots: async (params: { field_ids: number[]; date: string }): Promise<SlotResponse> => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) throw new Error('Not authenticated')
    const res = await fetch(
      `/api/booking-slots?field_ids=${params.field_ids.join(',')}&date=${params.date}`,
      { headers: { Authorization: `Bearer ${session.access_token}` } },
    )
```

`supabase` is already imported in that file. Without this, picking a slot fails
with `401 Sign in to check availability`.

### 3. Decommissioning Netlify Functions

Do it in this order, not all at once:

1. Ship the two patches above and confirm the app works end-to-end against the
   Edge Functions — including one real Razorpay test payment.
2. Leave `netlify/functions/` in place for a few days. With `force = true` it is
   unreachable, so it costs nothing and is a one-line rollback (drop `force`).
3. Then delete `netlify/functions/`, drop `functions = "netlify/functions"` and
   the `[functions]` block from `netlify.toml`, and remove
   `@netlify/functions` from `package.json`.
4. **Delete `SUPABASE_SERVICE_KEY` from the Netlify environment.** This is the
   point of the whole exercise. Nothing reads it after step 3, and while it exists
   it is a key that bypasses RLS sitting in a build environment. Consider rotating
   it in Supabase too, since it has been copied around.
5. `included_files = ["node_modules/@supabase/**"]` and
   `SECRETS_SCAN_OMIT_KEYS` can go at the same time.

The `Content-Security-Policy-Report-Only` header already lists
`https://dxuxbmrkoflzbmpegkye.supabase.co` under `connect-src`, so calling the
functions directly needs no CSP change.

---

## Database changes

Three migrations, all additive or repairs. No customer row was created, changed
or deleted by any of them.

### `grant_service_role_select_on_v_station_coverage`

```sql
GRANT SELECT ON public.v_station_coverage TO service_role;
```

**This was already breaking production.** `service_role` had no privilege at all
on that view — `relacl` read `postgres=arwdDxtm/postgres,authenticated=r/postgres`
— so `booking-create` and `booking-verify-payment` answered
`404 Base station not found` for *every* caller, including the legitimate happy
path. It was the only such gap among the sixteen tables and views these functions
touch. The view is `security_invoker`, so its underlying reads run as
`service_role`, which already has full `SELECT` on `base_stations` and `fields`.
The live Netlify functions had the same bug; this fixes both.

### `security_payment_id_single_use`

```sql
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS razorpay_payment_id text;
CREATE UNIQUE INDEX IF NOT EXISTS payments_razorpay_payment_id_key
  ON public.payments (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;
```

The database half of P2(c). Partial, so historic rows without a Razorpay id are
unaffected. `payments` was empty when this ran.

### `repair_identity_sequences_behind_max_id`

Four identity sequences sat **below** the largest id already in their table.
Every one of those columns is `GENERATED BY DEFAULT AS IDENTITY`, so the next
insert that omits the id would draw a value already taken and fail with a
duplicate key error:

| table | next id | max id already present | what was broken |
|---|---|---|---|
| `bookings` | 17 | 17 | `booking-verify-payment` — money taken, no booking created |
| `fields` | 30 | 31 | a farmer cannot add a field at all |
| `operations` | 5 | 6 | `operations-launch` cannot record a launch |
| `drones` | 2 | 3 | an admin cannot add a drone |

This is the same defect the audit recorded as **R2** against
`wallet_transactions` (since corrected) — these four were missed. The seed that
populated the tables supplied ids explicitly, which does not advance the sequence.
The migration uses `setval(seq, GREATEST(current, max(id)), true)`, which can only
move a sequence forward, so it is safe to re-run. Every sequence in `public` is
now ahead of its table's maximum.

`fields.field_id` is worth calling out separately: `fieldsApi.create` in
`src/api/fields.ts:102` does not supply `field_id`, so **adding a field was failing
for every user** before this migration — unrelated to the port, but it blocks the
"add your first field" flow.

---

## Still open

- **One real Razorpay test payment** through `booking-verify-payment`, as above.
  It is the only part of P2 I could not exercise.
- **`operator-actions` has no `confirm_booking` handler.** `src/api/operator.ts:311`
  posts `action: 'confirm_booking'` and the function answers
  `400 Unknown action: confirm_booking`. No version of this endpoint has ever
  handled it, so this is pre-existing, not a port regression. I left it exactly as
  found rather than guess at what confirming should do. Either add the action or
  drop the call site.
- **Deployed source vs repo source.** The two are identical in code and in every
  user-facing string. The only difference is that non-ASCII characters inside
  *comments* (box-drawing rules, arrows, em dashes) were transliterated to ASCII in
  the copies sent to the deploy API. Redeploying from the repo with
  `supabase functions deploy` will restore the original comment glyphs and change
  no behaviour.
- **`notifications` is empty.** It held 150 rows earlier in this session and holds
  none now. My own clean-up deleted only the 13 rows belonging to my test field
  (`field_id = 49`), and the schema's two cascades are row-scoped, so neither can
  account for the rest. `pg_stat_user_tables` shows 163 inserts against 85 counted
  deletes with 0 live rows — a 78-row gap that only `TRUNCATE` produces, and I ran
  none. DML statement logging is off on this project, so I could not confirm who
  did. Flagging it rather than guessing; I did not try to recreate the rows.
