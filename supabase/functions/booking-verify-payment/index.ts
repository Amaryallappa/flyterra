/**
 * POST /functions/v1/booking-verify-payment
 *
 * The browser reports a finished Razorpay payment. The signature is checked, the
 * order is read back from Razorpay, and the booking is made from the quote the
 * server stored in `booking_intents`. Nothing in the body sets a price or a slot.
 *
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 * razorpay-webhook does the same job if the browser never gets here.
 */
import { serveNetlify, type NetlifyEvent } from '../_shared/netlify_shim.ts'
import { getCaller, isStaff, json, serviceClient } from '../_shared/auth.ts'
import { finalisePaidBooking } from '../_shared/booking.ts'
import { razorpayApi, razorpayKeys, signatureOk } from '../_shared/razorpay.ts'

const supabase = serviceClient()

export const handler = async (event: NetlifyEvent) => {
  if (event.httpMethod !== 'POST') return json(405, { detail: 'Method not allowed' })

  const caller = await getCaller(event.headers['authorization'])
  if (!caller) return json(401, { detail: 'Sign in to complete payment' })
  if (!caller.isActive) return json(403, { detail: 'Account is inactive' })

  let body: Record<string, unknown>
  try {
    body = JSON.parse(event.body ?? '{}')
  } catch {
    return json(400, { detail: 'Invalid JSON' })
  }
  const orderId = String(body.razorpay_order_id ?? '')
  const paymentId = String(body.razorpay_payment_id ?? '')
  const signature = String(body.razorpay_signature ?? '')
  if (!orderId || !paymentId || !signature) return json(422, { detail: 'Missing payment details' })

  const { data: intent } = await supabase
    .from('booking_intents').select('farmer_id, chemicals').eq('razorpay_order_id', orderId).maybeSingle()
  if (!intent || (!isStaff(caller) && intent.farmer_id !== caller.id)) {
    return json(403, { detail: 'This payment does not belong to your account.', reason: 'not_your_order' })
  }

  const keys = await razorpayKeys(supabase)
  if (!keys) return json(503, { detail: 'Online payment is not set up. Please contact support.', reason: 'payments_not_configured' })

  if (!(await signatureOk(`${orderId}|${paymentId}`, signature, keys.keySecret))) {
    return json(400, { detail: 'Invalid payment signature', reason: 'bad_signature' })
  }

  const order = await razorpayApi(keys, `orders/${encodeURIComponent(orderId)}`)
  if (!order || order.currency !== 'INR') {
    return json(502, { detail: 'We could not check the payment yet. Your booking will appear shortly.', reason: 'order_lookup_failed' })
  }
  if (order.status !== 'paid') {
    return json(409, { detail: 'Your payment is still being processed. Your booking will appear shortly.', reason: 'order_not_paid' })
  }

  const result = await finalisePaidBooking(supabase, orderId, paymentId, Number(order.amount_paid ?? order.amount), 'browser')
  if (!result) return json(500, { detail: 'Your payment arrived but saving the booking failed. We will retry automatically.', reason: 'try_again' })
  if (!result.ok) {
    return json(409, {
      detail: 'Your payment arrived, but this slot could not be booked. Our team has been told and will offer a new time or a refund.',
      reason: result.reason,
    })
  }
  return json(200, { message: 'Booking completed', booking_id: result.booking_id, chemicals_saved: intent.chemicals?.length > 0 })
}

serveNetlify(handler, { methods: 'POST, OPTIONS' })
