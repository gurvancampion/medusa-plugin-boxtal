/**
 * A local stand-in for Boxtal's API v3, for tests and development. A plain
 * Node HTTP server on loopback, with no Medusa dependency: it authenticates
 * like Boxtal (Basic `accessKey:secretKey`, or a Bearer token from
 * `POST /iam/account-app/token`), answers the documented success shapes of
 * the routes the plugin uses, and records every call it receives.
 *
 * Failures are scripted per request: `script(method, path, behaviour, match?)` queues
 * a one-shot behaviour that the next matching request consumes (hang past the
 * client's time limit, drop the connection, answer a status, answer a
 * malformed 200, answer late). `match.query` narrows it to requests carrying
 * those query parameters, such as one carrier's point search
 * (`{ shippingOfferCode: 'MONR-CpourToi' }`).
 *
 * Documents: an order's label is ready once an event announces it
 * (`sendEvent`) or `readyDocuments()` says so without an event (a lost
 * event). The document list then gives a link shaped like Boxtal's signed
 * links, served by the stand-in itself (unauthenticated, like Boxtal's
 * document host), with a small valid PDF.
 *
 * Events: `sendEvent()` posts a signed webhook event (`x-bxt-signature`,
 * HMAC-SHA256 of the body in hex) to a callback URL, as Boxtal does, and
 * redelivers it on a non-2xx answer after the given delays (Boxtal's are a
 * minute and more: tests pass shorter ones). `replayEvent()` sends the same
 * bytes again. The subscription routes (`/shipping/v3.1/subscription`) are
 * held in memory: an event goes to the `webhook` option's callback, else to
 * every active subscription of its type.
 *
 * Pickup points: `GET /shipping/v3.2/parcel-point-by-shipping-offer`
 * answers eight made-up points around the place searched, for the pickup
 * offers it knows (`STAND_IN_PICKUP_OFFERS`, `./parcel-points`), with codes a
 * test can compute (`standInParcelPointCode`). `withdrawParcelPoint(code)`
 * makes a point disappear from every later answer (a point that closed),
 * until `reset()`.
 *
 * Quotation: `GET /api/v1/cotation` answers Boxtal's API v1 XML quotation,
 * authenticated with the `v1` keys (default: the same keys), with made-up
 * prices that depend on the route, the destination postcode and the weight
 * (`standInQuotePrice`, `./quotes`). `setQuote(offerCode, null)` leaves an
 * offer out of every later quotation, `setQuote(offerCode, { taxInclusive,
 * days })` sets its price and delay, until `reset()`. A script on that path makes it hang,
 * fail or answer another body (`raw`).
 *
 * Control: `calls()`, `orders()`, `script()`, `sendEvent()`, `replayEvent()`,
 * `deliveries()`, `readyDocuments()`, `withdrawParcelPoint()`, `setQuote()` and `reset()` in-process; over HTTP (for
 * a stand-in started from the CLI) `GET` and `DELETE /__stand-in/calls`,
 * `GET /__stand-in/orders`, `POST /__stand-in/script`, `DELETE
 * /__stand-in/script` (drops the scripts not consumed yet), `POST
 * /__stand-in/events`, `POST /__stand-in/events/replay`, `GET
 * /__stand-in/deliveries`, `POST /__stand-in/orders/{id}/documents`,
 * `POST /__stand-in/parcel-points/withdraw` (`{ "code" }`), `POST
 * /__stand-in/quotes` (`{ "offer", "quoted": false }`, or `{ "offer",
 * "taxInclusive", "days"? }`; `DELETE` forgets them all).
 * Control requests are neither authenticated nor recorded.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { PackageTracking, PackageTrackingStatus, ShippingOrder } from '../boxtal/types'
import type { StandInQuoteOverride } from './quotes'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { signBoxtalPayload } from '../boxtal/webhook'
import { isStandInParcelPointCode, standInParcelPoints } from './parcel-points'
import { answerCotation, quoteErrorXml, quoteUnauthorizedXml } from './quotes'
import { samplePdf } from './sample-pdf'

export * from './parcel-points'
export * from './quotes'

export interface BoxtalStandInOptions {
  /** The credentials it accepts. Made-up strings: it is not Boxtal. */
  accessKey: string
  secretKey: string
  /** Port on 127.0.0.1. Default 0: a free port, read back from `port`. */
  port?: number
  /**
   * Where events go and the secret they are signed with, as a subscription
   * would set them. Without it, events go to the subscriptions created
   * through the API, or to the `callbackUrl` given to `sendEvent`.
   */
  webhook?: { secret: string, callbackUrl?: string }
  /** The API v1 keys `GET /api/v1/cotation` accepts. Default: `accessKey` and `secretKey`. */
  v1?: { accessKey: string, secretKey: string }
}

/** One request the stand-in received, as a test may compare it. */
export interface RecordedCall {
  method: string
  /** Path without the query. */
  path: string
  query: Record<string, string[]>
  /** The parsed JSON body, or undefined. */
  body: unknown
  /** Whether the request carried valid credentials. */
  authenticated: boolean
  /** Whether the request carried an authorization header at all (a document fetch must not). */
  authorization: boolean
  /** The status the stand-in answered; null when a script left it without an answer (hang, drop). */
  status: number | null
  /** The scripted behaviour this request consumed, if any. */
  scripted?: StandInBehaviour['kind']
}

/**
 * A scripted behaviour for one request. `create` says whether a shipping
 * order is still created behind the failure (as when Boxtal created it and
 * the answer was lost): default true for `hang`, `drop`, `malformed` and
 * `unsavable`, false for `status`.
 *
 * - `hang`: never answers (until `reset()` or `close()`): the client times out.
 * - `drop`: closes the connection without an answer.
 * - `status`: answers `status` with `body` (default: Boxtal's error shape).
 * - `malformed`: answers 200 with a body that holds no shipping order.
 * - `delay`: answers normally after `ms` milliseconds.
 * - `delay`: does the work at once (an order is created) and answers
 *   `ms` milliseconds later: Boxtal slow to answer.
 * - `unsavable`: answers the created order normally, with a shipment id
 *   holding a NUL character, which Postgres refuses to store in JSON: a
 *   success whose save fails.
 *
 * For the document link (`GET /shipping-label/...`, which needs no
 * credentials): `redirect` (a 302 to `location`), `raw` (`status`, default
 * 200, with `contentType` and a text `body`), `oversized` (a PDF-looking
 * body of `bytes` bytes).
 */
