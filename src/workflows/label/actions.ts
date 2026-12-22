/**
 * The label actions on a Boxtal fulfilment: buy, ship (prepare then buy),
 * resolve an unknown purchase, cancel. Each runs under the order's lock
 * (`underOrderLock`), re-reads everything from Medusa first, and writes the
 * fulfilment's `data` in committed writes of its own.
 *
 * The purchase can never send twice: `submitting` is committed before the
 * request leaves; the request is sent once, with no retry at any layer; and
 * every outcome other than a proven refusal leaves a state (`submitting` or
 * `unknown`) that refuses any later purchase, with nothing held in memory.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalFulfillmentData, BoxtalOffer, BoxtalPurchaseAttempt, CreateShippingOrderRequest, PartyInput, ShippingOrder } from '../../boxtal'
import type { FulfillmentRecord, OrderRecord } from './records'
import type { BoxtalFulfillmentView, BoxtalOrderView } from './view'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { cancelOrderFulfillmentWorkflow, createOrderFulfillmentWorkflow } from '@medusajs/medusa/core-flows'
import {
  BoxtalActionError,
  BoxtalApiError,
  boxtalErrors,
  BoxtalPickupPointError,
  buildShippingOrderRequest,
  classifyPurchaseFailure,
  readPickupMethodData,
  readShippingOrder,
  requestFingerprint,
  SENDER_METADATA_KEYS,
} from '../../boxtal'
import { bindingProven, demoted, holdersOf, sweepBoxtalOrder } from './bindings'
import { shippingOrderData, verifyBoxtalOrder } from './boxtal-order'
import {
  assertBoxtalEnabled,
  boxtalFulfillmentOf,
  boxtalMethods,
  boxtalModule,
  findFulfillmentWithOrder,
  loadOrder,
  loadSender,
  paymentStatusOf,
  pluginOptions,
  readFulfillment,
  underOrderLock,
  writeData,
} from './records'
import { boxtalFulfillments, fulfillmentView, isStale, lastAttempt, pickupPointView, staleAfterMs } from './view'

export interface LabelActionInput {
  orderId: string
  fulfillmentId: string
  /** The admin user (or other actor) who asked. */
  actorId?: string
}

const isActive = (fulfillment: FulfillmentRecord) => !fulfillment.canceled_at

const LIVE_STATES: Record<string, string> = {
  booked: 'bought',
  submitting: 'being bought',
  unknown: 'of unknown outcome',
}

/**
 * The backstop against a second label for one order: refuses while any
 * other Boxtal fulfilment of the order, cancelled in Medusa or not, has a
 * label that is or may be live at Boxtal (`booked` and not confirmed
 * cancelled there, `submitting`, `unknown`). Whatever cancelled a fulfilment
 * in Medusa (a native cancellation that raced a purchase, a host's own
 * workflow), its label is cancelled or resolved first.
 */
function refuseWhileAnotherLabelIsLive(order: OrderRecord, fulfillmentId?: string): void {
  const live = boxtalFulfillments(order).find(candidate => candidate.id !== fulfillmentId && typeof candidate.data?.state === 'string' && candidate.data.state in LIVE_STATES)
  if (!live)
    return
  const state = LIVE_STATES[live.data!.state as string]
  throw new BoxtalActionError(
    'label_still_live',
    `The fulfilment ${live.id}${live.canceled_at ? ' (cancelled in Medusa)' : ''} has a Boxtal label that is ${state}: ${live.data!.state === 'booked' ? 'cancel that label' : 'resolve that purchase, then cancel its label if Boxtal has one,'} from the Boxtal panel first. Nothing was sent.`,
    409,
  )
}

/** Why an order whose Boxtal option is gone cannot be shipped: Medusa makes a fulfilment from the option, which it no longer finds. */
function optionDeletedMessage(method?: { name?: string | null }): string {
  return `The order's Boxtal shipping option${method?.name ? ` "${method.name}"` : ''} was deleted: Medusa can no longer make a fulfilment for it, so no label can be bought here. Ship this order another way, and retire an option instead of deleting it while orders placed with it are still to ship.`
}

const now = () => new Date().toISOString()

function logger(container: MedusaContainer) {
  return container.resolve(ContainerRegistrationKeys.LOGGER)
}

/** One fulfilment's view, read fresh. */
async function viewOf(container: MedusaContainer, orderId: string, fulfillmentId: string): Promise<BoxtalFulfillmentView> {
  const order = await loadOrder(container, orderId)
  const fulfillment = boxtalFulfillmentOf(order, fulfillmentId)
  return fulfillmentView(order, fulfillment, pluginOptions(container), boxtalModule(container).offer(fulfillment.data.offer_code))
}

