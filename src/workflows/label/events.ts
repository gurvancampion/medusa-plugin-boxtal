/**
 * Boxtal's webhook events, received by `POST /hooks/boxtal`. One path for
 * every event type:
 *
 * 1. The signature over the raw bytes, then the event's shape. Refused
 *    before anything is read from the database.
 * 2. The fulfilment the event names (`shipmentExternalId`, its Medusa id):
 *    it must exist, be a Boxtal fulfilment, and belong to an order. Refused
 *    otherwise, with nothing written.
 * 3. The order's lock (`boxtal:label:<order id>`) and the shipping-order
 *    id's lock, waited for one second at most (`tryUnderOrderLock`): a purchase in flight holds the order's lock, and Boxtal's
 *    two seconds must hold.
 *    Busy: a retryable 503 (Boxtal retries after a minute), nothing written;
 *    the purchase's own outcome leaves a label that the scheduled job reads
 *    back anyway.
 * 4. Under the lock, read-merge-write: a known event id is a no-op; a type
 *    with no handler is recorded and ignored; otherwise the event is bound
 *    (`bindEvent`) and either applied by its handler, recorded as a pending
 *    read-back (a purchase whose outcome is not saved yet), or set aside.
 *
 * 5. After the answer (`followUp`): a pending read-back from Boxtal, and the
 *    native label, shipment and delivery the event made due (`native.ts`).
 *    Medusa's workflows take time and Medusa's own locks: they never run
 *    while Boxtal waits. What is due is derived from the saved data and
 *    Medusa's records, so a crash between the answer and the follow-up is
 *    caught up by the scheduled job.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalEventOutcome, BoxtalFulfillmentData, BoxtalSetAsideReason, BoxtalWebhookEvent, ValidatedBoxtalOptions } from '../../boxtal'
import type { FulfillmentRecord } from './records'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import {
  afterRefresh,
  BOXTAL_PROVIDER_ID,
  hasSeenEvent,
  mergeDocuments,
  mergeTracking,
  parseBoxtalEvent,
  recordEvent,
  requestRefresh,
  scheduleTrackingReadBack,
  setAside,
  verifyBoxtalSignature,
} from '../../boxtal'
import { bindingProven, proven } from './bindings'
import { nativeWork } from './native'
import { boxtalFulfillmentOf, boxtalModule, findFulfillmentWithOrder, loadOrder, tryUnderOrderLock, writeData } from './records'

/** How long the webhook waits for the order's lock, in milliseconds: well inside Boxtal's two seconds. */
export const WEBHOOK_LOCK_WAIT_MS = 1000

export interface BoxtalEventHandlerInput {
  container: MedusaContainer
  /** The fulfilment's data as stored now, read under the lock. */
  data: BoxtalFulfillmentData
  event: BoxtalWebhookEvent
  fulfillment: FulfillmentRecord
  orderId: string
  options: ValidatedBoxtalOptions
  /** ISO time of the reception. */
  at: string
}

/**
 * Applies a bound event: returns the fulfilment's next data (the caller
 * records the event and writes it). Runs under the order's lock while Boxtal
 * waits: it computes data only and calls nothing slow (the native label,
 * shipment and delivery follow after the answer, see `followUp`). It must be
 * replay-safe: applying the same facts twice, or older facts after newer
 * ones, changes nothing.
 */
export type BoxtalEventHandler = (input: BoxtalEventHandlerInput) => Promise<{ data: BoxtalFulfillmentData, outcome?: BoxtalEventOutcome }>

/** `DOCUMENT_CREATED`: the documents are ready at Boxtal. Recorded without their links; nothing is downloaded. */
const applyDocumentCreated: BoxtalEventHandler = async ({ data, event, options, at }) => {
  const documents = mergeDocuments(data.documents, event.documents ?? [], 'event', at, options.labelType)
  return {
    data: {
      ...data,
      documents,
      // The label's wait is over; the tracking is read back later only if no event brings it.
      ...(documents.label_ready ? { refresh: scheduleTrackingReadBack(afterRefresh(data.refresh, { done: true }, new Date(at)), new Date(at), false) } : {}),
    },
  }
}

/**
 * `TRACKING_CHANGED`: the parcel's tracking (`payload.trackings`), folded by
 * `mergeTracking`, the same reducer as the read-back. Nothing native here:
 * the label, the shipment and the delivery it makes due follow the answer.
 */
