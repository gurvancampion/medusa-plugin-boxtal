/**
 * Reading a Boxtal shipping order back and checking that it may be bound to a
 * fulfilment. Shared by the operator's resolution and the read-backs ("fetch
 * again", the scheduled job, a signed event's order id). Read methods only.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalBindingProof, BoxtalReader, BoxtalShippingOrderData, ShippingOrder } from '../../boxtal'
import { BoxtalActionError, BoxtalApiError, readShippingOrder } from '../../boxtal'
import { bindingProven, holdersOf, proofOfChecks } from './bindings'

export function shippingOrderData(order: ShippingOrder, source: BoxtalShippingOrderData['source']): BoxtalShippingOrderData {
  return {
    shipping_order_id: order.id,
    ...(order.shipmentId ? { shipment_id: order.shipmentId } : {}),
    status: order.status,
    ...(order.deliveryPriceExclTax ? { delivery_price_excl_tax: { ...order.deliveryPriceExclTax } } : {}),
    ...(order.estimatedDeliveryDate ? { estimated_delivery_date: order.estimatedDeliveryDate } : {}),
    ...(order.expectedTakingOverDate ? { expected_taking_over_date: order.expectedTakingOverDate } : {}),
    read_at: new Date().toISOString(),
    source,
  }
}

/**
 * Reads Boxtal's order `id` back and checks it may belong to this
 * fulfilment: it exists, its tracking (when Boxtal has any) names this
 * fulfilment, and no other fulfilment holds it (`bindings.ts`), unless every
 * other holder is an unproven booking and this binding is proven: the proof
 * is Boxtal's tracking naming this fulfilment, else `source` (where the id
 * came from), else the shopkeeper's unverified word. The caller sweeps the
 * unproven holders afterwards (`sweepBoxtalOrder`). Throws `BoxtalActionError`:
 * `boxtal_order_not_found` (Boxtal answered 4xx), `boxtal_unreachable` (no
 * usable answer), `boxtal_order_mismatch`, `boxtal_order_bound_elsewhere`,
 * `boxtal_order_of_another_shipment`. A `BoxtalApiError` of 429 or 5xx, or a
 * transport error, is rethrown as it is when `rethrowTransient` is set, so
 * that a read-back can back off.
 */
export async function verifyBoxtalOrder(
  container: MedusaContainer,
  reader: BoxtalReader,
  fulfillmentId: string,
  id: string,
  options: { rethrowTransient?: boolean, source?: 'purchase_answer' | 'signed_event' } = {},
): Promise<{ shippingOrder: ShippingOrder, checks: string[], proof: BoxtalBindingProof }> {
  let shippingOrder: ShippingOrder | undefined
  try {
    shippingOrder = readShippingOrder(await reader.getShippingOrder(id))
  }
  catch (error) {
    if (error instanceof BoxtalApiError && error.status >= 400 && error.status < 500 && error.status !== 429)
      throw new BoxtalActionError('boxtal_order_not_found', `Boxtal has no shipping order ${id} for this account.`)
    if (options.rethrowTransient)
      throw error
    throw new BoxtalActionError('boxtal_unreachable', `Boxtal could not be asked about the order ${id}: try again.`, 502)
  }
  if (!shippingOrder)
    throw new BoxtalActionError('boxtal_unreachable', `Boxtal's answer about the order ${id} could not be read: try again.`, 502)
  if (shippingOrder.id !== id)
    throw new BoxtalActionError('boxtal_order_mismatch', `Boxtal answered with the order ${shippingOrder.id}, not ${id}.`)
  const checks = ['exists_at_boxtal']

  // Boxtal's shipping order carries no externalId; the tracking of its
  // package does (`packageExternalId`, the fulfilment id this plugin sends),
  // once the carrier has announced it.
  try {
    const tracking = await reader.getTracking(id)
    const named = (tracking.content ?? []).map(entry => entry.packageExternalId).filter((value): value is string => !!value && value !== 'null')
    if (named.length && !named.includes(fulfillmentId))
      throw new BoxtalActionError('boxtal_order_of_another_shipment', `The Boxtal order ${id} ships another parcel (${named.join(', ')}), not this fulfilment.`)
    checks.push(named.length ? 'tracking_names_this_fulfillment' : 'tracking_names_no_package')
  }
  catch (error) {
    if (error instanceof BoxtalActionError)
      throw error
    // Boxtal answers 422 (`NoPackageTrackingFoundException`) until the carrier announces the parcel.
    checks.push(error instanceof BoxtalApiError && error.status === 422 ? 'tracking_names_no_package' : 'tracking_not_available')
  }
  const proof = proofOfChecks([...checks, ...(options.source ? [`named_by_${options.source}`] : [])])

  const others = (await holdersOf(container, id, { anyState: true })).filter(other => other.id !== fulfillmentId)
  // A holder that is not a live booking (a cancelled label) always keeps its
  // id, a proven one too; an unproven one gives way to a proven binding only.
  const keeper = others.find(other => other.data.state !== 'booked' || bindingProven(other.data) || proof === 'operator_unverified')
  if (keeper)
    throw new BoxtalActionError('boxtal_order_bound_elsewhere', `The Boxtal order ${id} already belongs to the fulfilment ${keeper.id}.`, 409)
  if (shippingOrder.status === 'CANCELLED' && proof === 'operator_unverified')
    throw new BoxtalActionError('boxtal_order_cancelled_unproven', `Boxtal has the order ${id} cancelled, and nothing at Boxtal ties it to this fulfilment. If you checked in Boxtal that no live order exists for this fulfilment, use "Boxtal has no order".`, 409)
  checks.push(others.length ? 'outranks_a_weaker_binding' : 'bound_to_no_other_fulfillment')
  return { shippingOrder, checks, proof }
}