export type StandInBehaviour
  = | { kind: 'hang', create?: boolean }
    | { kind: 'drop', create?: boolean }
    | { kind: 'status', status: number, body?: unknown, create?: boolean }
    | { kind: 'malformed', create?: boolean }
    | { kind: 'delay', ms: number }
    | { kind: 'unsavable' }
    | { kind: 'redirect', location: string, status?: number }
    | { kind: 'raw', status?: number, contentType?: string, body: string }
    | { kind: 'oversized', bytes: number }

/** A shipping order the stand-in holds, with what it was created from. */
export interface StandInOrder extends ShippingOrder {
  externalId?: string
  shippingOfferCode: string
  /** The label format asked for, if any. */
  labelType?: string
  /** True once its documents exist (an event announced them, or `readyDocuments`). */
  documentsReady: boolean
  /** The parcel's tracking as `GET .../tracking` answers it, once a status was set (`setTracking`, a tracking event). */
  tracking?: PackageTracking
}

/** A tracking status to set on an order (`setTracking`, a `TRACKING_CHANGED` event, the control route). */
export interface StandInTrackingInput {
  status: PackageTrackingStatus | string
  /** The carrier's time, as Boxtal writes it (`2024-02-24 12:00:00`). Default: now, in that format (UTC). */
  at?: string
  message?: string
  /** Default: one derived from the order id, kept once set. */
  trackingNumber?: string
  /** Default: the `externalId` the order was created with; `null` leaves it out (a tracking that names no parcel). */
  packageExternalId?: string | null
}

/** An event to send. `shippingOrderId` names an order the stand-in holds. */
export interface StandInEventInput {
  /** Default `DOCUMENT_CREATED`. Another type is sent as it is, with `payload`. */
  type?: string
  shippingOrderId: string
  /** Default: the `externalId` the order was created with. */
  shipmentExternalId?: string
  /** Default: a new id. */
  id?: string
  /** Default: the `webhook` option's callback, else the active subscriptions of the type. */
  callbackUrl?: string
  /** `valid` (default), `wrong` (signed with another secret) or `none` (no header). */
  signature?: 'valid' | 'wrong' | 'none'
  /** Delays before each redelivery after a non-2xx answer or no answer. Default none. */
  retryDelaysMs?: number[]
  /**
   * The event's `payload`. Default for `DOCUMENT_CREATED`: the order's
   * documents; for `TRACKING_CHANGED`: the order's tracking, after `status`
   * (with `at`, `message`) is set on it as `setTracking` does.
   */
  payload?: Record<string, unknown>
  /** For `TRACKING_CHANGED`: the status the carrier reports now. */
  status?: PackageTrackingStatus | string
  /** For `TRACKING_CHANGED`: the carrier's time of `status`. */
  at?: string
  /** For `TRACKING_CHANGED`: the carrier's message. */
  message?: string
  /**
   * Builds and signs the event but does not deliver it: `replayEvent(eventId)`
   * delivers it later, as an event Boxtal sends late, after newer ones.
   */
  hold?: boolean
  /** Bytes appended to the body, after the JSON, to make it larger (an oversized event). */
  padding?: number
  /** Sends the event without its own `timestamp`: with a `payload` whose statuses have no `trackingDateTime`, a status Boxtal gave no time for. */
  undated?: boolean
}

/** One delivery of an event: the callback's status (null without an answer) and how long it took. */
export interface StandInDelivery {
  eventId: string
  type: string
  attempt: number
  status: number | null
  ms: number
  at: string
  /** The callback's answer body, parsed when JSON. */
  body?: unknown
}

export interface StandInSubscription {
  id: number
  eventType: string
  callbackUrl: string
  webhookSecret: string
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED'
  createdAt: string
}

export interface BoxtalStandIn {
  /** `http://127.0.0.1:<port>`: the `apiUrl` to give the plugin. */
  readonly url: string
  readonly port: number
  /** The calls received so far, oldest first; filtered by method and path when given. */
  calls: (filter?: { method?: string, path?: string | RegExp }) => RecordedCall[]
  /** The shipping orders created so far, oldest first, with their `externalId`: what Boxtal's dashboard would show. */
  orders: () => StandInOrder[]
  /**
   * Queues a behaviour for the next request with this method whose path is
   * `path` (or matches it), and, with `match.query`, whose query has each of
   * those parameters with that value. Scripts are consumed in the order they
   * were added.
   */
  script: (method: string, path: string | RegExp, behaviour: StandInBehaviour, match?: StandInScriptMatch) => void
  /**
   * Sends a signed webhook event and answers its first delivery; the
   * redeliveries (`retryDelaysMs`) go on in the background, listed by
   * `deliveries()`. A `DOCUMENT_CREATED` event makes the order's documents
   * ready first.
   */
  sendEvent: (input: StandInEventInput) => Promise<StandInDelivery>
  /** Sends an event sent before once more, the same bytes and signature. */
  replayEvent: (eventId: string) => Promise<StandInDelivery>
  /** Every delivery so far, oldest first. */
  deliveries: () => StandInDelivery[]
  /** Forgets the recorded calls only (the orders, scripts and subscriptions stay). */
  clearCalls: () => void
  /** Makes the order's documents ready without an event: as if Boxtal's event was lost. */
  readyDocuments: (shippingOrderId: string) => void
  /** Leaves this pickup point out of every later search answer (a point that closed), until `reset()`. */
  withdrawParcelPoint: (code: string) => void
  /** What every later quotation says of this offer (`CHRP-Chrono18`): `null` leaves it out, else its price and delay; until `reset()`. */
  setQuote: (offerCode: string, quote: StandInQuoteOverride) => void
  /**
   * Sets the parcel's tracking status without an event (as if Boxtal's event
   * was lost): `GET .../tracking` answers it, the previous status moves into
   * `history`. Returns the tracking.
   */
  setTracking: (shippingOrderId: string, input: StandInTrackingInput) => PackageTracking
  /**
   * Walks the order's parcel through a carrier's statuses, one signed
   * `TRACKING_CHANGED` event every `stepMs` (default 2000), as Boxtal's test
   * environment does every 20 minutes: `ANNOUNCED`, `SHIPPED`, `IN_TRANSIT`,
   * then `OUT_FOR_DELIVERY` (or `REACHED_DELIVERY_PICKUP_POINT` with
   * `pickup`), then `DELIVERED`. Sends `DOCUMENT_CREATED` first when the
   * documents are not ready, unless `documents` is false. Returns the
   * statuses it will send; `reset()` stops it.
   */
  simulateCarrier: (shippingOrderId: string, input?: { stepMs?: number, pickup?: boolean, documents?: boolean, callbackUrl?: string }) => string[]
  /** Forgets the recorded calls, the shipping orders, the scripts, the subscriptions and the deliveries, stops pending redeliveries, and drops hanging requests. */
  reset: () => void
  close: () => Promise<void>
}

