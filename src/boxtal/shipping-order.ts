/**
 * The label purchase's request to Boxtal and the reading of its answer, from
 * plain values: no Medusa import. The workflows gather the values from
 * Medusa's records and call these.
 */
import type { BoxtalOffer } from './catalogue'
import type { BoxtalAttemptReason } from './medusa-data'
import type { BoxtalParcel, ValidatedBoxtalOptions } from './options'
import type { Address, CreateShippingOrderRequest, ShippingOrder, ShippingOrderStatus } from './types'
import { createHash } from 'node:crypto'
import { BoxtalApiError, BoxtalTransportError } from './client'

/**
 * A label action refused before anything was sent to Boxtal, or that could
 * not be completed. `code` is stable for programs (the admin routes answer
 * it); `message` is for the shopkeeper. `status` is the HTTP status the admin
 * routes answer: 400 for an order that cannot be shipped this way, 404 for a
 * record that is not there, 409 for a state that forbids the action, 502 when
 * Boxtal's answer was needed and did not come.
 */
export class BoxtalActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 404 | 409 | 502 = 400,
  ) {
    super(message)
    this.name = 'BoxtalActionError'
  }
}

/** A postal address and its contact, from Medusa's address fields. */
export interface PartyInput {
  firstName?: string | null
  lastName?: string | null
  email?: string | null
  phone?: string | null
  company?: string | null
  address1?: string | null
  address2?: string | null
  city?: string | null
  postalCode?: string | null
  countryCode?: string | null
  province?: string | null
}

/** The variant's own measures, in the shop's units (`weightUnit`, `dimensionUnit`). */
export interface ItemMeasures {
  weight?: number | null
  length?: number | null
  width?: number | null
  height?: number | null
}

export interface ShippingOrderInput {
  offer: BoxtalOffer
  /** The Medusa fulfilment id: `shipment.externalId` and the package's `externalId`. */
  fulfillmentId: string
  sender: PartyInput
  recipient: PartyInput
  item: ItemMeasures
  /** The declared value of the goods, in major units. */
  declaredValue: { amount: number, currencyCode: string }
  /**
   * A pickup offer's point, as verified just before the purchase: sent as the
   * shipment's `pickupPointCode`. Required for a pickup offer, refused for a
   * home one.
   */
  pickupPointCode?: string
  options: Pick<ValidatedBoxtalOptions, 'weightUnit' | 'dimensionUnit' | 'defaultParcel' | 'packageContent' | 'labelType'>
}

const KG_PER_UNIT = { g: 0.001, kg: 1, lb: 0.45359237, oz: 0.028349523125 } as const
const CM_PER_UNIT = { mm: 0.1, cm: 1, m: 100, in: 2.54 } as const

const positive = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

/**
 * The one parcel: the variant's weight when it has one, else the default
 * parcel's; its three dimensions when it has all three, else the default
 * parcel's. Kilograms to the gram; centimetres rounded up, longest side
 * first. Refuses a parcel with no usable weight or dimensions, and one
 * outside the offer's declared limits.
 */
export function buildParcel(item: ItemMeasures, offer: BoxtalOffer, options: ShippingOrderInput['options']): BoxtalParcel {
  const fallback = options.defaultParcel
  let weightKg: number
  if (positive(item.weight))
    weightKg = item.weight * KG_PER_UNIT[options.weightUnit]
  else if (fallback)
    weightKg = fallback.weightKg
  else
    throw new BoxtalActionError('no_weight', 'The item has no weight and no default parcel is configured: give the product variant a weight, or set the plugin\'s defaultParcel option.')
  weightKg = Math.max(0.001, Math.round(weightKg * 1000) / 1000)

  let sides: number[]
  if (positive(item.length) && positive(item.width) && positive(item.height))
    sides = [item.length, item.width, item.height].map(side => side * CM_PER_UNIT[options.dimensionUnit])
  else if (fallback)
    sides = [fallback.lengthCm, fallback.widthCm, fallback.heightCm]
  else
    throw new BoxtalActionError('no_dimensions', 'The item has no length, width and height and no default parcel is configured: give the product variant its three dimensions, or set the plugin\'s defaultParcel option.')
  // Rounded up with a small tolerance, so that 30.000000001 stays 30.
  const [lengthCm, widthCm, heightCm] = sides.map(side => Math.max(1, Math.ceil(side - 1e-9))).sort((a, b) => b - a) as [number, number, number]

  const limits = offer.limits
  if (limits?.maxWeightKg !== undefined && weightKg > limits.maxWeightKg)
    throw new BoxtalActionError('parcel_too_heavy', `The parcel weighs ${weightKg} kg, more than the ${limits.maxWeightKg} kg the offer ${offer.code} takes.`)
  if (limits?.maxLengthCm !== undefined && lengthCm > limits.maxLengthCm)
    throw new BoxtalActionError('parcel_too_long', `The parcel's longest side is ${lengthCm} cm, more than the ${limits.maxLengthCm} cm the offer ${offer.code} takes.`)
  if (limits?.maxSumOfSidesCm !== undefined && lengthCm + widthCm + heightCm > limits.maxSumOfSidesCm)
    throw new BoxtalActionError('parcel_too_large', `The parcel's sides add up to ${lengthCm + widthCm + heightCm} cm, more than the ${limits.maxSumOfSidesCm} cm the offer ${offer.code} takes.`)

  return { weightKg, lengthCm, widthCm, heightCm }
}

