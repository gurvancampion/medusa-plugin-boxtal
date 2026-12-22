import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { cancelBoxtalLabelWorkflow } from '../../../../../../../../workflows/label-workflows'
import { actorOf, sendLabelResult } from '../../../../../../../respond'

/**
 * `POST /admin/boxtal/orders/:id/fulfillments/:fulfillment_id/cancel`: cancels
 * the label at Boxtal when there is one (and reads the status back), then the
 * fulfilment in Medusa.
 */
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const { result } = await cancelBoxtalLabelWorkflow(req.scope).run({
    input: { order_id: req.params.id!, fulfillment_id: req.params.fulfillment_id!, actor_id: actorOf(req) },
  })
  sendLabelResult(res, result)
}
