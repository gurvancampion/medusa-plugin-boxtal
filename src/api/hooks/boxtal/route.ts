import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { BOXTAL_SIGNATURE_HEADER, BOXTAL_WEBHOOK_MAX_BYTES } from '../../../boxtal'
import { receiveBoxtalEvent } from '../../../workflows/label/events'
import { followUpAfterEvent } from '../../../workflows/label/readback'
import { readRawBody } from '../../raw-body'

/**
 * `POST /hooks/boxtal`: Boxtal's webhook events (`DOCUMENT_CREATED`,
 * `TRACKING_CHANGED`). Unauthenticated by Medusa: the
 * `x-bxt-signature` HMAC over the raw bytes is the authentication. Answers
 * once what it needs is saved, within Boxtal's two seconds: 200 for an event
 * received (applied, already seen, ignored, set aside, or left to a
 * read-back), 401 for a wrong signature, 400 for a malformed event, 404 for
 * a fulfilment it cannot bind to, 413 for a body over 64 KiB, 503 (retry)
 * while a purchase holds the order. A pending read-back and the native
 * label, shipment and delivery start after the answer is sent; what is due is
 * derived from the saved data, so the scheduled job does it if this does not.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const rawBody = await readRawBody(req, BOXTAL_WEBHOOK_MAX_BYTES)
  if (rawBody === 'too_large') {
    res.setHeader('connection', 'close')
    res.status(413).json({ code: 'body_too_large', message: `The event is larger than ${BOXTAL_WEBHOOK_MAX_BYTES} bytes.` })
    return
  }

  const answer = await receiveBoxtalEvent(req.scope, { rawBody, signature: req.headers[BOXTAL_SIGNATURE_HEADER] })
  if (answer.status === 503)
    res.setHeader('retry-after', '60')
  res.status(answer.status).json(answer.body)

  if (answer.followUp) {
    const followUp = answer.followUp
    res.once('finish', () => {
      void followUpAfterEvent(req.scope, followUp)
    })
  }
}