/** An order's Boxtal fulfilments and whether "ship this order" may run. */
export async function readOrderLabels(container: MedusaContainer, orderId: string): Promise<BoxtalOrderView> {
  const order = await loadOrder(container, orderId)
  const options = pluginOptions(container)
  const module = boxtalModule(container)
  const { usable, deleted } = await boxtalMethods(container, order)
  const usesBoxtal = usable.length > 0 || deleted.length > 0
  const enabled = module.enabled()
  let reason: string | null = null
  if (!enabled)
    reason = 'Boxtal is switched off for this shop.'
  else if (!usesBoxtal)
    reason = 'The order does not use a Boxtal shipping option.'
  else if (order.status === 'canceled')
    reason = 'The order is cancelled.'
  else if (order.fulfillments.some(isActive))
    reason = 'The order already has a fulfilment.'
  else if (!usable.length)
    reason = optionDeletedMessage(deleted[0])
  else {
    try {
      refuseWhileAnotherLabelIsLive(order)
    }
    catch (error) {
      reason = (error as BoxtalActionError).message
    }
  }
  return {
    order_id: order.id,
    boxtal_enabled: enabled,
    uses_boxtal: usesBoxtal,
    can_ship: !reason,
    ship_unavailable_reason: reason,
    pickup_point: order.shipping_methods.map(method => pickupPointView(method.data, code => module.offer(code))).find(point => !!point) ?? null,
    fulfillments: boxtalFulfillments(order).map(fulfillment =>
      fulfillmentView(order, fulfillment, options, module.offer(String(fulfillment.data?.offer_code)))),
  }
}

/**
 * The checks every purchase makes on the order as it is now: a single item
 * fully in this fulfilment, no other active fulfilment, paid, still using
 * this Boxtal offer.
 */
function checkOrderForPurchase(container: MedusaContainer, order: OrderRecord, fulfillment: FulfillmentRecord & { data: BoxtalFulfillmentData }) {
  if (order.status === 'canceled')
    throw new BoxtalActionError('order_canceled', 'The order is cancelled: no label can be bought for it.', 409)

  const other = order.fulfillments.find(candidate => candidate.id !== fulfillment.id && isActive(candidate))
  if (other) {
    const state = other.data?.state
    throw new BoxtalActionError('another_active_fulfillment', `The order has another active fulfilment (${other.id}${typeof state === 'string' ? `, Boxtal state ${state}` : ''}): only one parcel per order is shipped through Boxtal. Cancel the other one first.`, 409)
  }

  for (const item of order.items) {
    const inFulfillment = (fulfillment.items ?? [])
      .filter(entry => entry.line_item_id === item.id)
      .reduce((sum, entry) => sum + Number(entry.quantity), 0)
    if (inFulfillment < Number(item.quantity))
      throw new BoxtalActionError('partial_fulfillment', `The fulfilment does not hold all of "${item.title ?? item.id}": Boxtal labels are bought for a whole order only, not a partial fulfilment. Cancel this fulfilment and fulfil every item.`)
  }

  const quantity = order.items.reduce((sum, item) => sum + Number(item.quantity), 0)
  if (order.items.length !== 1 || quantity !== 1)
    throw new BoxtalActionError('several_pieces', `The order holds ${quantity} items: a Boxtal label is bought for an order of one item only (one parcel). Ship this order another way.`)

  const paid = paymentStatusOf(order)
  const { requireCapturedPayment } = pluginOptions(container)
  const accepted = requireCapturedPayment ? ['captured', 'partially_refunded'] : ['captured', 'partially_refunded', 'authorized']
  if (!accepted.includes(paid))
    throw new BoxtalActionError('not_paid', `The order's payment is ${paid.replace(/_/g, ' ')}: a label is bought only for a paid order${requireCapturedPayment ? ' (payment captured)' : ''}.`)

  const method = order.shipping_methods.find(candidate => candidate.data?.offer_code === fulfillment.data.offer_code)
  if (!method)
    throw new BoxtalActionError('shipping_method_changed', `The order no longer has a shipping method for the Boxtal offer ${fulfillment.data.offer_code}: cancel this fulfilment and fulfil the order again.`, 409)
}

/** Medusa's address fields as the mapping's party. */
function party(address: OrderRecord['shipping_address'], extra: { email?: string | null, firstName?: unknown, lastName?: unknown }): PartyInput {
  return {
    firstName: typeof extra.firstName === 'string' ? extra.firstName : address?.first_name,
    lastName: typeof extra.lastName === 'string' ? extra.lastName : address?.last_name,
    email: extra.email,
    phone: address?.phone,
    company: address?.company,
    address1: address?.address_1,
    address2: address?.address_2,
    city: address?.city,
    postalCode: address?.postal_code,
    countryCode: address?.country_code,
    province: address?.province,
  }
}