/** A phone number as Boxtal wants it: no spaces or separators, `00` as `+`. */
function normalisePhone(phone: string): string {
  const compact = phone.replace(/[\s.\-()/]/g, '')
  return compact.startsWith('00') ? `+${compact.slice(2)}` : compact
}

const text = (value: string | null | undefined) => (typeof value === 'string' ? value.trim() : '')

/**
 * Boxtal's `Address` from Medusa's fields. Every field Boxtal requires must be
 * there; `who` names the party in the refusal ("the sender (stock location
 * Paris)", "the order's shipping address").
 */
function toAddress(party: PartyInput, type: Address['type'], who: string, code: string): Address {
  const required = {
    'first name': text(party.firstName),
    'last name': text(party.lastName),
    'email': text(party.email),
    'phone': text(party.phone),
    'street': text(party.address1),
    'city': text(party.city),
    'postcode': text(party.postalCode),
    'country': text(party.countryCode),
  }
  const missing = Object.entries(required).filter(([, value]) => !value).map(([name]) => name)
  if (missing.length)
    throw new BoxtalActionError(code, `${who} has no ${missing.join(', ')}, which Boxtal needs to buy a label.`)

  const company = text(party.company)
  const additional = text(party.address2)
  return {
    type,
    contact: {
      firstName: required['first name'],
      lastName: required['last name'],
      email: required.email,
      phone: normalisePhone(required.phone),
      ...(company ? { company } : {}),
    },
    location: {
      // Medusa keeps the house number inside the street line: sent whole as
      // `street`, with no `number`. Verified against Boxtal's test environment:
      // `countryIsoCode` is required (`location.country` is refused 422
      // with `ValidationException.NotBlank`).
      street: required.street,
      city: required.city,
      postalCode: required.postcode,
      countryIsoCode: required.country.toUpperCase(),
      ...(text(party.province) ? { state: text(party.province) } : {}),
    },
    ...(additional ? { additionalInformation: additional } : {}),
  }
}

/**
 * The body of `POST /shipping/v3.1/shipping-order` for one parcel, to the
 * buyer's address (home offer) or to the pickup point `pickupPointCode`
 * (pickup offer, the buyer's address and contact kept as the recipient's, as
 * Boxtal asks). Throws `BoxtalActionError` for anything missing; sends nothing.
 */
export function buildShippingOrderRequest(input: ShippingOrderInput): CreateShippingOrderRequest {
  const { offer, options } = input
  const pickupPointCode = typeof input.pickupPointCode === 'string' ? input.pickupPointCode.trim() : ''
  if (offer.deliveryType === 'pickup_point' && !pickupPointCode)
    throw new BoxtalActionError('pickup_point_missing', `The offer ${offer.code} delivers to a pickup point, and the order's shipping method names none: the buyer has to choose one.`, 409)
  if (offer.deliveryType === 'home' && pickupPointCode)
    throw new BoxtalActionError('pickup_point_not_expected', `The offer ${offer.code} delivers to the buyer's address: it takes no pickup point.`)
  if (!options.packageContent)
    throw new BoxtalActionError('no_package_content', 'The plugin\'s packageContent option (Boxtal content category id and description) is not set: a label cannot be bought without it.')
  const currency = input.declaredValue.currencyCode.toUpperCase()
  if (currency !== 'EUR')
    throw new BoxtalActionError('currency_not_supported', `The order is in ${currency}; Boxtal takes the declared value of a parcel in EUR only.`)

  const parcel = buildParcel(input.item, offer, options)
  const fromAddress = toAddress(input.sender, text(input.sender.company) ? 'BUSINESS' : 'RESIDENTIAL', 'The sender (the fulfilment\'s stock location)', 'sender_incomplete')
  // A home delivery goes to a residence, as Boxtal advises for addresses
  // without business hours. A pickup delivery keeps the buyer's address and
  // contact (the carrier notifies them) and names the point.
  const toAddress_ = toAddress(input.recipient, 'RESIDENTIAL', 'The order\'s shipping address', 'recipient_incomplete')

  return {
    shippingOfferCode: offer.code,
    ...(options.labelType ? { labelType: options.labelType } : {}),
    insured: false,
    shipment: {
      externalId: input.fulfillmentId,
      fromAddress,
      toAddress: toAddress_,
      ...(pickupPointCode ? { pickupPointCode } : {}),
      packages: [{
        type: 'PARCEL',
        weight: parcel.weightKg,
        length: parcel.lengthCm,
        width: parcel.widthCm,
        height: parcel.heightCm,
        value: { value: Math.round(input.declaredValue.amount * 100) / 100, currency },
        // Verified against Boxtal's test environment: `packages[0].content`
        // (and `shipment.content`) are both accepted by `POST /shipping-order`.
        content: { ...options.packageContent },
        externalId: input.fulfillmentId,
      }],
    },
  }
}

