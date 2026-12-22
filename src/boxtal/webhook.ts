/**
 * Boxtal's webhook events: the signature check and the reading of an event,
 * from the raw bytes of the request. Pure TypeScript, no Medusa import.
 *
 * Verified against Boxtal's test environment: `x-bxt-signature` is the
 * 64-character lowercase hex HMAC-SHA256 of the raw UTF-8 JSON body, with no
 * prefix, keyed with the subscription's `webhookSecret`.
 */
import type { PackageTracking, ShippingDocument } from './types'
import { createHmac, timingSafeEqual } from 'node:crypto'

/** The header Boxtal signs its calls with. */
export const BOXTAL_SIGNATURE_HEADER = 'x-bxt-signature'

/** The largest event body accepted, in bytes. A document or tracking event is a few kilobytes. */
export const BOXTAL_WEBHOOK_MAX_BYTES = 64 * 1024

/** The event types Boxtal documents. Others are accepted and recorded as no-ops. */
export type BoxtalEventType = 'DOCUMENT_CREATED' | 'TRACKING_CHANGED'

/**
 * The HMAC-SHA256 of the body with the secret, as Boxtal's signature header
 * carries it. Lowercase hex is what this package sends (its stand-in) and
 * the first form `signatureDigest` accepts.
 */
export function signBoxtalPayload(rawBody: Buffer | string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex')
}

/**
 * The 32 digest bytes a signature header holds, or undefined when it holds
 * none. Verified against Boxtal's test environment as 64 lowercase hex
 * digits with no prefix; uppercase hex, 44-character base64/base64url and an
 * optional `sha256=` prefix are also accepted.
 */
export function signatureDigest(header: string): Buffer | undefined {
  const value = header.trim().replace(/^sha256=/i, '')
  if (/^[0-9a-f]{64}$/i.test(value))
    return Buffer.from(value, 'hex')
  if (/^[\w+/-]{43}=?$/.test(value)) {
    const bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    return bytes.length === 32 ? bytes : undefined
  }
  return undefined
}

/**
 * Whether `header` is the HMAC-SHA256 of these exact bytes with the secret.
 * Compared in constant time on equal lengths; a missing or unreadable header
 * is false.
 */
export function verifyBoxtalSignature(rawBody: Buffer, header: string | string[] | undefined, secret: string): boolean {
  if (typeof header !== 'string' || !header || !secret)
    return false
  const given = signatureDigest(header)
  if (!given)
    return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * A webhook event, as read from Boxtal's body: `WebhookEventPayload` in
 * Boxtal's OpenAPI document (a `BaseResponse` with `id`, `type`,
 * `shippingOrderId`, `shipmentExternalId` and `payload.documents` or
 * `payload.trackings`). The older `ShippingDocumentEvent` shape puts
 * `documents` and `trackings` at the top level: both are read.
 */
export interface BoxtalWebhookEvent {
  id: string
  /** `DOCUMENT_CREATED`, `TRACKING_CHANGED`, or a type this package does not know. */
  type: string
  timestamp?: string
  /** Boxtal's shipping order id. */
  shippingOrderId: string
  /** The shipment's external id: the Medusa fulfilment id this package sent. */
  shipmentExternalId: string
  documents?: ShippingDocument[]
  trackings?: PackageTracking[]
}

const ID = /^[\w.:-]{1,128}$/
const TYPE = /^[A-Z][A-Z0-9_]{0,63}$/

/** Reads an event from its raw (already authenticated) bytes. Throws a message naming what is wrong, never a value. */
export function parseBoxtalEvent(rawBody: Buffer): BoxtalWebhookEvent {
  let body: unknown
  try {
    body = JSON.parse(rawBody.toString('utf8'))
  }
  catch {
    throw new Error('The body is not JSON.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new Error('The body is not a JSON object.')
  const event = body as Record<string, unknown>
  for (const [field, pattern] of [['id', ID], ['type', TYPE], ['shippingOrderId', ID], ['shipmentExternalId', ID]] as const) {
    if (typeof event[field] !== 'string' || !pattern.test(event[field] as string))
      throw new Error(`The event's ${field} is missing or malformed.`)
  }
  const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
  const list = (name: 'documents' | 'trackings'): unknown[] | undefined => {
    const value = payload[name] ?? event[name]
    if (value === undefined || value === null)
      return undefined
    if (!Array.isArray(value))
      throw new Error(`The event's ${name} is not a list.`)
    return value
  }
  const documents = list('documents')?.map((entry) => {
    const document = (entry ?? {}) as Record<string, unknown>
    if (typeof document.type !== 'string' || document.type.length > 32)
      throw new Error('A document of the event has no type.')
    return {
      type: document.type,
      ...(typeof document.format === 'string' && document.format.length <= 32 ? { format: document.format } : {}),
      ...(typeof document.url === 'string' ? { url: document.url } : {}),
    } as ShippingDocument
  })
  const trackings = list('trackings') as PackageTracking[] | undefined
  return {
    id: event.id as string,
    type: event.type as string,
    ...(typeof event.timestamp === 'string' && event.timestamp.length <= 64 ? { timestamp: event.timestamp } : {}),
    shippingOrderId: event.shippingOrderId as string,
    shipmentExternalId: event.shipmentExternalId as string,
    ...(documents ? { documents } : {}),
    ...(trackings ? { trackings } : {}),
  }
}