/** The request for this fulfilment, from the order as it is now. Throws `BoxtalActionError` for what is missing. */
async function buildRequest(container: MedusaContainer, order: OrderRecord, fulfillment: FulfillmentRecord & { data: BoxtalFulfillmentData }): Promise<CreateShippingOrderRequest> {
  const module = boxtalModule(container)
  const offer = module.offer(fulfillment.data.offer_code)
  if (!offer)
    throw new BoxtalActionError('offer_unknown', `The Boxtal offer ${fulfillment.data.offer_code} is not in the plugin's catalogue any more.`)

  const location = await loadSender(container, fulfillment.location_id)
  const metadata = location.address?.metadata ?? {}
  const sender = party(location.address, {
    email: typeof metadata[SENDER_METADATA_KEYS.email] === 'string' ? metadata[SENDER_METADATA_KEYS.email] as string : undefined,
    firstName: metadata[SENDER_METADATA_KEYS.firstName],
    lastName: metadata[SENDER_METADATA_KEYS.lastName],
  })
  const pickupPointCode = offer.deliveryType === 'pickup_point' ? await verifiedPickupPoint(container, order, offer) : undefined
  const [item] = order.items
  const declared = Number(order.item_total ?? NaN)
  const request = buildShippingOrderRequest({
    offer,
    fulfillmentId: fulfillment.id,
    ...(pickupPointCode ? { pickupPointCode } : {}),
    sender,
    recipient: party(order.shipping_address, { email: order.email }),
    item: item?.variant ?? {},
    declaredValue: {
      amount: Number.isFinite(declared) ? declared : Number(item?.unit_price ?? 0) * Number(item?.quantity ?? 1),
      currencyCode: order.currency_code,
    },
    options: module.options(),
  })
  return request
}

/**
 * The code of the order's pickup point, checked once more just before the
 * purchase: the search the buyer's point came from is repeated at Boxtal
 * (never from a cache) and must still list that exact code. A point that is
 * gone stops the purchase (`pickup_point_gone`), and so does a search that
 * cannot be made now (`pickup_point_unverified`): nothing is sent.
 */
async function verifiedPickupPoint(container: MedusaContainer, order: OrderRecord, offer: BoxtalOffer): Promise<string> {
  const method = order.shipping_methods.find(candidate => candidate.data?.offer_code === offer.code)
  const chosen = readPickupMethodData(method?.data)
  if (!chosen)
    throw new BoxtalActionError('pickup_point_missing', 'The order\'s pickup-point shipping method names no pickup point: a label cannot be bought for it. Contact the buyer to agree on a point, or ship the order another way.', 409)
  let found
  try {
    found = await boxtalModule(container).pickupPoints().find({ offer, search: chosen.search, code: chosen.pickup_point.code, forPurchase: true })
  }
  catch (error) {
    if (error instanceof BoxtalPickupPointError)
      throw new BoxtalActionError('pickup_point_unverified', `The buyer's pickup point (${chosen.pickup_point.code}) could not be checked with Boxtal just now (${error.code}): nothing was sent, try again in a moment.`, 502)
    throw error
  }
  if (!found)
    throw new BoxtalActionError('pickup_point_gone', `Boxtal no longer lists the buyer's pickup point ${chosen.pickup_point.name} (${chosen.pickup_point.code}) for ${offer.carrier}: nothing was sent. Contact the buyer to choose another point, or ship the order another way.`, 409)
  return found.code
}

/** Replaces the last attempt. */
function withLastAttempt(data: BoxtalFulfillmentData, patch: Partial<BoxtalPurchaseAttempt>): BoxtalFulfillmentData {
  const attempts = [...(data.attempts ?? [])]
  const last = attempts.pop()
  return { ...data, attempts: last ? [...attempts, { ...last, ...patch }] : attempts }
}

/**
 * Buys the label for a prepared (or rejected) fulfilment. A booked one is
 * returned as it is, without a request. Refused, with no request, while a
 * purchase is in flight or its outcome unknown.
 *
 * Once booked, outside the order's lock, the other fulfilments that hold the
 * same Boxtal order id are swept (`sweepBoxtalOrder`): the purchase's answer
 * is the strongest proof there is, an id a shopkeeper entered for another
 * fulfilment meanwhile is demoted. The sweep never fails the purchase.
 */
