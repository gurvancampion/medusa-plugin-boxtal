import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { BOXTAL_FULFILLMENT_STATES } from '../boxtal'

/** A Boxtal fulfilment's `data`: its purchase state and offer. */
function isBoxtalData(data: unknown): boolean {
  const record = data as Record<string, unknown> | null
  return !!record && typeof record === 'object' && typeof record.offer_code === 'string'
    && (BOXTAL_FULFILLMENT_STATES as readonly unknown[]).includes(record.state)
}

function withoutBoxtalData(order: unknown): unknown {
  const record = order as { fulfillments?: unknown } | null
  if (!record || typeof record !== 'object' || !Array.isArray(record.fulfillments))
    return order
  return {
    ...record,
    fulfillments: record.fulfillments.map(fulfillment =>
      fulfillment && typeof fulfillment === 'object' && isBoxtalData((fulfillment as { data?: unknown }).data)
        ? { ...fulfillment, data: null }
        : fulfillment),
  }
}

/**
 * Withholds a Boxtal fulfilment's `data` from every Store API answer that
 * carries an order: a top-level `order` (`GET /store/orders/:id`, which
 * anyone with the order id may call, `POST /store/carts/:id/complete`, the
 * order transfer routes) and each of a top-level `orders`
 * (`GET /store/orders`). Medusa 2.23.2 lets a store client ask for
 * `fulfillments` with every field (`?fields=*fulfillments`), and a Boxtal
 * fulfilment's `data` holds the purchase's internal state (attempts and
 * their fingerprints, Boxtal's ids, event ids, set-aside events). It becomes
 * `null`; the fulfilment's native labels and the shipping method's `data` are
 * left as they are. Shallow on purpose: nothing else is walked, so a product
 * list costs one property check. Wraps the answer, so it holds whatever the
 * order of the middlewares.
 */
export function hideBoxtalFulfillmentData(_req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  const json = res.json.bind(res)
  res.json = ((body: unknown) => {
    const record = body as { order?: unknown, orders?: unknown } | null
    if (record && typeof record === 'object') {
      if ('order' in record)
        return json({ ...record, order: withoutBoxtalData(record.order) })
      if (Array.isArray(record.orders))
        return json({ ...record, orders: record.orders.map(withoutBoxtalData) })
    }
    return json(body)
  }) as typeof res.json
  next()
}
