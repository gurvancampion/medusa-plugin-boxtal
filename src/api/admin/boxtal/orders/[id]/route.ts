import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { readOrderLabels } from '../../../../../workflows/label/actions'
import { refusing } from '../../../../respond'

/**
 * `GET /admin/boxtal/orders/:id`: the order's Boxtal fulfilments, each with
 * its state and the actions valid now, and whether "ship this order" may run.
 */
export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  await refusing(res, async () => {
    res.json({ order: await readOrderLabels(req.scope, req.params.id!) })
  })
}