export async function purchaseLabel(container: MedusaContainer, input: LabelActionInput): Promise<BoxtalFulfillmentView> {
  assertBoxtalEnabled(container)
  const booked = await underOrderLock(container, input.orderId, () => purchaseLocked(container, input))
  if (booked)
    await sweepAfter(container, booked)
  return await viewOf(container, input.orderId, input.fulfillmentId)
}

/** `sweepBoxtalOrder`, logged instead of thrown: the binding just written stands, the scheduled job sweeps again. */
async function sweepAfter(container: MedusaContainer, boxtalOrderId: string): Promise<void> {
  try {
    await sweepBoxtalOrder(container, boxtalOrderId)
  }
  catch (error) {
    logger(container).warn(`medusa-plugin-boxtal: the sweep of the Boxtal order ${boxtalOrderId} failed (${(error as Error)?.name ?? 'error'}); the scheduled job sweeps again.`)
  }
}

/** The purchase under the order's lock; answers the Boxtal order id it booked, if it booked one now. */
async function purchaseLocked(container: MedusaContainer, input: LabelActionInput): Promise<string | undefined> {
  const order = await loadOrder(container, input.orderId)
  const fulfillment = boxtalFulfillmentOf(order, input.fulfillmentId)
  const data = fulfillment.data
  const options = pluginOptions(container)

  if (fulfillment.shipped_at || fulfillment.delivered_at)
    throw new BoxtalActionError('fulfillment_shipped', 'The fulfilment is already shipped.', 409)
  switch (data.state) {
    case 'booked':
      return // The existing booking: nothing to send.
    case 'submitting':
      throw new BoxtalActionError(
        'purchase_in_progress',
        isStale(data, options)
          ? 'A label purchase for this fulfilment was sent and its answer never recorded: check with Boxtal, then resolve it with Boxtal\'s order id. It is never sent again by itself.'
          : 'A label purchase for this fulfilment is in progress.',
        409,
      )
    case 'unknown':
      throw new BoxtalActionError('purchase_outcome_unknown', 'The outcome of this fulfilment\'s label purchase is unknown: check with Boxtal, then resolve it with Boxtal\'s order id. It is never sent again by itself.', 409)
    case 'cancelled':
      throw new BoxtalActionError('fulfillment_label_cancelled', 'This fulfilment\'s label is cancelled: cancel the fulfilment and ship the order again.', 409)
  }
  if (fulfillment.canceled_at)
    throw new BoxtalActionError('fulfillment_canceled', 'The fulfilment is cancelled.', 409)

  refuseWhileAnotherLabelIsLive(order, fulfillment.id)
  checkOrderForPurchase(container, order, fulfillment)
  const request = await buildRequest(container, order, fulfillment)

  // 1. Commit `submitting` before anything leaves.
  const attempt: BoxtalPurchaseAttempt = {
    number: (data.attempts?.length ?? 0) + 1,
    fingerprint: requestFingerprint(request),
    external_id: fulfillment.id,
    submitted_at: now(),
    ...(input.actorId ? { actor_id: input.actorId } : {}),
  }
  const submitting: BoxtalFulfillmentData = {
    ...data,
    state: 'submitting',
    attempts: [...(data.attempts ?? []), attempt].slice(-10),
  }
  await writeData(container, fulfillment.id, submitting)

  // Medusa's own cancel, shipment and delivery routes wait for this lock
  // (api/guards.ts), but a host's code may run those workflows directly: if
  // one cancelled, shipped or delivered the fulfilment while `prepared` was
  // still stored, nothing is sent.
  const stored = await readFulfillment(container, fulfillment.id)
  const storedData = stored.data as BoxtalFulfillmentData | null
  if (stored.canceled_at || stored.shipped_at || stored.delivered_at || storedData?.state !== 'submitting' || lastAttempt(storedData)?.fingerprint !== attempt.fingerprint) {
    if (storedData?.state === 'submitting')
      await writeData(container, fulfillment.id, withLastAttempt({ ...storedData, state: data.state }, { answered_at: now(), outcome: 'rejected', reason: 'not_sent' }))
    throw stored.canceled_at || !(stored.shipped_at || stored.delivered_at)
      ? new BoxtalActionError('fulfillment_canceled', 'The fulfilment was cancelled while the purchase started: nothing was sent to Boxtal.', 409)
      : new BoxtalActionError('fulfillment_shipped', 'The fulfilment was marked shipped while the purchase started: nothing was sent to Boxtal.', 409)
  }

  // 2. Send once. The client never retries.
  let next: BoxtalFulfillmentData
  let hint: string | undefined
  try {
    const answer = await boxtalModule(container).client().createShippingOrder(request)
    const shippingOrder = readShippingOrder(answer)
    if (shippingOrder) {
      hint = shippingOrder.id.replace(/\p{Cc}/gu, '')
      next = withLastAttempt({
        ...submitting,
        state: 'booked',
        boxtal: shippingOrderData(shippingOrder, 'purchase'),
        binding: { boxtal_order_id: shippingOrder.id, proof: 'purchase_answer', at: now() },
      }, { answered_at: now(), outcome: 'booked', http_status: 200 })
    }
    else {
      next = withLastAttempt({ ...submitting, state: 'unknown' }, { answered_at: now(), outcome: 'unknown', reason: 'malformed_answer', http_status: 200 })
    }
  }
  catch (error) {
    const failure = classifyPurchaseFailure(error)
    next = withLastAttempt({ ...submitting, state: failure.outcome }, {
      answered_at: now(),
      outcome: failure.outcome,
      reason: failure.reason,
      ...(failure.httpStatus ? { http_status: failure.httpStatus } : {}),
      ...(failure.errors?.length ? { errors: failure.errors } : {}),
    })
    if (failure.outcome === 'unknown')
      logger(container).warn(`medusa-plugin-boxtal: the label purchase for fulfilment ${fulfillment.id} has an unknown outcome (${failure.reason}); it will not be sent again.`)
  }

  // 3. Save the answer at once. A failed save leaves `unknown` (or, if even
  //    that fails, `submitting`): both refuse any later purchase.
  let booked: string | undefined
  try {
    await writeData(container, fulfillment.id, next)
    booked = next.state === 'booked' ? next.boxtal?.shipping_order_id : undefined
  }
  catch (error) {
    logger(container).error(`medusa-plugin-boxtal: Boxtal's answer for fulfilment ${fulfillment.id} could not be saved (${String((error as Error).message).split('\n').pop()!.slice(0, 200)}); its state is unknown.`)
    const unknown = withLastAttempt({ ...submitting, state: 'unknown' }, { answered_at: now(), outcome: 'unknown', reason: 'save_failed' })
    try {
      await writeData(container, fulfillment.id, hint ? { ...unknown, boxtal_order_id_hint: hint, boxtal_order_id_hint_source: 'purchase_answer' } : unknown)
    }
    catch {
      try {
        await writeData(container, fulfillment.id, unknown)
      }
      catch {
        logger(container).error(`medusa-plugin-boxtal: fulfilment ${fulfillment.id} stays submitting: check it with Boxtal.`)
      }
    }
  }

  // 4. A native cancellation that read `prepared` before step 1 and wrote
  //    after step 2 (outside this lock) leaves a label on a cancelled
  //    fulfilment: flagged for the shopkeeper, who cancels it from the panel.
  //    `refuseWhileAnotherLabelIsLive` keeps the order from a second label.
  try {
    const after = await readFulfillment(container, fulfillment.id)
    const afterData = after.data as BoxtalFulfillmentData | null
    if (after.canceled_at && afterData && (afterData.state === 'booked' || afterData.state === 'unknown' || afterData.state === 'submitting')) {
      await writeData(container, fulfillment.id, { ...afterData, cancelled_during_purchase: { detected_at: now() } })
      logger(container).warn(`medusa-plugin-boxtal: fulfilment ${fulfillment.id} was cancelled in Medusa while its label was bought (${afterData.state}): cancel the label from the Boxtal panel.`)
    }
  }
  catch (error) {
    logger(container).error(`medusa-plugin-boxtal: fulfilment ${fulfillment.id} could not be read back after its purchase (${(error as Error)?.name ?? 'error'}).`)
  }
  return booked
}