interface Answer {
  status: number
  /** A JSON body. */
  body?: unknown
  /** Or raw bytes, with their content type. */
  raw?: Buffer
  contentType?: string
  headers?: Record<string, string>
}

/** Narrows a script to some requests of its method and path. */
export interface StandInScriptMatch {
  /** Query parameters the request must carry, each with exactly this value. */
  query?: Record<string, string>
}

interface Script { method: string, path: string | RegExp, behaviour: StandInBehaviour, query?: Record<string, string> }

const CREATES_BY_DEFAULT: Record<StandInBehaviour['kind'], boolean> = {
  hang: true,
  drop: true,
  malformed: true,
  unsavable: true,
  status: false,
  delay: true,
  redirect: false,
  raw: false,
  oversized: false,
}

interface Context {
  method: string
  path: string
  params: string[]
  body: unknown
  query: URLSearchParams
}

interface Route {
  method: string
  pattern: RegExp
  handle: (context: Context) => Answer
}

const MAX_BODY_BYTES = 1_000_000
const CONTROL_PREFIX = '/__stand-in/'
/** Boxtal's API v1 (the quotation), beside API v3 on the same port. */
const V1_PREFIX = '/api/v1/'
/** The path of document links, as on Boxtal's document host (`<id>_bordereau_1.pdf`). */
const DOCUMENT_PATH = /^\/shipping-label\/([\w-]+)_bordereau(?:_\d+)?\.pdf$/
/** The path of the carrier's public tracking page the stand-in's tracking links point at. */
const TRACKING_PATH = /^\/track\/([\w.-]+)$/