const applyTrackingChanged: BoxtalEventHandler = async ({ data, event, fulfillment, at }) => {
  const tracking = mergeTracking(data.tracking, event.trackings ?? [], { fulfillmentId: fulfillment.id, at, source: 'event', eventTime: event.timestamp })
  if (!tracking)
    return { data }
  return {
    data: {
      ...data,
      tracking,
      // A fresh event pushes the next tracking read-back back, unless the label is still awaited.
      ...(data.documents?.label_ready && !data.refresh?.pending ? { refresh: scheduleTrackingReadBack(data.refresh, new Date(at), false) } : {}),
    },
  }
}

/** The handler of each event type the plugin applies. A type absent here is recorded and ignored. */
export const BOXTAL_EVENT_HANDLERS: Record<string, BoxtalEventHandler | undefined> = {
  DOCUMENT_CREATED: applyDocumentCreated,
  TRACKING_CHANGED: applyTrackingChanged,
}

export type EventBinding
  = | { kind: 'bound' }
    | { kind: 'unresolved' }
    | { kind: 'set_aside', reason: BoxtalSetAsideReason }

/**
 * Whether the event may be applied to the fulfilment it named. `bound`: a
 * booked label with the same Boxtal order id (the signed event proves a
 * binding the shopkeeper entered, see `bindings.ts`). `unresolved`: a purchase whose
 * outcome is not saved yet (`submitting`, `unknown`) and no other order id
 * hinted: the signed event is the proof of its order id, to be read back
 * from Boxtal. Anything else is set aside, never guessed: another order id,
 * a cancelled fulfilment or label, a refused purchase, no purchase at all.
 */
export function bindEvent(fulfillment: Pick<FulfillmentRecord, 'canceled_at'>, data: BoxtalFulfillmentData, event: Pick<BoxtalWebhookEvent, 'shippingOrderId'>): EventBinding {
  if (fulfillment.canceled_at || data.state === 'cancelled')
    return { kind: 'set_aside', reason: 'fulfillment_cancelled' }
  switch (data.state) {
    case 'booked':
      return data.boxtal?.shipping_order_id === event.shippingOrderId ? { kind: 'bound' } : { kind: 'set_aside', reason: 'boxtal_order_mismatch' }
    case 'submitting':
    case 'unknown':
      return data.boxtal_order_id_hint && data.boxtal_order_id_hint !== event.shippingOrderId
        ? { kind: 'set_aside', reason: 'boxtal_order_mismatch' }
        : { kind: 'unresolved' }
    case 'rejected':
      return { kind: 'set_aside', reason: 'label_rejected' }
    default:
      return { kind: 'set_aside', reason: 'no_purchase' }
  }
}

/**
 * The webhook's answer: the status, a small body, and the work to start once
 * it is sent (`followUp`: a pending read-back, native updates).
 */
export interface BoxtalWebhookAnswer {
  status: 200 | 400 | 401 | 404 | 503
  body: { received: true, outcome: BoxtalEventOutcome | 'duplicate' } | { code: string, message: string }
  /** `proved`: a Boxtal order id the event just proved this fulfilment's: its unproven holders elsewhere are swept. */
  followUp?: { orderId: string, fulfillmentId: string, proved?: string }
}

const refuse = (status: BoxtalWebhookAnswer['status'], code: string, message: string): BoxtalWebhookAnswer => ({ status, body: { code, message } })

/**
 * Receives one webhook call: verifies, binds and saves what it needs, then
 * answers. Never calls Boxtal and never downloads anything while Boxtal
 * waits. Nothing is written on a refusal.
 */