/**
 * "Ship this order": prepares the order's Boxtal fulfilment with Medusa's own
 * `createOrderFulfillmentWorkflow` (a run of its own, committed), then buys
 * its label (a second run). With a Boxtal fulfilment already prepared or
 * rejected, only buys; with one booked, returns it.
 */
export async function shipOrder(container: MedusaContainer, input: { orderId: string, actorId?: string }): Promise<BoxtalFulfillmentView> {
  assertBoxtalEnabled(container)
  const fulfillmentId = await underOrderLock(container, input.orderId, () => prepareLocked(container, input))
  return await purchaseLabel(container, { orderId: input.orderId, fulfillmentId, actorId: input.actorId })
}

async function prepareLocked(container: MedusaContainer, input: { orderId: string, actorId?: string }): Promise<string> {
  const order = await loadOrder(container, input.orderId)
  if (order.status === 'canceled')
    throw new BoxtalActionError('order_canceled', 'The order is cancelled: it cannot be shipped.', 409)

  const active = order.fulfillments.filter(isActive)
  const boxtalActive = boxtalFulfillments(order).filter(isActive)
  if (boxtalActive.length === 1 && active.length === 1)
    return boxtalActive[0]!.id // Prepared already: the purchase decides what to do with it.
  if (active.length)
    throw new BoxtalActionError('already_fulfilled', 'The order already has a fulfilment: cancel it to ship the order through Boxtal.', 409)
  refuseWhileAnotherLabelIsLive(order)

  const { usable: [method], deleted } = await boxtalMethods(container, order)
  if (!method && deleted.length)
    throw new BoxtalActionError('shipping_option_deleted', optionDeletedMessage(deleted[0]), 409)
  if (!method)
    throw new BoxtalActionError('not_a_boxtal_order', 'The order does not use a Boxtal shipping option.')

  const quantity = order.items.reduce((sum, item) => sum + Number(item.quantity), 0)
  if (order.items.length !== 1 || quantity !== 1)
    throw new BoxtalActionError('several_pieces', `The order holds ${quantity} items: a Boxtal label is bought for an order of one item only (one parcel). Ship this order another way.`)
  const paid = paymentStatusOf(order)
  const { requireCapturedPayment } = pluginOptions(container)
  const accepted = requireCapturedPayment ? ['captured', 'partially_refunded'] : ['captured', 'partially_refunded', 'authorized']
  if (!accepted.includes(paid))
    throw new BoxtalActionError('not_paid', `The order's payment is ${paid.replace(/_/g, ' ')}: a label is bought only for a paid order${requireCapturedPayment ? ' (payment captured)' : ''}.`)

  const { result, errors } = await createOrderFulfillmentWorkflow(container).run({
    input: {
      order_id: order.id,
      items: order.items.map(item => ({ id: item.id, quantity: Number(item.quantity) })),
      shipping_option_id: method.shipping_option_id!,
      ...(input.actorId ? { created_by: input.actorId } : {}),
    },
    throwOnError: false,
  })
  if (errors?.length || !result)
    throw new BoxtalActionError('prepare_failed', `Medusa could not create the fulfilment: ${(errors?.[0]?.error as Error | undefined)?.message ?? 'no result'}`)
  return result.id
}

