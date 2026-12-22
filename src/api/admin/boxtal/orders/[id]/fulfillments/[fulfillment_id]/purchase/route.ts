import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { purchaseBoxtalLabelWorkflow } from '../../../../../../../../workflows/label-workflows'
import { actorOf, sendLabelResult } from '../../../../../../../respond'

/**
 * `POST /admin/boxtal/orders/:id/fulfillments/:fulfillment_id/purchase`: buys
 * the label of a prepared or rejected fulfilment, once. A booked one is
 * answered as it is, without a request to Boxtal.
 */
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const { result } = await purchaseBoxtalLabelWorkflow(req.scope).run({
    input: { order_id: req.params.id!, fulfillment_id: req.params.fulfillment_id!, actor_id: actorOf(req) },
  })
  sendLabelResult(res, result)
}
