/**
 * Every route of Medusa 2.23.2 (`@medusajs/medusa`'s `dist/api`, admin, store
 * and hooks, and the `@medusajs/draft-order` plugin it loads by default) whose
 * handler can cancel a fulfilment, create its shipment, mark it delivered or
 * write its data, found by following every core workflow that writes a
 * fulfilment (`FULFILLMENT_WORKFLOWS`). Each is registered as its own
 * middleware entry (`middlewares.ts`), so that Medusa's router matches it by
 * its own rules (letter case, trailing slash, encoding) exactly as it matches
 * the route's handler, and the entry says what it guards. Nothing here reads
 * the URL. docs/guards.md lists them.
 */

/** What a guarded route does to a fulfilment. */
export type NativeAction = 'cancel' | 'shipment' | 'delivery'

export interface GuardedRoute {
  matcher: string
  /**
   * `native`: the route acts on the fulfilment named by the path parameter
   * `param`, as `action` (serialised with the label actions, `guards.ts`).
   * `workflow_run`: Medusa runs the workflow named in the path with the
   * body's input; refused for any Boxtal fulfilment the body names.
   */
  guard: { kind: 'native', action: NativeAction, param: 'id' | 'fulfillment_id' } | { kind: 'workflow_run' }
}

export const GUARDED_ROUTES: readonly GuardedRoute[] = [
  // cancelOrderFulfillmentWorkflow
  { matcher: '/admin/orders/:id/fulfillments/:fulfillment_id/cancel', guard: { kind: 'native', action: 'cancel', param: 'fulfillment_id' } },
  // createOrderShipmentWorkflow
  { matcher: '/admin/orders/:id/fulfillments/:fulfillment_id/shipments', guard: { kind: 'native', action: 'shipment', param: 'fulfillment_id' } },
  // markOrderFulfillmentAsDeliveredWorkflow
  { matcher: '/admin/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered', guard: { kind: 'native', action: 'delivery', param: 'fulfillment_id' } },
  // cancelFulfillmentWorkflow, no order id in the path
  { matcher: '/admin/fulfillments/:id/cancel', guard: { kind: 'native', action: 'cancel', param: 'id' } },
  // createShipmentWorkflow, no order id in the path
  { matcher: '/admin/fulfillments/:id/shipment', guard: { kind: 'native', action: 'shipment', param: 'id' } },
  // Any registered workflow by id, those of `FULFILLMENT_WORKFLOWS` included
  { matcher: '/admin/workflows-executions/:workflow_id/run', guard: { kind: 'workflow_run' } },
]

/**
 * The workflows of Medusa 2.23.2's core flows that write an existing
 * fulfilment (the only callers of the Fulfillment Module's
 * `updateFulfillment` and `cancelFulfillment` on a fulfilment they did not
 * just create): run by id through `POST /admin/workflows-executions/:id/run`,
 * they are refused outright for a Boxtal fulfilment. The order's routes and
 * the Boxtal panel are the ways to cancel, ship or deliver one.
 */
export const FULFILLMENT_WORKFLOWS: ReadonlySet<string> = new Set([
  'cancel-fulfillment-workflow',
  'create-shipment-workflow',
  'mark-fulfillment-as-delivered-workflow',
  'update-fulfillment-workflow',
  'cancel-order-fulfillment',
  'create-order-shipment',
  'mark-order-fulfillment-as-delivered-workflow',
])

/** Whether a workflow id (as the path gives it) is one of `FULFILLMENT_WORKFLOWS`, whatever its letter case. */
export function isFulfillmentWorkflow(workflowId: unknown): boolean {
  return typeof workflowId === 'string' && FULFILLMENT_WORKFLOWS.has(workflowId.toLowerCase())
}

/** The longest string taken as a possible record id. */
const MAX_ID_LENGTH = 255

/**
 * Every string of a JSON value, at any depth, values and keys alike, that
 * could be a record id: the fulfilments a workflow run may name, wherever
 * its input puts them.
 */
export function stringsIn(value: unknown, into: Set<string> = new Set()): Set<string> {
  const stack: unknown[] = [value]
  while (stack.length) {
    const next = stack.pop()
    if (typeof next === 'string') {
      if (next && next.length <= MAX_ID_LENGTH)
        into.add(next)
    }
    else if (Array.isArray(next)) {
      stack.push(...next)
    }
    else if (next && typeof next === 'object') {
      for (const [key, item] of Object.entries(next)) {
        stack.push(key)
        stack.push(item)
      }
    }
  }
  return into
}
