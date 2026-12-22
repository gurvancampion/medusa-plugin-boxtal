import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { downloadLabel } from '../../../../../../../../workflows/label/download'
import { refusing } from '../../../../../../../respond'

/**
 * `GET /admin/boxtal/orders/:id/fulfillments/:fulfillment_id/label`: the
 * label PDF of a booked fulfilment of this order, as an attachment. Asks
 * Boxtal for a current document link each time, fetches it (approved hosts,
 * limits on redirects, size and time, PDF checked) and sends it, never
 * cacheable. The link itself is never stored, logged or answered. This path
 * (`labelDownloadPath`) is the stable label link.
 */
export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  await refusing(res, async () => {
    const label = await downloadLabel(req.scope, { orderId: req.params.id!, fulfillmentId: req.params.fulfillment_id! })
    res.status(200)
    res.setHeader('content-type', 'application/pdf')
    res.setHeader('content-disposition', `attachment; filename="${label.filename.replace(/[^\w.-]/g, '_')}"`)
    res.setHeader('cache-control', 'private, no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('content-length', String(label.bytes.length))
    res.end(label.bytes)
  })
}
