/**
 * POST /functions/v1/razorpay-webhook     [verify_jwt: false]
 *
 * Razorpay tells us a payment succeeded, even if the farmer closed the browser.
 * Razorpay has no login here; the proof is the HMAC of the raw body made with
 * RAZORPAY_WEBHOOK_SECRET. Events used: payment.captured and order.paid.
 *
 * Razorpay repeats a delivery until it gets a 2xx, and may send both events for
 * one payment. finalise_paid_booking() gives one booking however often it runs.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { json, serviceClient } from '../_shared/auth.ts'
import { finalisePaidBooking } from '../_shared/booking.ts'
import { signatureOk, webhookSecret } from '../_shared/razorpay.ts'

const supabase = serviceClient()

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod !== 'POST') return json(405, { detail: 'Method not allowed' })

  const secret = webhookSecret()
  if (!secret) {
    console.error('razorpay-webhook: RAZORPAY_WEBHOOK_SECRET is not set')
    return json(503, { detail: 'Webhook is not configured' })
  }
  const raw = event.body ?? ''
  if (!(await signatureOk(raw, event.headers['x-razorpay-signature'] ?? '', secret))) {
    return json(401, { detail: 'Invalid signature' })
  }

  let message: any
  try {
    message = JSON.parse(raw)
  } catch {
    return json(400, { detail: 'Invalid JSON' })
  }
  const payment = message?.payload?.payment?.entity
  if (!['payment.captured', 'order.paid'].includes(message?.event) || payment?.status !== 'captured') {
    return json(200, { ignored: true })
  }
  // A payment without an order, or in another currency, was not made by this site.
  if (!payment.order_id || payment.currency !== 'INR') return json(200, { ignored: true })

  const result = await finalisePaidBooking(supabase, payment.order_id, payment.id, Number(payment.amount), 'webhook')
  if (!result) return json(500, { detail: 'Please retry' })
  if (result.reason === 'unknown_order') console.warn(`payment ${payment.id} is for an unknown order ${payment.order_id}`)
  return json(200, { booked: result.ok, reason: result.reason ?? null })
}

serveNetlify(handler, { methods: 'POST' })
