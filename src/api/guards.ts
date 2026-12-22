import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { IFulfillmentModuleService } from '@medusajs/framework/types'
import type { BoxtalFulfillmentData } from '../boxtal'
import type { GuardedRoute, NativeAction } from './guarded-routes'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { BOXTAL_PROVIDER_ID } from '../boxtal'
import { holdUntilHandled } from '../lib/hold-until-handled'
import { findFulfillmentWithOrder, orderLockKey, pluginOptions, tryUnderLock } from '../workflows/label/records'
import { isFulfillmentWorkflow, stringsIn } from './guarded-routes'

/**
 * The longest a guarded Medusa route keeps the order's lock while its
 * handler runs. The lock is let go when the handler answers (see
 * `holdUntilHandled`); this cap only frees a lock whose handler never
 * answers, logged as an error: the one window in which a native operation may
 * still be running while a label action takes the lock.
 */
export const NATIVE_ROUTE_MAX_HOLD_MS = 5 * 60_000

const VERB: Record<NativeAction, string> = { cancel: 'cancelled', shipment: 'marked as shipped', delivery: 'marked delivered' }

type Middleware = (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => Promise<void> | void

/**
 * The middleware of one guarded route (`GUARDED_ROUTES`). Medusa's router has
 * matched the request to the route already, by the rules it matches the
 * route's handler with: the fulfilment is the path parameter the route
 * names, the workflow the one it runs.
 */
export function guardRoute(route: GuardedRoute): Middleware {
  const guard = route.guard
  if (guard.kind === 'workflow_run')
    return refuseFulfillmentWorkflowsOnBoxtal
  return async (req, res, next) => {
    const fulfillmentId = req.params?.[guard.param]
    if (!fulfillmentId)
      return next()
    await serializeWithLabelActions(req, res, next, fulfillmentId, guard.action)
  }
}

/**
 * `POST /admin/workflows-executions/:workflow_id/run` of a workflow that
 * writes a fulfilment (`FULFILLMENT_WORKFLOWS`): refused (409
 * `boxtal_fulfillment_protected`) whenever its body names a Boxtal
 * fulfilment, anywhere and whatever the input's shape: the order's
 * fulfilment routes and the Boxtal panel are the ways to cancel, ship or
 * deliver one, and the plugin alone writes its data. Other providers'
 * fulfilments and other workflows pass untouched.
 */
async function refuseFulfillmentWorkflowsOnBoxtal(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
  if (!isFulfillmentWorkflow(req.params?.workflow_id))
    return next()
  const ids = [...stringsIn(req.body)]
  const fulfillments = req.scope.resolve<IFulfillmentModuleService>(Modules.FULFILLMENT)
  const [named] = ids.length ? await fulfillments.listFulfillments({ id: ids, provider_id: BOXTAL_PROVIDER_ID }, { select: ['id'], withDeleted: true, take: 1 }) : []
  if (!named)
    return next()
  res.status(409).json({
    type: 'not_allowed',
    code: 'boxtal_fulfillment_protected',
    message: `The workflow ${req.params.workflow_id} cannot run on the Boxtal fulfilment ${named.id}: use the order's fulfilment routes, or the order's Boxtal panel.`,
  })
}

/**
 * Serialises Medusa's own routes that cancel, ship or mark delivered a
 * fulfilment with the plugin's label actions, for a Boxtal fulfilment (the
 * routes are listed in `guarded-routes.ts` and docs/guards.md, "Medusa routes the
 * plugin guards").
 *
 * The middleware finds the fulfilment (and its order, from the fulfilment:
 * some routes name none) and takes the order's lock (`boxtal:label:<order
 * id>`, the purchase's), waiting as long as a label action may take
 * (`lockTimeoutSeconds`; past it, 409 `busy`). It re-reads the fulfilment
 * under the lock, then lets Medusa's handler run while it still holds the
 * lock, until the handler has answered (`holdUntilHandled`: a client that
 * goes away does not end the hold, Medusa's handler goes on), at most
 * `NATIVE_ROUTE_MAX_HOLD_MS`. So a native cancellation, shipment or
 * delivery never interleaves with a purchase: it sees the purchase's
 * outcome, and the purchase sees it.
 *
 * Under the lock, a shipment or a delivery of a fulfilment whose purchase is
 * `submitting` or `unknown` is refused (409 `purchase_in_progress`,
 * `purchase_outcome_unknown`): Boxtal may hold a label, resolve it first. A
 * cancellation goes on to Medusa, whose call to the provider refuses a label
 * that is bought, being bought or unknown. Another provider's fulfilment
 * passes straight through, with no lock.
 *
 * A middleware, because at 2.23.2 none of these workflows has a hook before
 * it writes. The plugin's own code runs these workflows directly while it
 * holds the lock, never through these routes, so it never waits for itself.
 */
export async function serializeWithLabelActions(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction, fulfillmentId: string, action: NativeAction) {
  const found = await findFulfillmentWithOrder(req.scope, fulfillmentId)
  if (found?.provider_id !== BOXTAL_PROVIDER_ID || typeof found.data?.state !== 'string')
    return next()
  // The order's lock; a Boxtal fulfilment without an order (created through
  // POST /admin/fulfillments) can have no label, its own id serves.
  const key = found.order?.id ? orderLockKey(found.order.id) : `boxtal:fulfillment:${fulfillmentId}`
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)

  const locked = await tryUnderLock(req.scope, key, pluginOptions(req.scope).lockTimeoutSeconds * 1000, async () => {
    const current = await findFulfillmentWithOrder(req.scope, fulfillmentId)
    const data = current?.data as BoxtalFulfillmentData | null | undefined
    if (action !== 'cancel' && (data?.state === 'submitting' || data?.state === 'unknown')) {
      res.status(409).json({
        type: 'not_allowed',
        code: data.state === 'unknown' ? 'purchase_outcome_unknown' : 'purchase_in_progress',
        message: data.state === 'unknown'
          ? `This fulfilment cannot be ${VERB[action]} yet: the outcome of its Boxtal label purchase is unknown. Check with Boxtal and resolve it from the Boxtal shipping panel first.`
          : `This fulfilment cannot be ${VERB[action]} yet: its Boxtal label is being bought. Try again once the purchase has an answer.`,
      })
      return
    }
    // Medusa's handler runs inside the lock; the lock goes once it has answered.
    await holdUntilHandled(res, next, {
      maxHoldMs: NATIVE_ROUTE_MAX_HOLD_MS,
      onCap: () => logger.error(`medusa-plugin-boxtal: Medusa's ${req.method} ${(req.originalUrl ?? req.url ?? '').split('?')[0]} has not answered after ${NATIVE_ROUTE_MAX_HOLD_MS / 1000} s; the Boxtal label lock of fulfilment ${fulfillmentId} is let go while it may still run.`),
    })
  })
  if (!locked.ran) {
    res.status(409).json({
      type: 'conflict',
      code: 'busy',
      message: `This fulfilment cannot be ${VERB[action]} right now: a Boxtal label action on the order is still running. Try again in a moment.`,
    })
  }
}