/**
 * Settles an unknown purchase (or one left `submitting` by a stopped
 * process, or a booking that rests on the shopkeeper's word only). With
 * Boxtal's order id: the order is read back from Boxtal and accepted only if
 * it exists, is bound to no other fulfilment, and its tracking (when Boxtal
 * has any) names this fulfilment; the state becomes `booked`, or `cancelled`
 * when Boxtal has it cancelled and ties it to this fulfilment (an unproven id
 * read cancelled is refused: the purchase stays as it was). With
 * `notCreated`: the operator states that Boxtal holds no order for this
 * fulfilment, and it becomes `rejected`, so that it may be bought again.
 */
export async function resolvePurchase(
  container: MedusaContainer,
  input: LabelActionInput & ({ boxtalOrderId: string, notCreated?: never } | { notCreated: true, boxtalOrderId?: never }),
): Promise<BoxtalFulfillmentView> {
  assertBoxtalEnabled(container)
  // The order's lock, the named id's, and the id the fulfilment holds now (an
  // unproven booking entered again): another order's resolution with the
  // same id waits, then finds it bound.
  const id = input.boxtalOrderId?.trim() || undefined
  const before = boxtalFulfillmentOf(await loadOrder(container, input.orderId), input.fulfillmentId).data
  const heldId = before.state === 'booked' ? before.boxtal?.shipping_order_id : undefined
  await underOrderLock(container, input.orderId, () => resolveLocked(container, input, heldId), { boxtalOrderId: [heldId, id] })
  // A proven binding sends the unproven holders of the same id back to unknown.
  if (id)
    await sweepAfter(container, id)
  return await viewOf(container, input.orderId, input.fulfillmentId)
}

