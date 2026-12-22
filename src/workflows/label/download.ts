/**
 * The label PDF for the admin download route: a fresh link is asked from
 * Boxtal each time (OpenAPI documents a seven-day expiry; Boxtal's test
 * environment returned a fresh 31-day signed link on every read, with post-expiry PDF
 * retention unverified; no link is stored), then the PDF is fetched under
 * the document policy. Read-only: no write, no lock.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import { BoxtalActionError, BoxtalApiError, BoxtalDocumentError, fetchDocumentPdf, pickLabel, readShippingDocuments } from '../../boxtal'
import { assertBoxtalEnabled, boxtalFulfillmentOf, boxtalModule, loadOrder, pluginOptions } from './records'

export interface LabelPdf {
  bytes: Buffer
  /** A file name for the download, from the fulfilment id. */
  filename: string
  format?: string
}

export async function downloadLabel(container: MedusaContainer, input: { orderId: string, fulfillmentId: string }): Promise<LabelPdf> {
  assertBoxtalEnabled(container)
  const order = await loadOrder(container, input.orderId)
  const fulfillment = boxtalFulfillmentOf(order, input.fulfillmentId)
  const data = fulfillment.data
  const id = data.boxtal?.shipping_order_id
  if (data.state !== 'booked' || !id)
    throw new BoxtalActionError('label_not_available', `The fulfilment's label is ${data.state}: there is no label to download.`, 409)

  const module = boxtalModule(container)
  let documents
  try {
    documents = readShippingDocuments(await module.reader().getShippingDocuments(id))
  }
  catch (error) {
    throw new BoxtalActionError('boxtal_unreachable', error instanceof BoxtalApiError && error.status === 429
      ? 'Boxtal asks to slow down: download the label again in a few minutes.'
      : 'Boxtal\'s documents could not be read just now: try again in a moment.', 502)
  }
  const label = pickLabel(documents, pluginOptions(container).labelType)
  if (!label)
    throw new BoxtalActionError('label_not_ready', 'Boxtal has no label for this shipment yet: try again in a few minutes, or "fetch again" later.', 404)

  try {
    const bytes = await fetchDocumentPdf(label.url, module.documentPolicy())
    return { bytes, filename: `boxtal-label-${fulfillment.id}.pdf`, ...(label.format ? { format: label.format } : {}) }
  }
  catch (error) {
    if (error instanceof BoxtalDocumentError)
      throw new BoxtalActionError(`label_fetch_${error.reason}`, `The label PDF could not be fetched: ${error.message}`, 502)
    // Anything else may carry the signed link (in its message, `input` or
    // `cause`): answered without a word of it, and never rethrown to Medusa's
    // error handler, which logs it.
    throw new BoxtalActionError('label_fetch_failed', 'The label PDF could not be fetched.', 502)
  }
}
