# HecTerra web app

The website for farmers, operators and admins. The station and drone programs are
in a separate private repository. The server and payment setup is in
[supabase/README.md](supabase/README.md).

## Run it on your computer

You need Node 20.

1. `npm install`
2. Copy `.env.example` to `.env.local` and fill in the two Supabase values.
3. `npm run dev`, then open http://localhost:5173

Before you push: `npm run build` and `npm run lint`.

## Put it live

Netlify builds `main` with the settings in `netlify.toml`. In Netlify, set only
`VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. No secret key belongs there.

In Supabase, under Authentication > URL Configuration, allow
`https://hecterra.in/reset-password` and `https://www.hecterra.in/reset-password`.

Test on hecterra.in. The server refuses calls from Netlify preview addresses.

## Password-reset email (one-time setup in Supabase)

So that a mail app or virus scanner opening the link first cannot use it up,
the reset email should open our page, which uses the code only when the
person presses **Continue**.

1. Supabase → Authentication → URL Configuration: Site URL `https://hecterra.in`,
   and Redirect URLs include `https://hecterra.in/reset-password`.
2. Supabase → Authentication → Emails → **Reset Password**: replace the link in
   the message body with this one and save:

   ```html
   <a href="{{ .SiteURL }}/reset-password?token_hash={{ .TokenHash }}&type=recovery">Reset password</a>
   ```

A link that has expired or was already used opens the Forgot password page
with a clear message and a button to get a new one.

## Software updates of the drones and stations

**Admin, Software Updates** shows which version every drone and base station
runs, switches auto-update on or off per unit, and sends an update to one unit
at once. Needs the database migration `20261224_software_updates.sql` from the
station and drone repository; until then the page says so and nothing else
changes. How to make a release: `docs/OTA_UPDATES.md` in that repository.

## Test the whole flow

Use three browser windows (one normal, two private or other browsers), so that
the farmer, the operator and the admin can be signed in at the same time.

**Admin, `/admin/login`**

1. **Prices**: check the price per acre, price per litre and GST.
2. **Station Tanks**: check that the chemicals you will use are in a tank.
3. **Stations**: check the station's position, working hours and cover time.

**Farmer, `/login`**

4. **My Fields**, add a field. It must be close to a station: a station that
   serves 400 acres reaches about 700 m. For a field further away the farmer is
   told that we do not work there yet, and the admin gets a notification.

**Operator, `/operator/login`**

5. **Field Verify**: open the field. Press **Plan the path**, or choose
   **Upload my own files** and add the three `.waypoints` files. Then verify it.

**Farmer**

6. **Book Service**: choose the field, the chemicals, a time, then pay. In
   Razorpay test mode no real money moves.
7. **Bookings**: the paid amount is the same as the total on the last step.

**Operator**

8. **Jobs**: launch the booking.

**Station and drone**

9. Start the station and drone programs (see the other repository).

**Watch it**

10. Admin, **Stations**, then the live page of the station: water, chemicals,
    pumps, covers and the job.
11. Operator or admin, **Drones**: position, battery, tank and spraying.
12. **Dose Verification**: each dose, by pump steps and by weight.
