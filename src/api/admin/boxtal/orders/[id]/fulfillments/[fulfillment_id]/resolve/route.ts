import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { ResolveBoxtalPurchaseBody } from '../../../../../../../validators'
import { resolveBoxtalPurchaseWorkflow } from '../../../../../../../../workflows/label-workflows'
import { actorOf, sendLabelResult } from '../../../../../../../respond'

/**
 * `POST /admin/boxtal/orders/:id/fulfillments/:fulfillment_id/resolve`, with
 * `{ boxtal_order_id }` (read back from Boxtal before it is accepted) or
 * `{ not_created: true }` (the operator checked that Boxtal has no order for
 * this fulfilment). Only for a purchase of unknown outcome.
 */
export async function POST(req: AuthenticatedMedusaRequest<ResolveBoxtalPurchaseBody>, res: MedusaResponse) {
  const body = req.validatedBody
  const { result } = await resolveBoxtalPurchaseWorkflow(req.scope).run({
    input: {
      order_id: req.params.id!,
      fulfillment_id: req.params.fulfillment_id!,
      ...('boxtal_order_id' in body ? { boxtal_order_id: body.boxtal_order_id } : { not_created: true }),
      actor_id: actorOf(req),
    },
  })
  sendLabelResult(res, result)
}