export async function receiveBoxtalEvent(container: MedusaContainer, input: { rawBody: Buffer, signature: string | string[] | undefined }): Promise<BoxtalWebhookAnswer> {
  const module = boxtalModule(container)
  // Boxtal switched off: nothing is read or written; 503 so that Boxtal
  // retries, in case it is switched on again within its retries.
  if (!module.enabled())
    return refuse(503, 'boxtal_disabled', 'Boxtal is switched off for this shop: the event is not applied.')
  if (!verifyBoxtalSignature(input.rawBody, input.signature, module.webhookSecret()))
    return refuse(401, 'invalid_signature', 'The x-bxt-signature header is missing or does not match the body.')

  let event: BoxtalWebhookEvent
  try {
    event = parseBoxtalEvent(input.rawBody)
  }
  catch (error) {
    return refuse(400, 'malformed_event', (error as Error).message)
  }

  const found = await findFulfillmentWithOrder(container, event.shipmentExternalId)
  if (!found)
    return refuse(404, 'unknown_fulfillment', 'No fulfilment has this shipmentExternalId.')
  if (found.provider_id !== BOXTAL_PROVIDER_ID || typeof found.data?.state !== 'string')
    return refuse(404, 'not_a_boxtal_fulfillment', 'The fulfilment this event names is not shipped through Boxtal.')
  const orderId = found.order?.id
  if (!orderId)
    return refuse(404, 'fulfillment_without_order', 'The fulfilment this event names belongs to no order.')

  const locked = await tryUnderOrderLock(container, orderId, WEBHOOK_LOCK_WAIT_MS, () => applyLocked(container, orderId, found.id, event), { boxtalOrderId: event.shippingOrderId })
  if (!locked.ran)
    return refuse(503, 'busy', 'Another label action holds this order: send the event again later.')
  return locked.value
}

async function applyLocked(container: MedusaContainer, orderId: string, fulfillmentId: string, event: BoxtalWebhookEvent): Promise<BoxtalWebhookAnswer> {
  const order = await loadOrder(container, orderId)
  const fulfillment = boxtalFulfillmentOf(order, fulfillmentId)
  const data = fulfillment.data
  if (hasSeenEvent(data, event.id))
    return { status: 200, body: { received: true, outcome: 'duplicate' } }

  const at = new Date().toISOString()
  const record = (next: BoxtalFulfillmentData, outcome: BoxtalEventOutcome) =>
    recordEvent(next, { id: event.id, type: event.type, received_at: at, outcome })

  const handler = BOXTAL_EVENT_HANDLERS[event.type]
  if (!handler) {
    await writeData(container, fulfillment.id, record(data, 'ignored'))
    return { status: 200, body: { received: true, outcome: 'ignored' } }
  }

  const binding = bindEvent(fulfillment, data, event)
  if (binding.kind === 'set_aside') {
    await writeData(container, fulfillment.id, record(setAside(data, {
      at,
      reason: binding.reason,
      event_id: event.id,
      event_type: event.type,
      boxtal_order_id: event.shippingOrderId,
    }), 'set_aside'))
    container.resolve(ContainerRegistrationKeys.LOGGER).warn(`medusa-plugin-boxtal: a ${event.type} event for fulfilment ${fulfillment.id} names the Boxtal order ${event.shippingOrderId}, which cannot be bound to it (${binding.reason}); set aside for review.`)
    return { status: 200, body: { received: true, outcome: 'set_aside' } }
  }

  if (binding.kind === 'unresolved') {
    // The signed event names this fulfilment's order: kept as the order id to
    // read back (with the resolve route's checks), durably, before answering.
    await writeData(container, fulfillment.id, record({
      ...data,
      boxtal_order_id_hint: event.shippingOrderId,
      boxtal_order_id_hint_source: 'signed_event',
      refresh: requestRefresh(data.refresh, 'event_on_unresolved_purchase', at),
    }, 'pending_refresh'))
    return { status: 200, body: { received: true, outcome: 'pending_refresh' }, followUp: { orderId, fulfillmentId: fulfillment.id } }
  }

  // Boxtal names this fulfilment with this order: a binding the shopkeeper
  // entered is proven, and Medusa's records catch up after the answer.
  const proved = bindingProven(data) ? undefined : data.boxtal!.shipping_order_id
  const applied = await handler({ container, data: proved ? proven(data, 'signed_event', at) : data, event, fulfillment, orderId, options: boxtalModule(container).enabledOptions(), at })
  const outcome = applied.outcome ?? 'applied'
  await writeData(container, fulfillment.id, record(applied.data, outcome))
  const due = nativeWork(orderId, fulfillment, applied.data).length > 0
  return { status: 200, body: { received: true, outcome }, ...(due || proved ? { followUp: { orderId, fulfillmentId: fulfillment.id, ...(proved ? { proved } : {}) } } : {}) }
}