export async function startBoxtalStandIn(options: BoxtalStandInOptions): Promise<BoxtalStandIn> {
  const basic = (accessKey: string, secretKey: string) => Buffer.from(`Basic ${Buffer.from(`${accessKey}:${secretKey}`).toString('base64')}`)
  const expected = basic(options.accessKey, options.secretKey)
  const expectedV1 = basic(options.v1?.accessKey ?? options.accessKey, options.v1?.secretKey ?? options.secretKey)
  const isV1Basic = (header: string | undefined) => {
    const given = Buffer.from(header ?? '')
    return given.length === expectedV1.length && timingSafeEqual(given, expectedV1)
  }
  const tokens = new Set<string>()
  const orders = new Map<string, StandInOrder>()
  const withdrawn = new Set<string>()
  const quotes = new Map<string, StandInQuoteOverride>()
  let recorded: RecordedCall[] = []
  let scripts: Script[] = []
  const hanging = new Set<ServerResponse>()
  let orderCount = 0
  const subscriptions = new Map<number, StandInSubscription>()
  let deliveries: StandInDelivery[] = []
  const sentEvents = new Map<string, { type: string, body: Buffer, targets: { url: string, signature?: string }[] }>()
  const timers = new Set<NodeJS.Timeout>()
  let subscriptionCount = 0
  // Signs the stand-in's document links, like Boxtal's signed URLs.
  const linkKey = randomBytes(32)
  let baseUrl = ''

  const timestamp = () => new Date().toISOString()
  const ok = (body: Record<string, unknown>): Answer => ({ status: 200, body: { status: 200, timestamp: timestamp(), ...body } })
  const refused = (code: string, status = 422, parameters: unknown = []): Answer =>
    ({ status, body: { status, timestamp: timestamp(), errors: [{ code, parameters }] } })

  // The documented shape of a shipping order, without what the stand-in keeps for itself.
  const shown = ({ externalId: _externalId, shippingOfferCode: _code, labelType: _label, documentsReady: _ready, tracking: _tracking, ...order }: StandInOrder): ShippingOrder => ({ ...order })

  const linkSignature = (orderId: string, expires: string) => createHmac('sha256', linkKey).update(`${orderId}:${expires}`).digest('base64url')
  // An order's documents, with a link shaped like Boxtal's (freshly signed, 31 days).
  const documentsOf = (order: StandInOrder) => {
    if (!order.documentsReady)
      return []
    const expires = String(Math.floor(Date.now() / 1000) + 31 * 86_400)
    const url = `${baseUrl}/shipping-label/${order.id}_bordereau_1.pdf?Expires=${expires}&Signature=${linkSignature(order.id, expires)}&Key-Pair-Id=STANDIN`
    return [{ url, type: 'LABEL', format: order.labelType ?? 'PDF_A4' }]
  }
  const subscriptionShown = (subscription: StandInSubscription) => ({ ...subscription, appId: 'app-stand-in' })

  // The carrier's time as Boxtal's example writes it: `2024-02-24 12:00:00`.
  const carrierStamp = (date = new Date()) => date.toISOString().slice(0, 19).replace('T', ' ')
  const FINAL = new Set(['DELIVERED', 'RETURNED'])
  // Sets the parcel's status; `history` carries the current status first followed by previous ones, as Boxtal's API does.
  const setTracking = (shippingOrderId: string, input: StandInTrackingInput): PackageTracking => {
    const order = orders.get(shippingOrderId)
    if (!order)
      throw new Error(`The stand-in holds no shipping order ${shippingOrderId}.`)
    if (typeof input?.status !== 'string' || !input.status)
      throw new Error('Expected a tracking status.')
    const previous = order.tracking
    const trackingNumber = input.trackingNumber ?? previous?.trackingNumber ?? `SI${order.id.replace(/\D/g, '')}FR`
    const at = input.at ?? carrierStamp()
    const packageExternalId = input.packageExternalId === undefined ? order.externalId : input.packageExternalId
    const entry = {
      trackingDateTime: at,
      status: input.status as PackageTrackingStatus,
      ...(input.message ? { message: input.message } : {}),
      location: null,
      isFinal: FINAL.has(input.status),
    }
    order.tracking = {
      status: input.status as PackageTrackingStatus,
      packageId: `${order.id}-1`,
      ...(packageExternalId ? { packageExternalId } : {}),
      trackingNumber,
      packageTrackingUrl: `${baseUrl}/track/${encodeURIComponent(trackingNumber)}`,
      trackingDateTime: at,
      isFinal: FINAL.has(input.status),
      ...(input.message ? { message: input.message } : {}),
      history: [entry, ...((previous?.history ?? []) as unknown[])],
    }
    return structuredClone(order.tracking)
  }
  // The carrier's public tracking page the link points at: a small HTML page, no credentials.
  const trackingPage = (number: string): Answer => {
    const order = [...orders.values()].find(candidate => candidate.tracking?.trackingNumber === number)
    if (!order?.tracking)
      return { status: 404, raw: Buffer.from('<!doctype html><title>Unknown parcel</title><p>No parcel with this number.</p>'), contentType: 'text/html; charset=utf-8' }
    const escape = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
    const entries = (order.tracking.history?.length ? order.tracking.history : [order.tracking]) as PackageTracking[]
    const rows = entries
      .map(entry => `<li>${escape(String(entry.trackingDateTime ?? ''))} ${escape(String(entry.status))}${entry.message ? `: ${escape(entry.message)}` : ''}</li>`).join('')
    return { status: 200, raw: Buffer.from(`<!doctype html><title>Parcel ${escape(number)}</title><h1>Parcel ${escape(number)} (Boxtal stand-in)</h1><p>Status: ${escape(order.tracking.status)}</p><ol>${rows}</ol>`), contentType: 'text/html; charset=utf-8' }
  }

  const withOrder = (id: string | undefined, then: (order: StandInOrder) => Answer, missing = 'InvalidRequestException'): Answer => {
    const order = id ? orders.get(id) : undefined
    return order ? then(order) : refused(missing)
  }

  const routes: Route[] = [
    {
      method: 'POST',
      pattern: /^\/shipping\/v3\.1\/shipping-order$/,
      handle: ({ body }) => {
        const request = (body ?? {}) as {
          shippingOfferCode?: unknown
          labelType?: unknown
          shipment?: {
            externalId?: unknown
            pickupPointCode?: unknown
            fromAddress?: { location?: { countryIsoCode?: unknown } }
            toAddress?: { location?: { countryIsoCode?: unknown } }
          }
        }
        if (typeof request.shippingOfferCode !== 'string' || !request.shippingOfferCode)
          return refused('ValidationException', 422, [{ code: 'ValidationException.AtLeastOneExists', field: 'shippingOfferCode', message: 'missing value', value: null, parameters: ['shippingOfferCode', 'shippingOfferId'] }])
        if (!request.shipment || typeof request.shipment !== 'object')
          return refused('ValidationException', 422, [{ code: 'ValidationException.NotNull', field: 'shipment', message: 'missing value', value: null, parameters: [] }])
        // When addresses are supplied, require `location.countryIsoCode` (as
        // Boxtal's test environment does: sending `country` instead is refused 422).
        const missingCountries: { code: string, field: string, message: string, value: null, parameters: string[] }[] = []
        for (const side of ['fromAddress', 'toAddress'] as const) {
          const address = request.shipment[side]
          if (address && typeof address === 'object') {
            const iso = address.location?.countryIsoCode
            if (typeof iso !== 'string' || !iso.trim()) {
              missingCountries.push({
                code: 'ValidationException.NotBlank',
                field: `shipment.${side}.location.countryIsoCode`,
                message: 'missing value',
                value: null,
                parameters: [],
              })
            }
          }
        }
        if (missingCountries.length)
          return refused('ValidationException', 422, missingCountries)
        if (request.shipment.pickupPointCode !== undefined && request.shipment.pickupPointCode !== null && request.shipment.pickupPointCode !== '') {
          const code = request.shipment.pickupPointCode
          if (typeof code !== 'string' || withdrawn.has(code) || !isStandInParcelPointCode(code, request.shippingOfferCode))
            return refused('RequestValidationException', 422, [{ code: 'ValidationException.PickupPointCode', field: 'shipment.pickupPointCode', value: 'Invalid shipment.pickupPointCode' }])
        }
        orderCount += 1
        const order: StandInOrder = {
          id: `STANDIN${String(orderCount).padStart(8, '0')}`,
          status: 'PENDING',
          shipmentId: String(100000 + orderCount),
          deliveryPriceExclTax: { value: 4.3, currency: 'EUR' },
          insurancePriceExclTax: null,
          estimatedDeliveryDate: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10),
          expectedTakingOverDate: new Date().toISOString().slice(0, 10),
          shippingOfferCode: request.shippingOfferCode,
          ...(typeof request.labelType === 'string' ? { labelType: request.labelType } : {}),
          documentsReady: false,
          ...(typeof request.shipment.externalId === 'string' ? { externalId: request.shipment.externalId } : {}),
        }
        orders.set(order.id, order)
        return ok({ content: shown(order) })
      },
    },
    {
      method: 'GET',
      pattern: /^\/shipping\/v3\.1\/shipping-order\/([^/]+)$/,
      handle: ({ params }) => withOrder(params[0], order => ok({ content: shown(order) }), 'ShippingOrderNotFoundException'),
    },
    {
      method: 'DELETE',
      pattern: /^\/shipping\/v3\.1\/shipping-order\/([^/]+)$/,
      handle: ({ params }) => withOrder(params[0], (order) => {
        if (order.status === 'CANCELLED')
          return refused('InvalidRequestException', 422)
        order.status = 'CANCELLED'
        return ok({ content: shown(order) })
      }),
    },
    {
      // No document until an event announced them or `readyDocuments` made
      // them ready. Confirmed against Boxtal's test environment: the
      // answer uses `content`.
      method: 'GET',
      pattern: /^\/shipping\/v3\.1\/shipping-order\/([^/]+)\/shipping-document$/,
      handle: ({ params }) => withOrder(params[0], order => ok({ content: documentsOf(order) })),
    },
    {
      method: 'GET',
      pattern: /^\/shipping\/v3\.1\/subscription$/,
      handle: () => ok({ content: [...subscriptions.values()].map(subscriptionShown) }),
    },
    {
      method: 'POST',
      pattern: /^\/shipping\/v3\.1\/subscription$/,
      handle: ({ body }) => {
        const input = (body ?? {}) as Partial<StandInSubscription>
        const missing = (['eventType', 'callbackUrl', 'webhookSecret'] as const).find(field => typeof input[field] !== 'string' || !input[field])
        if (missing)
          return refused('ValidationException', 422, [{ code: 'ValidationException.NotNull', field: missing, message: 'missing value', value: null, parameters: [] }])
        if (input.eventType !== 'DOCUMENT_CREATED' && input.eventType !== 'TRACKING_CHANGED')
          return refused('ValidationException', 422, [{ code: 'ValidationException.InvalidValue', field: 'eventType', message: 'invalid value', value: String(input.eventType), parameters: [] }])
        subscriptionCount += 1
        const subscription: StandInSubscription = {
          id: subscriptionCount,
          eventType: input.eventType,
          callbackUrl: input.callbackUrl!,
          webhookSecret: input.webhookSecret!,
          status: 'ACTIVE',
          createdAt: timestamp(),
        }
        subscriptions.set(subscription.id, subscription)
        return ok({ content: subscriptionShown(subscription) })
      },
    },
    {
      method: 'PUT',
      pattern: /^\/shipping\/v3\.1\/subscription\/([^/]+)$/,
      handle: ({ params, body }) => {
        const subscription = subscriptions.get(Number(params[0]))
        if (!subscription)
          return refused('SubscriptionNotFoundException', 422)
        const input = (body ?? {}) as Partial<StandInSubscription>
        if (input.webhookSecret !== undefined && input.webhookSecret !== null) {
          return refused('ValidationException', 422, [{
            code: 'ValidationException.Null',
            field: 'webhookSecret',
            message: 'field cannot be modified using this endpoint, please use dedicated endpoint instead',
            value: null,
            parameters: [],
          }])
        }
        for (const field of ['eventType', 'callbackUrl'] as const) {
          if (typeof input[field] === 'string' && input[field])
            subscription[field] = input[field]!
        }
        return ok({ content: subscriptionShown(subscription) })
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/shipping\/v3\.1\/subscription\/([^/]+)$/,
      handle: ({ params }) => {
        const id = Number(params[0])
        const subscription = subscriptions.get(id)
        if (!subscription)
          return refused('SubscriptionNotFoundException', 422)
        subscriptions.delete(id)
        return ok({ content: subscriptionShown(subscription) })
      },
    },
    {
      // Made-up points around the place searched (`./parcel-points`).
      // Real Boxtal answers 400 ValidationException for missing/invalid query params.
      method: 'GET',
      pattern: /^\/shipping\/v3\.2\/parcel-point-by-shipping-offer$/,
      handle: ({ query }) => {
        for (const field of ['shippingOfferCode', 'operationType', 'countryIsoCode'] as const) {
          if (!query.get(field)?.trim())
            return refused('ValidationException', 400, [{ code: 'ValidationException.NotBlank', field, message: `Conversion exception : '${field}' cannot be converted.`, value: null, parameters: [] }])
        }
        if (query.get('operationType') !== 'ARRIVAL' && query.get('operationType') !== 'DEPARTURE')
          return refused('ValidationException', 400, [{ code: 'ValidationException.InvalidValue', field: 'operationType', value: query.get('operationType'), parameters: [] }])
        if (!/^[A-Z]{2}$/i.test(query.get('countryIsoCode')!))
          return refused('ValidationException', 400, [{ code: 'ValidationException.InvalidValue', field: 'countryIsoCode', value: query.get('countryIsoCode'), parameters: [] }])
        if (!query.get('postalCode')?.trim() && !query.get('city')?.trim())
          return refused('ValidationException', 400, [{ code: 'ValidationException.NotBlank', field: 'postalCode', value: null, parameters: [] }])
        const points = standInParcelPoints({
          shippingOfferCode: query.get('shippingOfferCode')!,
          countryIsoCode: query.get('countryIsoCode')!,
          postalCode: query.get('postalCode') ?? undefined,
          city: query.get('city') ?? undefined,
          street: query.get('street') ?? undefined,
          withdrawn,
        })
        if (!points)
          return refused('ValidationException', 400, [{ code: 'ValidationException.ValidShippingOfferCode', field: 'shippingOfferCode', value: query.get('shippingOfferCode'), parameters: [] }])
        return ok({ content: points })
      },
    },
    {
      // Confirmed against Boxtal's test environment: 200 with an empty
      // `content` list until the carrier announces the parcel; 422
      // `ShippingOrderNotFoundException` when no such order exists.
      method: 'GET',
      pattern: /^\/shipping\/v3\.1\/shipping-order\/([^/]+)\/tracking$/,
      handle: ({ params }) => withOrder(params[0], order => ok({ content: order.tracking ? [structuredClone(order.tracking)] : [] }), 'ShippingOrderNotFoundException'),
    },
  ]

  const isBasic = (header: string | undefined) => {
    if (!header)
      return false
    const given = Buffer.from(header)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  const authenticate = (header: string | undefined) => {
    if (isBasic(header))
      return true
    const token = header?.match(/^Bearer (.+)$/)?.[1]
    return !!token && tokens.has(token)
  }

  // Boxtal's API v1: XML, its own keys.
  const dispatchV1 = (method: string, path: string, query: URLSearchParams, authorization: string | undefined): Answer => {
    const xml = (status: number, text: string): Answer => ({ status, raw: Buffer.from(text), contentType: 'application/xml; charset=utf-8' })
    if (!isV1Basic(authorization))
      return xml(401, quoteUnauthorizedXml())
    if (method === 'GET' && path === `${V1_PREFIX}cotation`) {
      const answer = answerCotation(query, quotes)
      return xml(answer.status, answer.xml)
    }
    return xml(404, quoteErrorXml('not_found', 'No such API v1 route.'))
  }

  const dispatch = (request: IncomingMessage, path: string, body: unknown, query: URLSearchParams): Answer => {
    const method = request.method ?? 'GET'
    const authorization = request.headers.authorization
    if (path.startsWith(V1_PREFIX))
      return dispatchV1(method, path, query, authorization)

    if (method === 'POST' && path === '/iam/account-app/token') {
      if (!isBasic(authorization))
        return { status: 401, raw: Buffer.alloc(0) }
      const accessToken = randomUUID()
      tokens.add(accessToken)
      return { status: 200, body: { accessToken, tokenType: 'Bearer', expiresIn: 3600 } }
    }

    if (!authenticate(authorization))
      return { status: 401, raw: Buffer.alloc(0) }

    for (const route of routes) {
      const match = route.method === method ? path.match(route.pattern) : null
      if (match)
        return route.handle({ method, path, params: match.slice(1).map(decodeURIComponent), body, query })
    }
    return refused('NotFoundException', 404)
  }

  const send = (response: ServerResponse, answer: Answer) => {
    if (answer.raw !== undefined) {
      response.writeHead(answer.status, { 'content-type': answer.contentType ?? 'application/octet-stream', 'content-length': String(answer.raw.length), ...answer.headers })
      response.end(answer.raw)
      return
    }
    const text = answer.body === undefined ? '' : JSON.stringify(answer.body)
    response.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
    response.end(text)
  }

  const takeScript = (method: string, path: string, query: URLSearchParams): StandInBehaviour | undefined => {
    const index = scripts.findIndex(script => script.method === method
      && (typeof script.path === 'string' ? script.path === path : script.path.test(path))
      && Object.entries(script.query ?? {}).every(([name, value]) => query.get(name) === value))
    if (index < 0)
      return undefined
    const [script] = scripts.splice(index, 1)
    return script!.behaviour
  }

  // Runs a scripted behaviour: returns the answer to send, or null when the
  // request is left without one (hang, drop). `normal` runs the route as if
  // nothing was scripted, which creates the order behind a lost answer.
  const scripted = (behaviour: StandInBehaviour, response: ServerResponse, normal: () => Answer): Answer | null | Promise<Answer> => {
    const create = 'create' in behaviour && behaviour.create !== undefined ? behaviour.create : CREATES_BY_DEFAULT[behaviour.kind]
    switch (behaviour.kind) {
      case 'delay': {
        // The work is done at once; only the answer is late.
        const answer = normal()
        return new Promise(resolve => setTimeout(() => resolve(answer), behaviour.ms))
      }
      case 'unsavable': {
        const answer = normal()
        const content = (answer.body as { content?: { shipmentId?: string } } | undefined)?.content
        if (content)
          content.shipmentId = `${content.shipmentId ?? ''}\u0000`
        return answer
      }
      case 'hang':
        if (create)
          normal()
        hanging.add(response)
        response.on('close', () => hanging.delete(response))
        return null
      case 'drop':
        if (create)
          normal()
        response.socket?.destroy()
        return null
      case 'malformed':
        if (create)
          normal()
        return { status: 200, body: { status: 200, timestamp: timestamp(), content: { message: 'not a shipping order' } } }
      case 'status':
        if (create)
          normal()
        return { status: behaviour.status, body: behaviour.body ?? { status: behaviour.status, timestamp: timestamp(), errors: [{ code: behaviour.status >= 500 ? 'InternalServerError' : 'ValidationException', parameters: null }] } }
      case 'redirect':
        return { status: behaviour.status ?? 302, raw: Buffer.alloc(0), headers: { location: behaviour.location } }
      case 'raw':
        return { status: behaviour.status ?? 200, raw: Buffer.from(behaviour.body), contentType: behaviour.contentType ?? 'text/plain' }
      case 'oversized': {
        const bytes = Buffer.alloc(Math.max(behaviour.bytes, 8), 0x20)
        bytes.write('%PDF-1.4\n', 'latin1')
        return { status: 200, raw: bytes, contentType: 'application/pdf' }
      }
    }
  }

  // The document link: no credentials (a signed URL), like Boxtal's document
  // host. A wrong or expired signature is refused with 403.
  const serveDocument = (orderId: string, query: URLSearchParams): Answer => {
    const order = orders.get(orderId)
    const expires = query.get('Expires') ?? ''
    const signature = Buffer.from(query.get('Signature') ?? '')
    const expected = Buffer.from(order ? linkSignature(order.id, expires) : '')
    if (!order || !order.documentsReady || signature.length !== expected.length || !timingSafeEqual(signature, expected) || Number(expires) * 1000 < Date.now())
      return { status: 403, raw: Buffer.from('<Error><Code>AccessDenied</Code></Error>'), contentType: 'application/xml' }
    return { status: 200, raw: samplePdf(`Boxtal stand-in label ${order.id} for ${order.externalId ?? 'no external id'}`), contentType: 'application/pdf' }
  }

  // --- Events -------------------------------------------------------------

  const targetsFor = (type: string, input: StandInEventInput): { url: string, secret: string }[] => {
    if (input.callbackUrl) {
      const secret = options.webhook?.secret ?? [...subscriptions.values()].find(subscription => subscription.eventType === type)?.webhookSecret
      if (!secret)
        throw new Error('The stand-in has no webhook secret to sign with: start it with `webhook` or create a subscription.')
      return [{ url: input.callbackUrl, secret }]
    }
    if (options.webhook?.callbackUrl)
      return [{ url: options.webhook.callbackUrl, secret: options.webhook.secret }]
    const active = [...subscriptions.values()].filter(subscription => subscription.eventType === type && subscription.status === 'ACTIVE')
    if (!active.length)
      throw new Error(`No callback for ${type}: pass callbackUrl, start the stand-in with webhook.callbackUrl, or create a subscription.`)
    return active.map(subscription => ({ url: subscription.callbackUrl, secret: subscription.webhookSecret }))
  }

  const deliver = async (eventId: string, type: string, body: Buffer, target: { url: string, signature?: string }, attempt: number): Promise<StandInDelivery> => {
    const started = Date.now()
    let status: number | null = null
    let answerBody: unknown
    try {
      const response = await fetch(target.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(target.signature ? { 'x-bxt-signature': target.signature } : {}) },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(10_000),
      })
      status = response.status
      const text = await response.text()
      try {
        answerBody = text ? JSON.parse(text) : undefined
      }
      catch {
        answerBody = text
      }
    }
    catch {
      status = null
    }
    const delivery: StandInDelivery = { eventId, type, attempt, status, ms: Date.now() - started, at: new Date(started).toISOString(), ...(answerBody === undefined ? {} : { body: answerBody }) }
    deliveries.push(delivery)
    return delivery
  }

  // The first delivery now, then a redelivery after each delay while the
  // callback does not answer 2xx, as Boxtal does.
  const deliverWithRetries = async (eventId: string, retryDelaysMs: number[]): Promise<StandInDelivery> => {
    const sent = sentEvents.get(eventId)!
    const deliveries_ = await Promise.all(sent.targets.map(target => deliver(eventId, sent.type, sent.body, target, 1)))
    sent.targets.forEach((target, index) => {
      let attempt = 1
      const retry = (delivery: StandInDelivery, delays: number[]) => {
        if ((delivery.status !== null && delivery.status >= 200 && delivery.status < 300) || !delays.length)
          return
        const [delay, ...rest] = delays
        const timer = setTimeout(() => {
          timers.delete(timer)
          attempt += 1
          void deliver(eventId, sent.type, sent.body, target, attempt).then(next => retry(next, rest))
        }, delay)
        timers.add(timer)
      }
      retry(deliveries_[index]!, retryDelaysMs)
    })
    return deliveries_[0]!
  }

  const sendEvent = async (input: StandInEventInput): Promise<StandInDelivery> => {
    const type = input.type ?? 'DOCUMENT_CREATED'
    const order = orders.get(input.shippingOrderId)
    if (!order && !input.shipmentExternalId)
      throw new Error(`The stand-in holds no shipping order ${input.shippingOrderId}.`)
    if (order && type === 'DOCUMENT_CREATED')
      order.documentsReady = true
    if (order && type === 'TRACKING_CHANGED' && input.status && !input.payload)
      setTracking(order.id, { status: input.status, ...(input.at ? { at: input.at } : {}), ...(input.message ? { message: input.message } : {}) })
    const eventId = input.id ?? `evt-${randomUUID()}`
    const payload = input.payload
      ?? (type === 'DOCUMENT_CREATED' && order
        ? { documents: documentsOf(order) }
        : type === 'TRACKING_CHANGED' && order?.tracking ? { trackings: [structuredClone(order.tracking)] } : {})
    const event = {
      status: 200,
      ...(input.undated ? {} : { timestamp: timestamp() }),
      id: eventId,
      type,
      shippingOrderId: input.shippingOrderId,
      shipmentExternalId: input.shipmentExternalId ?? order?.externalId ?? '',
      payload,
    }
    let body = Buffer.from(JSON.stringify(event))
    if (input.padding)
      body = Buffer.concat([body, Buffer.alloc(input.padding, 0x20)])
    const signatureMode = input.signature ?? 'valid'
    const targets = targetsFor(type, input).map(target => ({
      url: target.url,
      ...(signatureMode === 'none' ? {} : { signature: signBoxtalPayload(body, signatureMode === 'wrong' ? `${target.secret}-not-this-one` : target.secret) }),
    }))
    sentEvents.set(eventId, { type, body, targets })
    if (input.hold)
      return { eventId, type, attempt: 0, status: null, ms: 0, at: new Date().toISOString() }
    return await deliverWithRetries(eventId, input.retryDelaysMs ?? [])
  }

  const simulateCarrier = (shippingOrderId: string, input: { stepMs?: number, pickup?: boolean, documents?: boolean, callbackUrl?: string } = {}): string[] => {
    const order = orders.get(shippingOrderId)
    if (!order)
      throw new Error(`The stand-in holds no shipping order ${shippingOrderId}.`)
    const statuses = ['ANNOUNCED', 'SHIPPED', 'IN_TRANSIT', input.pickup ? 'REACHED_DELIVERY_PICKUP_POINT' : 'OUT_FOR_DELIVERY', 'DELIVERED']
    const steps = [...(input.documents !== false && !order.documentsReady ? ['DOCUMENT_CREATED'] : []), ...statuses]
    const stepMs = Math.max(input.stepMs ?? 2000, 50)
    steps.forEach((step, index) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        const event = step === 'DOCUMENT_CREATED'
          ? { shippingOrderId, type: step }
          : { shippingOrderId, type: 'TRACKING_CHANGED', status: step }
        void sendEvent({ ...event, ...(input.callbackUrl ? { callbackUrl: input.callbackUrl } : {}) }).catch(() => {})
      }, index * stepMs)
      timers.add(timer)
    })
    return steps
  }

  const replayEvent = async (eventId: string): Promise<StandInDelivery> => {
    const sent = sentEvents.get(eventId)
    if (!sent)
      throw new Error(`The stand-in sent no event ${eventId}.`)
    const previous = deliveries.filter(delivery => delivery.eventId === eventId).length
    const [first] = await Promise.all(sent.targets.map((target, index) => deliver(eventId, sent.type, sent.body, target, previous + 1 + index)))
    return first!
  }

  const readyDocuments = (shippingOrderId: string) => {
    const order = orders.get(shippingOrderId)
    if (!order)
      throw new Error(`The stand-in holds no shipping order ${shippingOrderId}.`)
    order.documentsReady = true
  }

  const control = async (method: string, path: string, body: unknown): Promise<Answer> => {
    if (path === `${CONTROL_PREFIX}parcel-points/withdraw` && method === 'POST') {
      const code = (body as { code?: unknown } | undefined)?.code
      if (typeof code !== 'string' || !code)
        return { status: 400, body: { message: 'Expected { "code": "<pickup point code>" }.' } }
      withdrawn.add(code)
      return { status: 200, body: { withdrawn: [...withdrawn] } }
    }
    if (path === `${CONTROL_PREFIX}quotes` && method === 'DELETE') {
      quotes.clear()
      return { status: 200, body: { quotes: {} } }
    }
    if (path === `${CONTROL_PREFIX}quotes` && method === 'POST') {
      const { offer, quoted, taxInclusive, days } = (body ?? {}) as { offer?: unknown, quoted?: unknown, taxInclusive?: unknown, days?: unknown }
      const priced = typeof taxInclusive === 'number' && Number.isFinite(taxInclusive) && (days === undefined || Number.isInteger(days))
      if (typeof offer !== 'string' || !offer || (quoted !== false && !priced))
        return { status: 400, body: { message: 'Expected { "offer": "<offer code>", "quoted": false } or { "offer", "taxInclusive": <EUR>, "days"?: <n> }.' } }
      quotes.set(offer, quoted === false ? null : { taxInclusive: taxInclusive as number, ...(days === undefined ? {} : { days: days as number }) })
      return { status: 200, body: { quotes: Object.fromEntries(quotes) } }
    }
    if (path === `${CONTROL_PREFIX}calls`) {
      if (method === 'DELETE') {
        recorded = []
        return { status: 204 }
      }
      return { status: 200, body: { calls: recorded } }
    }
    if (path === `${CONTROL_PREFIX}orders` && method === 'GET')
      return { status: 200, body: { orders: [...orders.values()] } }
    const documents = path.match(/^\/__stand-in\/orders\/([^/]+)\/documents$/)
    if (documents && method === 'POST') {
      if (!orders.has(decodeURIComponent(documents[1]!)))
        return { status: 404, body: { message: 'No such shipping order.' } }
      readyDocuments(decodeURIComponent(documents[1]!))
      return { status: 204 }
    }
    const tracking = path.match(/^\/__stand-in\/orders\/([^/]+)\/tracking$/)
    if (tracking && method === 'POST') {
      if (!orders.has(decodeURIComponent(tracking[1]!)))
        return { status: 404, body: { message: 'No such shipping order.' } }
      try {
        return { status: 200, body: { tracking: setTracking(decodeURIComponent(tracking[1]!), (body ?? {}) as StandInTrackingInput) } }
      }
      catch (error) {
        return { status: 400, body: { message: (error as Error).message } }
      }
    }
    const simulate = path.match(/^\/__stand-in\/orders\/([^/]+)\/simulate$/)
    if (simulate && method === 'POST') {
      if (!orders.has(decodeURIComponent(simulate[1]!)))
        return { status: 404, body: { message: 'No such shipping order.' } }
      try {
        return { status: 202, body: { steps: simulateCarrier(decodeURIComponent(simulate[1]!), (body ?? {}) as Parameters<typeof simulateCarrier>[1]) } }
      }
      catch (error) {
        return { status: 400, body: { message: (error as Error).message } }
      }
    }
    if (path === `${CONTROL_PREFIX}script` && method === 'DELETE') {
      scripts.length = 0
      return { status: 204 }
    }
    if (path === `${CONTROL_PREFIX}script` && method === 'POST') {
      const input = (body ?? {}) as { method?: unknown, path?: unknown, pathPattern?: unknown, behaviour?: unknown, query?: unknown }
      const behaviour = input.behaviour as StandInBehaviour | undefined
      if (typeof input.method !== 'string' || !behaviour || typeof behaviour.kind !== 'string' || !(behaviour.kind in CREATES_BY_DEFAULT))
        return { status: 400, body: { message: 'Expected { method, path or pathPattern, behaviour: { kind, ... }, query? }.' } }
      const query = input.query
      if (query !== undefined && (query === null || typeof query !== 'object' || Array.isArray(query) || Object.values(query).some(value => typeof value !== 'string')))
        return { status: 400, body: { message: 'Expected query to be an object of strings.' } }
      const pathMatcher = typeof input.pathPattern === 'string' ? new RegExp(input.pathPattern) : typeof input.path === 'string' ? input.path : undefined
      if (!pathMatcher)
        return { status: 400, body: { message: 'Expected path or pathPattern.' } }
      scripts.push({ method: input.method.toUpperCase(), path: pathMatcher, behaviour, ...(query ? { query: { ...query as Record<string, string> } } : {}) })
      return { status: 201, body: { scripts: scripts.length } }
    }
    if (path === `${CONTROL_PREFIX}events` && method === 'POST') {
      const input = (body ?? {}) as Partial<StandInEventInput>
      if (typeof input.shippingOrderId !== 'string' || !input.shippingOrderId)
        return { status: 400, body: { message: 'Expected { shippingOrderId, type?, status?, at?, message?, payload?, undated?, callbackUrl?, signature?, id?, retryDelaysMs?, hold? }.' } }
      try {
        return { status: 200, body: { delivery: await sendEvent(input as StandInEventInput) } }
      }
      catch (error) {
        return { status: 400, body: { message: (error as Error).message } }
      }
    }
    if (path === `${CONTROL_PREFIX}events/replay` && method === 'POST') {
      const eventId = (body as { eventId?: unknown } | undefined)?.eventId
      if (typeof eventId !== 'string')
        return { status: 400, body: { message: 'Expected { eventId }.' } }
      try {
        return { status: 200, body: { delivery: await replayEvent(eventId) } }
      }
      catch (error) {
        return { status: 404, body: { message: (error as Error).message } }
      }
    }
    if (path === `${CONTROL_PREFIX}deliveries` && method === 'GET')
      return { status: 200, body: { deliveries } }
    return { status: 404, body: { message: 'Unknown control route.' } }
  }

  // A recorded query without the document link's signature.
  const recordedQuery = (params: URLSearchParams) => {
    const query: Record<string, string[]> = {}
    for (const [name, value] of params)
      (query[name] ??= []).push(name === 'Signature' ? '<redacted>' : value)
    return query
  }

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://stand-in')
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES)
        tooLarge = true
      else
        chunks.push(chunk)
    })
    request.on('end', async () => {
      const method = request.method ?? 'GET'
      const text = Buffer.concat(chunks).toString('utf8')
      let body: unknown
      let parsed = true
      try {
        body = text ? JSON.parse(text) : undefined
      }
      catch {
        body = text
        parsed = false
      }

      if (url.pathname.startsWith(CONTROL_PREFIX))
        return send(response, await control(method, url.pathname, body))

      const authenticated = url.pathname.startsWith(V1_PREFIX) ? isV1Basic(request.headers.authorization) : authenticate(request.headers.authorization)
      const call: RecordedCall = { method, path: url.pathname, query: recordedQuery(url.searchParams), body, authenticated, authorization: !!request.headers.authorization, status: null }
      recorded.push(call)

      let answer: Answer | null
      const document = method === 'GET' ? url.pathname.match(DOCUMENT_PATH) : null
      const trackingLink = method === 'GET' ? url.pathname.match(TRACKING_PATH) : null
      if (trackingLink) {
        answer = trackingPage(decodeURIComponent(trackingLink[1]!))
      }
      else if (document) {
        const behaviour = takeScript(method, url.pathname, url.searchParams)
        if (behaviour)
          call.scripted = behaviour.kind
        const normal = () => serveDocument(document[1]!, url.searchParams)
        answer = behaviour ? await scripted(behaviour, response, normal) : normal()
      }
      else if (tooLarge) {
        answer = refused('InvalidRequestException', 413)
      }
      else if (!parsed) {
        answer = refused('InvalidRequestException', 400)
      }
      else {
        const behaviour = authenticated ? takeScript(method, url.pathname, url.searchParams) : undefined
        const normal = () => dispatch(request, url.pathname, body, url.searchParams)
        if (behaviour)
          call.scripted = behaviour.kind
        answer = behaviour ? await scripted(behaviour, response, normal) : normal()
      }
      if (answer) {
        call.status = answer.status
        send(response, answer)
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`

  const stopTimers = () => {
    for (const timer of timers)
      clearTimeout(timer)
    timers.clear()
  }

  return {
    url: baseUrl,
    port,
    calls: (filter = {}) => recorded.filter(call =>
      (!filter.method || call.method === filter.method)
      && (!filter.path || (typeof filter.path === 'string' ? call.path === filter.path : filter.path.test(call.path))),
    ).map(call => structuredClone(call)),
    orders: () => [...orders.values()].map(order => structuredClone(order)),
    script: (method, path, behaviour, match) => {
      scripts.push({ method: method.toUpperCase(), path, behaviour, ...(match?.query ? { query: { ...match.query } } : {}) })
    },
    sendEvent,
    replayEvent,
    deliveries: () => deliveries.map(delivery => structuredClone(delivery)),
    readyDocuments,
    withdrawParcelPoint: (code: string) => {
      withdrawn.add(code)
    },
    setQuote: (offerCode, quote) => {
      quotes.set(offerCode, quote)
    },
    setTracking,
    simulateCarrier,
    clearCalls: () => {
      recorded = []
    },
    reset: () => {
      recorded = []
      scripts = []
      orders.clear()
      withdrawn.clear()
      quotes.clear()
      tokens.clear()
      orderCount = 0
      subscriptions.clear()
      subscriptionCount = 0
      deliveries = []
      sentEvents.clear()
      stopTimers()
      for (const response of hanging)
        response.socket?.destroy()
      hanging.clear()
    },
    close: () => new Promise<void>((resolve, reject) => {
      stopTimers()
      server.closeAllConnections()
      server.close(error => (error ? reject(error) : resolve()))
    }),
  }
}
