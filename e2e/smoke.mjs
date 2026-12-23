/* Browser smoke test: signs in as each role and opens every page.
 * It changes no data. It fails when a page crashes, shows an error, sends a
 * signed-in user back to a login page, or a role reaches a page it must not.
 *
 *   E2E_BASE_URL=http://localhost:4173 \
 *   E2E_FARMER_EMAIL=… E2E_FARMER_PASSWORD=… \
 *   E2E_OPERATOR_EMAIL=… E2E_OPERATOR_PASSWORD=… \
 *   E2E_ADMIN_EMAIL=… E2E_ADMIN_PASSWORD=… \
 *   node e2e/smoke.mjs
 *
 * Use test accounts only. A role whose login is not set is skipped (and said so).
 */
import { chromium } from 'playwright'
import fs from 'node:fs'

const BASE = (process.env.E2E_BASE_URL || 'http://localhost:4173').replace(/\/$/, '')
const SHOTS = process.env.E2E_SHOTS || 'e2e-shots'
fs.mkdirSync(SHOTS, { recursive: true })

const ROLES = {
  Farmer:   { login: '/login',          pages: ['/farmer', '/farmer/fields', '/farmer/fields/new', '/farmer/book', '/farmer/bookings', '/farmer/profile'] },
  Operator: { login: '/operator/login', pages: ['/operator', '/operator/fields', '/operator/jobs', '/operator/drones'] },
  Admin:    { login: '/admin/login',    pages: ['/admin', '/admin/media', '/admin/stations', '/admin/coverage', '/admin/notifications',
    '/admin/drones', '/admin/batteries', '/admin/operators', '/admin/users', '/admin/bookings', '/admin/farmers', '/admin/chemicals',
    '/admin/prices', '/admin/tanks', '/admin/verification', '/admin/drone-rules', '/admin/settings', '/farmer', '/operator'] },
}
// pages each role must NOT open
const FORBIDDEN = { Farmer: ['/admin', '/operator'], Operator: ['/admin'] }
const PUBLIC = ['/', '/login', '/register', '/forgot-password', '/operator/login', '/admin/login', '/reset-password']
const ERROR_TEXT = /something went wrong|failed to load|could not load|unexpected error/i

const results = []
const record = (name, ok, note = '') => { results.push({ name, ok, note }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  — ' + note : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const slug = (s) => s.replace(/[^a-z0-9]+/gi, '_')

const browser = await chromium.launch(process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {})

async function newPage() {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, timezoneId: 'Asia/Kolkata' })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 160)))
  page.setDefaultTimeout(20000)
  return { ctx, page, errors }
}

async function open(page, errors, name, path) {
  errors.length = 0
  try {
    await page.goto(BASE + path)
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
    await sleep(1200)
    const text = await page.locator('body').innerText()
    if (errors.length) throw new Error('page crashed: ' + errors[0])
    if (ERROR_TEXT.test(text)) throw new Error('page shows an error: ' + text.match(new RegExp('.{0,60}' + ERROR_TEXT.source + '.{0,40}', 'i'))?.[0])
    if (text.trim().length < 20) throw new Error('page is empty')
    return page
  } catch (e) {
    await page.screenshot({ path: `${SHOTS}/${slug(name)}.png` }).catch(() => {})
    throw e
  }
}

// public pages
{
  const { ctx, page, errors } = await newPage()
  for (const p of PUBLIC) {
    try { await open(page, errors, 'public ' + p, p); record('public ' + p, true) } catch (e) { record('public ' + p, false, e.message) }
  }
  // a wrong password must be refused with a message
  try {
    await page.goto(BASE + '/login')
    await page.locator('input[type=email]').fill('nobody@example.invalid')
    await page.locator('input[type=password]').fill('Wrong-password-1')
    await page.locator('button[type=submit]').click()
    await page.locator('[role=alert]').first().waitFor({ timeout: 15000 })
    record('wrong password is refused with a message', /login/.test(page.url()))
  } catch (e) { record('wrong password is refused with a message', false, e.message.split('\n')[0]) }
  await ctx.close()
}

for (const [role, cfg] of Object.entries(ROLES)) {
  const email = process.env[`E2E_${role.toUpperCase()}_EMAIL`]
  const password = process.env[`E2E_${role.toUpperCase()}_PASSWORD`]
  if (!email || !password) { console.log(`SKIP  ${role}: no E2E_${role.toUpperCase()}_EMAIL / _PASSWORD set`); continue }
  const { ctx, page, errors } = await newPage()
  try {
    await page.goto(BASE + cfg.login)
    await page.locator('input[type=email]').fill(email)
    await page.locator('input[type=password]').first().fill(password)
    await page.locator('button[type=submit]').click()
    await page.waitForURL((u) => !/login/.test(u.pathname), { timeout: 25000 })
    record(`${role} signs in`, true)
  } catch (e) {
    record(`${role} signs in`, false, e.message.split('\n')[0]); await ctx.close(); continue
  }
  for (const p of cfg.pages) {
    const name = `${role} ${p}`
    try {
      await open(page, errors, name, p)
      if (/login/.test(new URL(page.url()).pathname)) throw new Error('sent back to a login page')
      record(name, true)
    } catch (e) { record(name, false, e.message.split('\n')[0]) }
  }
  for (const p of FORBIDDEN[role] ?? []) {
    await page.goto(BASE + p); await sleep(2500)
    const at = new URL(page.url()).pathname
    const ok = !(at === p || at.startsWith(p + '/'))
    record(`${role} is kept out of ${p}`, ok, ok ? 'sent to ' + at : 'it opened!')
  }
  await ctx.close()
}

await browser.close()
const failed = results.filter((r) => !r.ok)
fs.writeFileSync(`${SHOTS}/results.json`, JSON.stringify(results, null, 1))
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`)
process.exit(failed.length ? 1 : 0)