/** JSON with object keys sorted, so that equal requests give equal text. */
function canonical(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key =>
      `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** `sha256:<hex>` of the request body, keys sorted. */
export function requestFingerprint(request: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(request)).digest('hex')}`
}

const ORDER_STATUSES: readonly ShippingOrderStatus[] = ['PENDING', 'REQUESTED', 'CONFIRMED', 'CANCELLED']

/**
 * The shipping order in a 2xx answer of Boxtal's shipping-order routes, or
 * undefined when the answer does not hold a usable one: an id (a non-empty
 * string) and a documented status.
 */
export function readShippingOrder(body: unknown): ShippingOrder | undefined {
  const content = (body as { content?: unknown } | undefined)?.content as Record<string, unknown> | undefined
  if (!content || typeof content !== 'object')
    return undefined
  const { id, status, shipmentId } = content
  if (typeof id !== 'string' || !id.trim() || id.length > 128)
    return undefined
  if (typeof status !== 'string' || !ORDER_STATUSES.includes(status as ShippingOrderStatus))
    return undefined
  const money = (value: unknown) => {
    const candidate = value as { value?: unknown, currency?: unknown } | null | undefined
    return candidate && typeof candidate.value === 'number' && typeof candidate.currency === 'string'
      ? { value: candidate.value, currency: candidate.currency }
      : undefined
  }
  const date = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const delivery = money(content.deliveryPriceExclTax)
  return {
    id,
    status: status as ShippingOrderStatus,
    ...(typeof shipmentId === 'string' || typeof shipmentId === 'number' ? { shipmentId: String(shipmentId) } : {}),
    ...(delivery ? { deliveryPriceExclTax: delivery } : {}),
    ...(date(content.estimatedDeliveryDate) ? { estimatedDeliveryDate: date(content.estimatedDeliveryDate) } : {}),
    ...(date(content.expectedTakingOverDate) ? { expectedTakingOverDate: date(content.expectedTakingOverDate) } : {}),
  }
}

/**
 * What proves a purchase refused, nothing created: the one refusal Boxtal
 * documents for `POST /shipping/v3.1/shipping-order` (422, "fields of the
 * shipping order invalid or missing") with a documented validation refusal
 * code and no `content` payload. Any other status (400, 401, 403, 429 and
 * 5xx included: none is documented for this operation), a 422 carrying an
 * unexpected/ambiguous error code (such as `UnexpectedException`), a 422
 * carrying a contradictory `content` value, or a 422 with any other body (a
 * proxy's page, an empty body), proves nothing and leaves the outcome
 * unknown so the plugin never sends a second POST.
 */
const DOCUMENTED_REFUSAL_STATUS = 422
// The plugin's refusal policy, not Boxtal's contract (Boxtal does not list
// what a purchase may answer). Seen as a purchase's 422 in the test
// environment: ValidationException, RequestValidationException. Seen as
// a 422 of the shipping-order routes (DELETE of a cancelled order):
// InvalidRequestException. Not seen: InvalidShippingOfferException, kept
// because it names a refused offer. See docs/labels.md, "The purchase".
const PURCHASE_REFUSAL_ERROR_CODES = new Set([
  'ValidationException',
  'RequestValidationException',
  'InvalidRequestException',
  'InvalidShippingOfferException',
])

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/**
 * Boxtal's `ErrorParameter`: an object whose `code` is a non-empty string.
 * Verified against Boxtal's test environment: `field` and `message`
 * are strings (or absent/null), `value` is a scalar or `null` (for missing
 * fields), and `parameters` is a string array (often `[]` or field names such
 * as `["shippingOfferCode", "shippingOfferId"]`), or a string/null/absent.
 */
