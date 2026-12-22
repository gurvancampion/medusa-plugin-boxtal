import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { fetchLabelAgain } from '../../../../../../../../workflows/label/readback'
import { refusing } from '../../../../../../../respond'

/**
 * `POST /admin/boxtal/orders/:id/fulfillments/:fulfillment_id/fetch`: "fetch
 * again". Reads the Boxtal order and its documents back now (resolving an
 * unknown purchase whose order id a signed event named), and answers
 * `{ fulfillment }`. Read methods only: it never buys.
 */
export async function POST(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  await refusing(res, async () => {
    res.json({ fulfillment: await fetchLabelAgain(req.scope, { orderId: req.params.id!, fulfillmentId: req.params.fulfillment_id! }) })
  })
}