async function resolveLocked(
  container: MedusaContainer,
  input: LabelActionInput & ({ boxtalOrderId: string, notCreated?: never } | { notCreated: true, boxtalOrderId?: never }),
  heldId: string | undefined,
): Promise<void> {
  const order = await loadOrder(container, input.orderId)
  const fulfillment = boxtalFulfillmentOf(order, input.fulfillmentId)
  const data = fulfillment.data
  const options = pluginOptions(container)
  const unproven = data.state === 'booked' && !bindingProven(data)
  if (!(data.state === 'unknown' || (data.state === 'submitting' && isStale(data, options)) || unproven)) {
    throw new BoxtalActionError(
      'nothing_to_resolve',
      data.state === 'submitting'
        ? `A label purchase is in progress: it can be resolved only once it has had ${Math.round(staleAfterMs(options) / 1000)} s to answer.`
        : `The fulfilment's label purchase is ${data.state}: there is nothing to resolve.`,
      409,
    )
  }
  if (unproven && data.boxtal?.shipping_order_id !== heldId)
    throw new BoxtalActionError('busy', 'The fulfilment\'s Boxtal order just changed: try again.', 409)
  const base = { at: now(), ...(input.actorId ? { actor_id: input.actorId } : {}) }
  // What was learnt of a Boxtal order held on the shopkeeper's word goes with it.
  const { boxtal_order_id_hint: _hint, boxtal_order_id_hint_source: _source, demoted: _demoted, boxtal: _boxtal, binding: _binding, binding_conflict: _conflict, documents: _documents, tracking: _tracking, refresh: _refresh, native_sync: _native, ...rest } = data

  if (input.notCreated) {
    await writeData(container, fulfillment.id, {
      ...withLastAttempt(rest as BoxtalFulfillmentData, lastAttempt(data)?.outcome ? {} : { outcome: 'unknown' }),
      state: 'rejected',
      resolution: { ...base, state: 'rejected', checks: ['operator_states_boxtal_has_no_order'] },
    })
    return
  }

  const id = input.boxtalOrderId!.trim()
  // The check that no other fulfilment holds the id and the write that binds
  // it, under the id's own lock too (taken by `resolvePurchase`).
  const { shippingOrder, checks, proof } = await verifyBoxtalOrder(container, boxtalModule(container).reader(), fulfillment.id, id)
  const state = shippingOrder.status === 'CANCELLED' ? 'cancelled' : 'booked'
  await writeData(container, fulfillment.id, {
    ...rest,
    state,
    boxtal: shippingOrderData(shippingOrder, 'resolution'),
    binding: { boxtal_order_id: id, proof, at: base.at },
    resolution: { ...base, boxtal_order_id: id, state, checks },
  })
}

/**
 * Cancels a Boxtal fulfilment. Nothing at Boxtal (`prepared`, `rejected`):
 * Medusa's native cancellation only. A label (`booked`): cancelled at Boxtal,
 * its status read back as `CANCELLED`, saved as `cancelled`, and only then
 * Medusa's native cancellation runs. Refused while a purchase is in flight or
 * of unknown outcome, for a binding Boxtal has not proven (the shopkeeper's
 * word only: `binding_unproven`), and while another fulfilment holds the
 * same Boxtal order on Boxtal's word (`binding_conflict`). Before the
 * `DELETE`, under the Boxtal order id's lock and their orders' locks, the
 * unproven holders of the same id go back to `unknown`.
 */
export async function cancelLabel(container: MedusaContainer, input: LabelActionInput): Promise<BoxtalFulfillmentView> {
  assertBoxtalEnabled(container)
  // The id and its unproven holders are read before the locks to choose
  // them, and checked again under them.
  const before = boxtalFulfillmentOf(await loadOrder(container, input.orderId), input.fulfillmentId).data
  const lockedId = before.state === 'booked' ? before.boxtal?.shipping_order_id : undefined
  const holderOrders = new Map<string, string>()
  if (lockedId && bindingProven(before)) {
    for (const holder of await holdersOf(container, lockedId)) {
      const orderId = holder.id !== input.fulfillmentId && !bindingProven(holder.data) ? (await findFulfillmentWithOrder(container, holder.id))?.order?.id : undefined
      if (orderId)
        holderOrders.set(holder.id, orderId)
    }
  }
  await underOrderLock(container, input.orderId, () => cancelLocked(container, input, lockedId, holderOrders), { boxtalOrderId: lockedId, otherOrderIds: [...holderOrders.values()] })
  return await viewOf(container, input.orderId, input.fulfillmentId)
}

