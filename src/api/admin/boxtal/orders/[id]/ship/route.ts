import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { shipBoxtalOrderWorkflow } from '../../../../../../workflows/label-workflows'
import { actorOf, sendLabelResult } from '../../../../../respond'

/**
 * `POST /admin/boxtal/orders/:id/ship`: prepares the order's fulfilment with
 * Medusa's own workflow, then buys its label. Answers `{ fulfillment }` with
 * the state reached (`booked`, `rejected`, `unknown`), or a refusal when
 * nothing was sent.
 */
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const { result } = await shipBoxtalOrderWorkflow(req.scope).run({
    input: { order_id: req.params.id!, actor_id: actorOf(req) },
  })
  sendLabelResult(res, result)
}