function isErrorParameter(parameter: unknown): boolean {
  if (!isObject(parameter) || !nonEmptyString(parameter.code))
    return false
  if (parameter.field !== undefined && parameter.field !== null && typeof parameter.field !== 'string')
    return false
  if (parameter.message !== undefined && parameter.message !== null && typeof parameter.message !== 'string')
    return false
  if (parameter.value !== undefined && parameter.value !== null && !['string', 'number', 'boolean'].includes(typeof parameter.value))
    return false
  const { parameters } = parameter
  if (parameters === undefined || parameters === null || typeof parameters === 'string')
    return true
  return Array.isArray(parameters) && parameters.every(item => typeof item === 'string')
}

/**
 * Boxtal's 422 refusal body for `POST /shipping/v3.1/shipping-order`,
 * verified against Boxtal's test environment and OpenAPI document
 * (`BaseResponse`, `Error`, `ErrorParameter`): an object with no `content`
 * (a contradictory 422 carrying `content` stays `unknown`); `status`, when
 * present, the integer 422; `timestamp`, when present, a string; `errors` a
 * non-empty array of objects, each with a documented purchase refusal `code`
 * (`PURCHASE_REFUSAL_ERROR_CODES`) and `parameters` absent, `null`, or an
 * array of `ErrorParameter`s. Anything else proves nothing and leaves the
 * purchase `unknown`.
 */
export function isBoxtalErrorBody(body: unknown): boolean {
  if (!isObject(body))
    return false
  const { content, errors, status, timestamp } = body
  if (content !== undefined && content !== null)
    return false
  if (status !== undefined && status !== DOCUMENTED_REFUSAL_STATUS)
    return false
  if (timestamp !== undefined && typeof timestamp !== 'string')
    return false
  if (!Array.isArray(errors) || !errors.length)
    return false
  return errors.every((error) => {
    if (!isObject(error) || !nonEmptyString(error.code) || !PURCHASE_REFUSAL_ERROR_CODES.has(error.code))
      return false
    const { parameters } = error
    return parameters === undefined || parameters === null || (Array.isArray(parameters) && parameters.every(isErrorParameter))
  })
}

/** What a failed purchase request proves: `rejected` (nothing created) or `unknown`. */
export function classifyPurchaseFailure(error: unknown): {
  outcome: 'rejected' | 'unknown'
  reason: BoxtalAttemptReason
  httpStatus?: number
  errors?: { code: string, field?: string }[]
} {
  if (error instanceof BoxtalTransportError) {
    if (error.kind === 'not_sent')
      return { outcome: 'rejected', reason: 'not_sent' }
    return { outcome: 'unknown', reason: error.kind }
  }
  if (error instanceof BoxtalApiError) {
    if (error.status === DOCUMENTED_REFUSAL_STATUS && isBoxtalErrorBody(error.body))
      return { outcome: 'rejected', reason: 'refused', httpStatus: error.status, errors: boxtalErrors(error.body) }
    return { outcome: 'unknown', reason: error.status >= 500 ? 'server_error' : 'unexpected_status', httpStatus: error.status }
  }
  return { outcome: 'unknown', reason: 'unexpected_error' }
}

/** The codes of Boxtal's error body, at most ten, without any free text. */
export function boxtalErrors(body: unknown): { code: string, field?: string }[] {
  const errors = (body as { errors?: unknown } | undefined)?.errors
  if (!Array.isArray(errors))
    return []
  const out: { code: string, field?: string }[] = []
  for (const error of errors) {
    const entry = error as { code?: unknown, parameters?: unknown }
    const parameters = Array.isArray(entry?.parameters) ? entry.parameters as { code?: unknown, field?: unknown }[] : []
    if (!parameters.length && typeof entry?.code === 'string')
      out.push({ code: entry.code.slice(0, 120) })
    for (const parameter of parameters) {
      if (typeof parameter?.code === 'string')
        out.push({ code: parameter.code.slice(0, 120), ...(typeof parameter.field === 'string' ? { field: parameter.field.slice(0, 120) } : {}) })
    }
  }
  return out.slice(0, 10)
}