async function cancelLocked(container: MedusaContainer, input: LabelActionInput, lockedId: string | undefined, holderOrders: ReadonlyMap<string, string>): Promise<void> {
  const order = await loadOrder(container, input.orderId)
  const fulfillment = boxtalFulfillmentOf(order, input.fulfillmentId)
  const data = fulfillment.data
  if (fulfillment.shipped_at || fulfillment.delivered_at)
    throw new BoxtalActionError('fulfillment_shipped', 'The fulfilment is shipped: it cannot be cancelled.', 409)

  switch (data.state) {
    case 'submitting':
    case 'unknown':
      throw new BoxtalActionError('purchase_outcome_unknown', 'The outcome of this fulfilment\'s label purchase is not known yet: check with Boxtal and resolve it before cancelling.', 409)
    case 'prepared':
    case 'rejected':
      if (fulfillment.canceled_at)
        throw new BoxtalActionError('already_cancelled', 'The fulfilment is already cancelled.', 409)
      return await cancelNatively(container, order.id, fulfillment.id, input.actorId)
    case 'cancelled':
      if (fulfillment.canceled_at)
        throw new BoxtalActionError('already_cancelled', 'The fulfilment is already cancelled.', 409)
      return await cancelNatively(container, order.id, fulfillment.id, input.actorId)
    case 'booked':
      break
  }

  const id = data.boxtal?.shipping_order_id
  if (!id)
    throw new BoxtalActionError('no_boxtal_order', 'The fulfilment is booked without a Boxtal order id: resolve it first.', 409)
  if (id !== lockedId)
    throw new BoxtalActionError('busy', 'The fulfilment\'s Boxtal order just changed: try again.', 409)
  if (!bindingProven(data))
    throw new BoxtalActionError('binding_unproven', `The Boxtal order ${id} was entered by hand, and Boxtal has not confirmed yet that it belongs to this fulfilment: cancel it in Boxtal's dashboard, or wait until Boxtal confirms it (the label's event, or a tracking naming this fulfilment). Nothing was sent.`, 409)
  const others = (await holdersOf(container, id, { anyState: true })).filter(holder => holder.id !== fulfillment.id)
  const rival = others.find(holder => holder.data.state !== 'booked' || bindingProven(holder.data))
  if (data.binding_conflict || rival)
    throw new BoxtalActionError('binding_conflict', `The Boxtal order ${id} is also held by the fulfilment ${rival?.id ?? data.binding_conflict!.fulfillment_ids.join(', ')} on Boxtal's word: check with Boxtal which one it ships before cancelling it. Nothing was sent.`, 409)
  // The unproven holders go back to unknown first, each under its order's
  // lock (taken with this one), so that none can read this cancellation as
  // its own. A holder that appeared since the locks were chosen: try again.
  if (others.some(holder => !holderOrders.has(holder.id)))
    throw new BoxtalActionError('busy', `Another fulfilment took the Boxtal order ${id} meanwhile: try again. Nothing was sent.`, 409)
  for (const holder of others) {
    await writeData(container, holder.id, demoted(holder.data, { at: now(), reason: 'bound_elsewhere', byFulfillmentId: fulfillment.id }))
    logger(container).warn(`medusa-plugin-boxtal: the Boxtal order ${id} entered for fulfilment ${holder.id} belongs to fulfilment ${fulfillment.id}, which cancels it; ${holder.id} is back to an unknown purchase, to resolve again.`)
  }
  const client = boxtalModule(container).client()
  let refusal: BoxtalApiError | undefined
  try {
    await client.cancelShippingOrder(id)
  }
  catch (error) {
    if (error instanceof BoxtalApiError && error.status >= 400 && error.status < 500)
      refusal = error
    // Otherwise the answer was lost: the read-back below says what happened.
  }

  let current: ShippingOrder | undefined
  try {
    current = readShippingOrder(await client.getShippingOrder(id))
  }
  catch {
    current = undefined
  }
  if (current?.status !== 'CANCELLED') {
    if (current)
      await writeData(container, fulfillment.id, { ...data, boxtal: shippingOrderData(current, 'cancellation') })
    if (refusal) {
      const codes = boxtalErrors(refusal.body).map(error => error.code).join(', ')
      throw new BoxtalActionError('boxtal_refused_cancellation', `Boxtal refused to cancel the order ${id}${codes ? ` (${codes})` : ''}: the carrier may have taken it already. The fulfilment stays booked.`, 409)
    }
    throw new BoxtalActionError('cancellation_not_confirmed', `Boxtal did not confirm the cancellation of the order ${id}: try again. The fulfilment stays booked.`, 502)
  }

  await writeData(container, fulfillment.id, {
    ...data,
    state: 'cancelled',
    boxtal: shippingOrderData(current, 'cancellation'),
    cancellation: { confirmed_at: now(), ...(input.actorId ? { actor_id: input.actorId } : {}) },
  })
  if (!fulfillment.canceled_at)
    await cancelNatively(container, order.id, fulfillment.id, input.actorId)
}

/** Medusa's own cancellation of the fulfilment; the provider lets it through for these states. */
async function cancelNatively(container: MedusaContainer, orderId: string, fulfillmentId: string, actorId?: string): Promise<void> {
  const { errors } = await cancelOrderFulfillmentWorkflow(container).run({
    input: { order_id: orderId, fulfillment_id: fulfillmentId, ...(actorId ? { canceled_by: actorId } : {}) },
    throwOnError: false,
  })
  if (errors?.length)
    throw new BoxtalActionError('native_cancel_failed', `Medusa could not cancel the fulfilment: ${(errors[0]?.error as Error | undefined)?.message ?? 'unknown error'}`, 409)
}
