/**
 * Live shipping prices from Boxtal's API v1 quotation (`GET /api/v1/cotation`,
 * the EnvoiMoinsCher API): the parcel built from the cart, the request, the
 * reading of its XML answer, a bounded in-memory cache, and the fallback to a
 * flat price when no live price can be had. Pure TypeScript: no Medusa
 * import, no environment read. The fulfilment provider's `calculatePrice`
 * gathers the values from Medusa's context and calls `BoxtalLiveRates.price`.
 *
 * API v3 (labels, tracking, webhooks) has no quotation; API v1 is used for
 * the price only, with its own keys.
 */
import type { BoxtalDimensionUnit, BoxtalParcel, BoxtalWeightUnit } from './options'
import type { XmlElement, XmlError } from './xml'
import { dayIn, dayStart } from './calendar'
import { BoxtalApiError, BoxtalTransportError } from './client'
import { transportKind } from './transport'
import { child, children, parseXml } from './xml'

/** Boxtal's API v1 hosts, with their path. The test host bills nothing, and neither does a quotation. */
export const BOXTAL_V1_TEST_URL = 'https://test.envoimoinscher.com/api/v1'
export const BOXTAL_V1_PRODUCTION_URL = 'https://www.envoimoinscher.com/api/v1'

/** The measures of one cart item that has none of its own: 0.5 kg, 30 x 20 x 5 cm. */
export const DEFAULT_QUOTE_ITEM: Readonly<BoxtalParcel> = Object.freeze({ weightKg: 0.5, lengthCm: 30, widthCm: 20, heightCm: 5 })
/** A quotation waits this long at most: checkout falls back to the flat price after it. */
export const DEFAULT_QUOTE_TIMEOUT_MS = 4000
/** A live price is reused for five minutes. */
export const DEFAULT_QUOTE_CACHE_TTL_MS = 5 * 60_000
/** A failed quotation is not asked again for thirty seconds: the fallback price is charged meanwhile. */
export const DEFAULT_QUOTE_FAILURE_TTL_MS = 30_000
export const DEFAULT_QUOTE_CACHE_MAX_ENTRIES = 500
/** The sender's time zone: "today", the collection day a quotation asks for, is the day it is there. */
export const DEFAULT_QUOTE_TIME_ZONE = 'Europe/Paris'
/** The parcel's weight is rounded up to this step, which is also the cache's weight bucket. */
export const QUOTE_WEIGHT_STEP_KG = 0.1

/** Boxtal's API v1 party types. */
export type BoxtalPartyType = 'particulier' | 'entreprise'
const PARTY_TYPES: readonly BoxtalPartyType[] = ['particulier', 'entreprise']

/** The API v1 carrier (`operator/code`) and service (`service/code`) of an offer. */
export interface BoxtalV1Offer {
  operator: string
  service: string
}

/**
 * The plugin's `liveRates` option. Without `accessKey` and `secretKey`, no
 * quotation is asked: every calculated price is the fallback, and the
 * provider says so once in the log.
 */
export interface BoxtalLiveRatesOptions {
  /** The API v1 keys (HTTP Basic). Both or neither. */
  accessKey?: string
  secretKey?: string
  /**
   * The API v1 address, path included: a loopback `http` URL (the stand-in
   * this package ships, `<stand-in>/api/v1`), `BOXTAL_V1_TEST_URL` or
   * `BOXTAL_V1_PRODUCTION_URL`. Required with the keys.
   */
  apiUrl?: string
  /** Boxtal's content code of the parcels (`code_contenu`). Required with the keys. */
  contentCode?: string
  /** The measures of an item with no weight or not all three dimensions. Default `DEFAULT_QUOTE_ITEM`. */
  defaultItem?: BoxtalParcel
  /** `expediteur.type`. Default `entreprise`. */
  senderType?: BoxtalPartyType
  /** `destinataire.type`. Default `particulier`. */
  recipientType?: BoxtalPartyType
  /**
   * The flat EUR price (major units) charged when no live price can be had,
   * per offer code. A shipping option's own `fallback_amount` (in its data)
   * wins over it.
   */
  fallbackAmounts?: Record<string, number>
  /**
   * The API v1 carrier and service of an offer code, when they are not the
   * code's two halves (`MONR-DomicileFrance`: `MONR`, `DomicileFrance`).
   */
  offers?: Record<string, BoxtalV1Offer>
  /**
   * The sender's IANA time zone. A quotation asks for a collection on the day
   * it is there: another day, such as UTC's just after midnight in Paris,
   * would be yesterday, which Boxtal may refuse. Default `Europe/Paris`.
   */
  timeZone?: string
  /** Time limit of one quotation, in milliseconds. Default 4000. */
  timeoutMs?: number
  /** How long a live price is reused, in milliseconds. Default five minutes. */
  cacheTtlMs?: number
  /** How long a failed quotation is not asked again, in milliseconds. Default 30 s; 0 asks every time. */
  failureTtlMs?: number
  /** At most this many routes and parcels are kept. Default 500. */
  cacheMaxEntries?: number
}

/** The `liveRates` option once checked, defaults applied. `live` is absent when no key is set. */
export interface ValidatedLiveRates {
  live?: { accessKey: string, secretKey: string, apiUrl: string, contentCode: string }
  defaultItem: BoxtalParcel
  senderType: BoxtalPartyType
  recipientType: BoxtalPartyType
  fallbackAmounts: Record<string, number>
  offers: Record<string, BoxtalV1Offer>
  timeZone: string
  timeoutMs: number
  cacheTtlMs: number
  failureTtlMs: number
  cacheMaxEntries: number
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** The API v1 address is Boxtal's production one, without the opt-in. */
export class BoxtalQuoteProductionError extends Error {
  constructor() {
    super('liveRates.apiUrl points at Boxtal\'s production host, which is refused unless the option allowProduction is true')
    this.name = 'BoxtalQuoteProductionError'
  }
}

/**
 * The API v1 address, without a trailing slash: loopback `http` (the
 * stand-in, any path), Boxtal's test URL, or its production one with
 * `allowProduction`, the opt-in API v3's address needs too
 * (`BoxtalQuoteProductionError` without it). The message never repeats the
 * address.
 */
export function checkQuoteApiUrl(value: string, { allowProduction = false }: { allowProduction?: boolean } = {}): string {
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    throw new Error('liveRates.apiUrl is not a URL')
  }
  if (url.username || url.password || url.search || url.hash)
    throw new Error('liveRates.apiUrl must have no credentials, query or fragment')
  const normalised = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
    return normalised
  if (normalised === BOXTAL_V1_PRODUCTION_URL && !allowProduction)
    throw new BoxtalQuoteProductionError()
  if (normalised === BOXTAL_V1_TEST_URL || normalised === BOXTAL_V1_PRODUCTION_URL)
    return normalised
  throw new Error(`liveRates.apiUrl must be a loopback http URL (the stand-in), ${BOXTAL_V1_TEST_URL}, or ${BOXTAL_V1_PRODUCTION_URL} with allowProduction`)
}

const positiveNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

/**
 * Checks the `liveRates` option; throws a message naming the field at fault,
 * never a value. `allowProduction` is the plugin's option of that name.
 */
export function validateLiveRates(input: unknown, { allowProduction = false }: { allowProduction?: boolean } = {}): ValidatedLiveRates {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input)))
    throw new Error('liveRates must be an object')
  const options = (input ?? {}) as Record<string, unknown>
  const text = (name: string): string | undefined => {
    const value = options[name]
    if (value === undefined || value === null || value === '')
      return undefined
    if (typeof value !== 'string')
      throw new Error(`liveRates.${name} must be a string`)
    return value.trim() || undefined
  }

  const accessKey = text('accessKey')
  const secretKey = text('secretKey')
  if (!!accessKey !== !!secretKey)
    throw new Error('liveRates needs both accessKey and secretKey, or neither')
  let live: ValidatedLiveRates['live']
  if (accessKey && secretKey) {
    const apiUrl = text('apiUrl')
    if (!apiUrl)
      throw new Error('liveRates.apiUrl is missing: it is required with the keys')
    const contentCode = text('contentCode')
    if (!contentCode)
      throw new Error('liveRates.contentCode is missing: it is required with the keys')
    live = { accessKey, secretKey, apiUrl: checkQuoteApiUrl(apiUrl, { allowProduction }), contentCode }
  }

  let defaultItem: BoxtalParcel = { ...DEFAULT_QUOTE_ITEM }
  if (options.defaultItem !== undefined) {
    const item = (options.defaultItem ?? {}) as Record<string, unknown>
    for (const field of ['weightKg', 'lengthCm', 'widthCm', 'heightCm'] as const) {
      if (!positiveNumber(item[field]))
        throw new Error(`liveRates.defaultItem needs a positive number ${field}`)
    }
    defaultItem = { weightKg: item.weightKg as number, lengthCm: item.lengthCm as number, widthCm: item.widthCm as number, heightCm: item.heightCm as number }
  }

  const partyType = (name: string, fallback: BoxtalPartyType): BoxtalPartyType => {
    const value = options[name] ?? fallback
    if (!PARTY_TYPES.includes(value as BoxtalPartyType))
      throw new Error(`liveRates.${name} must be one of ${PARTY_TYPES.join(', ')}`)
    return value as BoxtalPartyType
  }

  const fallbackAmounts: Record<string, number> = {}
  if (options.fallbackAmounts !== undefined) {
    if (!options.fallbackAmounts || typeof options.fallbackAmounts !== 'object' || Array.isArray(options.fallbackAmounts))
      throw new Error('liveRates.fallbackAmounts must be an object of offer codes to amounts')
    for (const [code, amount] of Object.entries(options.fallbackAmounts as Record<string, unknown>)) {
      if (!isAmount(amount))
        throw new Error(`liveRates.fallbackAmounts.${code} must be a number of EUR, 0 or more`)
      fallbackAmounts[code] = amount
    }
  }

  const offers: Record<string, BoxtalV1Offer> = {}
  if (options.offers !== undefined) {
    if (!options.offers || typeof options.offers !== 'object' || Array.isArray(options.offers))
      throw new Error('liveRates.offers must be an object of offer codes to { operator, service }')
    for (const [code, entry] of Object.entries(options.offers as Record<string, unknown>)) {
      const { operator, service } = (entry ?? {}) as Record<string, unknown>
      if (typeof operator !== 'string' || !operator.trim() || typeof service !== 'string' || !service.trim())
        throw new Error(`liveRates.offers.${code} needs a non-empty operator and service`)
      offers[code] = { operator: operator.trim(), service: service.trim() }
    }
  }

  const timeZone = text('timeZone') ?? DEFAULT_QUOTE_TIME_ZONE
  try {
    dayIn(timeZone, 0)
  }
  catch {
    throw new Error('liveRates.timeZone must be an IANA time zone, such as Europe/Paris')
  }

  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const value = options[name] ?? fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      throw new Error(`liveRates.${name} must be a whole number between ${min} and ${max}`)
    return value
  }

  return {
    ...(live ? { live } : {}),
    defaultItem,
    senderType: partyType('senderType', 'entreprise'),
    recipientType: partyType('recipientType', 'particulier'),
    fallbackAmounts,
    offers,
    timeZone,
    timeoutMs: whole('timeoutMs', DEFAULT_QUOTE_TIMEOUT_MS, 100, 60_000),
    cacheTtlMs: whole('cacheTtlMs', DEFAULT_QUOTE_CACHE_TTL_MS, 0, 86_400_000),
    failureTtlMs: whole('failureTtlMs', DEFAULT_QUOTE_FAILURE_TTL_MS, 0, 3_600_000),
    cacheMaxEntries: whole('cacheMaxEntries', DEFAULT_QUOTE_CACHE_MAX_ENTRIES, 1, 100_000),
  }
}

/** A flat price: a finite number of EUR, 0 or more. */
export function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** The API v1 carrier and service of a catalogue offer code: the `offers` entry, else the code's two halves around its first `-`. */
export function v1OfferOf(code: string, offers: Record<string, BoxtalV1Offer> = {}): BoxtalV1Offer | undefined {
  if (offers[code])
    return offers[code]
  const dash = code.indexOf('-')
  return dash > 0 && dash < code.length - 1 ? { operator: code.slice(0, dash), service: code.slice(dash + 1) } : undefined
}

// --- The parcel -----------------------------------------------------------

/** One cart line, in the shop's units: the variant's measures (its product's weight when it has none). */
export interface QuoteItem {
  quantity: number
  weight?: number | null
  length?: number | null
  width?: number | null
  height?: number | null
}

const KG_PER_UNIT = { g: 0.001, kg: 1, lb: 0.45359237, oz: 0.028349523125 } as const
const CM_PER_UNIT = { mm: 0.1, cm: 1, m: 100, in: 2.54 } as const

/**
 * The cart as one parcel: the weights added up (an item without a weight
 * counts `defaultItem.weightKg`), the longest length and width, the heights
 * stacked (an item without all three dimensions counts `defaultItem`'s).
 * Each item's sides longest first. The weight rounded up to 100 g, the sides
 * to the centimetre. An empty cart is one default item.
 */
export function quoteParcel(items: QuoteItem[], units: { weightUnit: BoxtalWeightUnit, dimensionUnit: BoxtalDimensionUnit, defaultItem: BoxtalParcel }): BoxtalParcel {
  const lines = items.filter(item => positiveNumber(item.quantity))
  const measured = (lines.length ? lines : [{ quantity: 1 }]).map((item: QuoteItem) => {
    const weightKg = positiveNumber(item.weight) ? item.weight * KG_PER_UNIT[units.weightUnit] : units.defaultItem.weightKg
    const sides = positiveNumber(item.length) && positiveNumber(item.width) && positiveNumber(item.height)
      ? [item.length, item.width, item.height].map(side => side * CM_PER_UNIT[units.dimensionUnit])
      : [units.defaultItem.lengthCm, units.defaultItem.widthCm, units.defaultItem.heightCm]
    const [length, width, height] = sides.sort((a, b) => b - a) as [number, number, number]
    return { quantity: item.quantity, weightKg, length, width, height }
  })
  const weightKg = measured.reduce((sum, item) => sum + item.weightKg * item.quantity, 0)
  const step = Math.round(QUOTE_WEIGHT_STEP_KG * 1000)
  const roundUp = (cm: number) => Math.max(1, Math.ceil(cm - 1e-9))
  return {
    weightKg: Math.max(step, Math.ceil(Math.round(weightKg * 1000) / step - 1e-9) * step) / 1000,
    lengthCm: roundUp(Math.max(...measured.map(item => item.length))),
    widthCm: roundUp(Math.max(...measured.map(item => item.width))),
    heightCm: roundUp(measured.reduce((sum, item) => sum + item.height * item.quantity, 0)),
  }
}

// --- The request and its answer --------------------------------------------

export interface QuoteAddress {
  /** ISO 3166-1 alpha-2, any case. */
  countryCode: string
  postalCode: string
  city: string
}

export interface QuoteRequest {
  origin: QuoteAddress
  destination: QuoteAddress
  parcel: BoxtalParcel
  contentCode: string
  senderType: BoxtalPartyType
  recipientType: BoxtalPartyType
  /** `collecte`, `YYYY-MM-DD`. */
  collectionDate: string
  /**
   * Boxtal's API v1 carrier code (`operator`): the answer then holds that
   * carrier's offers only, which Boxtal answers much faster than the whole
   * list.
   */
  operator?: string
}

/** One offer of the answer. Prices in major units. */
export interface QuotedOffer {
  operator: string
  service: string
  currency: string
  taxExclusive?: number
  taxInclusive: number
  /** When the offer's answer gives its dates: `offer/collection/date` and `offer/delivery/date` (and `time`). */
  delivery?: BoxtalDeliveryEstimate
}

/**
 * An offer's delivery estimate, read from Boxtal's API v1 quotation:
 * `/cotation/shipment/offer/collection/date` (the day the parcel is handed
 * over, the quotation's `collecte`), `/cotation/shipment/offer/delivery/date`
 * and its optional `delivery/time` (the latest delivery time that day), and
 * the calendar days between the two dates. An estimate, never a promise.
 */
export interface BoxtalDeliveryEstimate {
  collection_date: string
  delivery_date: string
  delivery_time?: string
  days: number
}

/** Undefined unless both dates are real days, the delivery on or after the collection. */
function deliveryOf(offer: XmlElement): BoxtalDeliveryEstimate | undefined {
  const collected = child(offer, 'collection/date')?.text?.trim()
  const delivered = child(offer, 'delivery/date')?.text?.trim()
  const from = collected ? dayStart(collected) : undefined
  const to = delivered ? dayStart(delivered) : undefined
  if (!collected || !delivered || from === undefined || to === undefined || to < from)
    return undefined
  const days = Math.round((to - from) / 86_400_000)
  const time = child(offer, 'delivery/time')?.text?.trim()
  return { collection_date: collected, delivery_date: delivered, ...(time && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ? { delivery_time: time } : {}), days }
}

/** The query string of `GET /cotation`. */
export function cotationQuery(request: QuoteRequest): Record<string, string> {
  const number = (value: number) => String(Math.round(value * 1000) / 1000)
  return {
    'expediteur.pays': request.origin.countryCode.toUpperCase(),
    'expediteur.code_postal': request.origin.postalCode.trim(),
    'expediteur.ville': request.origin.city.trim(),
    'expediteur.type': request.senderType,
    'destinataire.pays': request.destination.countryCode.toUpperCase(),
    'destinataire.code_postal': request.destination.postalCode.trim(),
    'destinataire.ville': request.destination.city.trim(),
    'destinataire.type': request.recipientType,
    'colis_1.poids': number(request.parcel.weightKg),
    'colis_1.longueur': number(request.parcel.lengthCm),
    'colis_1.largeur': number(request.parcel.widthCm),
    'colis_1.hauteur': number(request.parcel.heightCm),
    'code_contenu': request.contentCode,
    'collecte': request.collectionDate,
    'delai': 'aucun',
    ...(request.operator ? { operator: request.operator } : {}),
  }
}

/**
 * A postcode as Boxtal's API v1 quotes it, or undefined when it cannot quote
 * it. A Dutch postcode is four digits and two letters (`1012JS`, written
 * `1012 JS` too): Boxtal refuses the four digits alone, so it is sent
 * without its space, upper case, and anything else is refused here. Other
 * countries' postcodes are sent as they are, trimmed.
 */
export function quotePostalCode(countryCode: string, postalCode: string): string | undefined {
  const trimmed = postalCode.trim()
  if (countryCode.trim().toUpperCase() !== 'NL')
    return trimmed || undefined
  const compact = trimmed.replace(/\s+/g, '').toUpperCase()
  return /^\d{4}[A-Z]{2}$/.test(compact) ? compact : undefined
}

/** An answer that is not a quotation: Boxtal's `<error>` document, or something unreadable. */
export class BoxtalQuoteError extends Error {
  constructor(readonly kind: 'error' | 'malformed', message: string) {
    super(message)
    this.name = 'BoxtalQuoteError'
  }
}

function amountOf(value: string | undefined): number | undefined {
  if (value === undefined)
    return undefined
  const normalised = value.trim().replace(/\s/g, '').replace(',', '.')
  if (!/^\d+(?:\.\d+)?$/.test(normalised))
    return undefined
  return Number(normalised)
}

/** A price field, as a child element (`<price><tax-inclusive>9.60</tax-inclusive>`) or an attribute (`<price tax-inclusive="9.60">`). */
function priceField(price: XmlElement, name: string): string | undefined {
  return child(price, name)?.text ?? price.attributes[name]
}

/**
 * Reads the answer of `GET /cotation`: one entry per `/cotation/shipment/offer`
 * whose carrier, service and tax-inclusive price are readable; offers
 * without them are left out. Throws `BoxtalQuoteError` for an `<error>`
 * document or anything that is not a quotation.
 */
export function parseCotation(xml: string): QuotedOffer[] {
  let root: XmlElement
  try {
    root = parseXml(xml)
  }
  catch (error) {
    throw new BoxtalQuoteError('malformed', `Boxtal's quotation is not readable XML: ${(error as XmlError).message}.`)
  }
  if (root.name === 'error') {
    const code = child(root, 'code')?.text
    throw new BoxtalQuoteError('error', `Boxtal refused the quotation${code ? ` (${code})` : ''}.`)
  }
  if (root.name !== 'cotation')
    throw new BoxtalQuoteError('malformed', `Boxtal's quotation has the root element ${root.name}, not cotation.`)
  return children(root, 'shipment/offer').flatMap((offer) => {
    const operator = child(offer, 'operator/code')?.text
    const service = child(offer, 'service/code')?.text
    const price = child(offer, 'price')
    const taxInclusive = price ? amountOf(priceField(price, 'tax-inclusive')) : undefined
    if (!operator || !service || !price || taxInclusive === undefined)
      return []
    const taxExclusive = amountOf(priceField(price, 'tax-exclusive'))
    const delivery = deliveryOf(offer)
    return [{
      operator,
      service,
      currency: (priceField(price, 'currency') ?? 'EUR').trim().toUpperCase(),
      ...(taxExclusive === undefined ? {} : { taxExclusive }),
      taxInclusive,
      ...(delivery ? { delivery } : {}),
    }]
  })
}

export interface BoxtalQuoteClientConfig {
  /** Checked (`checkQuoteApiUrl`), path included. */
  apiUrl: string
  accessKey: string
  secretKey: string
  timeoutMs: number
  /** For tests. Default: the global `fetch`. */
  fetch?: typeof fetch
}

/**
 * Boxtal's API v1 quotation over HTTP, with Basic authentication. One
 * request per call; it reads and buys nothing. Throws `BoxtalApiError`
 * outside 2xx, `BoxtalTransportError` without a complete answer, and
 * `BoxtalQuoteError` for an answer that is not a quotation.
 */
export class BoxtalQuoteClient {
  readonly #config: Required<BoxtalQuoteClientConfig>

  constructor(config: BoxtalQuoteClientConfig) {
    this.#config = { fetch: globalThis.fetch, ...config }
  }

  async quote(request: QuoteRequest): Promise<QuotedOffer[]> {
    const url = new URL(`${this.#config.apiUrl}/cotation`)
    for (const [name, value] of Object.entries(cotationQuery(request)))
      url.searchParams.set(name, value)
    const credentials = Buffer.from(`${this.#config.accessKey}:${this.#config.secretKey}`).toString('base64')
    let response: Response
    let text: string
    try {
      response = await this.#config.fetch(url, {
        method: 'GET',
        headers: { authorization: `Basic ${credentials}`, accept: 'application/xml' },
        signal: AbortSignal.timeout(this.#config.timeoutMs),
        redirect: 'error',
      })
      text = await response.text()
    }
    catch (error) {
      throw new BoxtalTransportError('GET', url.pathname, transportKind(error))
    }
    if (!response.ok)
      throw new BoxtalApiError('GET', url.pathname, response.status, text.slice(0, 2000))
    return parseCotation(text)
  }
}

// --- The cache --------------------------------------------------------------

/**
 * A map whose entries expire after their own time to live, holding at most
 * `maxEntries`: setting one more drops the oldest. Reading never extends an
 * entry.
 */
export class TtlCache<T> {
  readonly #entries = new Map<string, { value: T, expires: number }>()

  constructor(readonly maxEntries: number, readonly now: () => number = Date.now) {}

  get(key: string): T | undefined {
    const entry = this.#entries.get(key)
    if (!entry)
      return undefined
    if (entry.expires <= this.now()) {
      this.#entries.delete(key)
      return undefined
    }
    return entry.value
  }

  set(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0)
      return
    this.#entries.delete(key)
    this.#entries.set(key, { value, expires: this.now() + ttlMs })
    while (this.#entries.size > this.maxEntries)
      this.#entries.delete(this.#entries.keys().next().value!)
  }

  get size(): number {
    return this.#entries.size
  }

  clear(): void {
    this.#entries.clear()
  }
}

// --- The price --------------------------------------------------------------

/**
 * Why the fallback price was charged: no live price could be had (no keys,
 * an address not complete yet, an offer with no API v1 code, a time-out, a
 * transport or API error, an unreadable answer, a price in another currency),
 * or Boxtal refused the plugin's API v1 keys (`auth_error`: a 401 or a 403,
 * a configuration error, logged as one; the shop stays open at the fallback,
 * as it does without keys).
 */
export type BoxtalFallbackReason
  = | 'live_rates_off'
    | 'incomplete_address'
    | 'no_offer_mapping'
    | 'timeout'
    | 'unreachable'
    | 'api_error'
    | 'auth_error'
    | 'malformed'
    | 'not_eur'

/**
 * Why an offer is not sold for this cart at all, fallback or not: Boxtal
 * answered the quotation without the offer (`no_matching_offer`: it cannot
 * be booked on the route), Boxtal refused to quote the shipment
 * (`quotation_refused`: a 400 or a 422, an answer saying the shipment cannot
 * be quoted), or the destination's postcode is one Boxtal
 * cannot quote (`invalid_postcode`: a Dutch postcode without its two
 * letters, checked with or without live prices), which the buyer has to
 * correct.
 */
export type BoxtalNotOfferedReason = 'no_matching_offer' | 'quotation_refused' | 'invalid_postcode'

export type BoxtalPriceResult
  = | { amount: number, source: 'live', delivery?: BoxtalDeliveryEstimate }
    | { amount: number, source: 'fallback', reason: BoxtalFallbackReason }
    | { amount?: undefined, source: 'not_offered', reason: BoxtalNotOfferedReason }

export interface BoxtalPriceInput {
  offerCode: string
  /** The shipping option's own fallback (`fallback_amount`); else `fallbackAmounts[offerCode]`. */
  fallbackAmount?: number
  origin: Partial<QuoteAddress>
  destination: Partial<QuoteAddress>
  items: QuoteItem[]
}

/** Neither a live price nor a fallback: the option cannot be priced now. */
export class BoxtalNoPriceError extends Error {
  constructor(readonly offerCode: string, readonly reason: BoxtalFallbackReason) {
    super(`No live Boxtal price for the offer ${offerCode} (${reason}) and no fallback price: give the shipping option a fallback_amount in its data, or set the plugin's liveRates.fallbackAmounts.`)
    this.name = 'BoxtalNoPriceError'
  }
}

export interface LiveRatesLogger {
  warn: (message: string) => void
  debug?: (message: string) => void
}

type RouteQuote
  = | { ok: true, offers: QuotedOffer[] }
    | { ok: false, reason: BoxtalFallbackReason, status?: number }
    | { ok: false, refused: true, status: number }

/**
 * Prices a Boxtal offer for a cart: the live tax-inclusive EUR price of the
 * offer's carrier and service from `GET /cotation`, else its fallback with a
 * warning in the log, or no price at all when Boxtal answered without the
 * offer (`not_offered`). One quotation per sender's day, route, parcel and carrier (the
 * request filters by `operator`): the answer (every offer of the carrier in
 * it) is kept `cacheTtlMs`, a failure `failureTtlMs`, and callers asking for
 * the same route and carrier at the same time share one request, so the
 * offers of several carriers are quoted in parallel.
 */
export class BoxtalLiveRates {
  readonly #options: ValidatedLiveRates & { weightUnit: BoxtalWeightUnit, dimensionUnit: BoxtalDimensionUnit }
  readonly #client?: BoxtalQuoteClient
  readonly #logger?: LiveRatesLogger
  readonly #now: () => number
  readonly #cache: TtlCache<RouteQuote>
  readonly #inFlight = new Map<string, Promise<RouteQuote>>()

  constructor(
    options: ValidatedLiveRates & { weightUnit: BoxtalWeightUnit, dimensionUnit: BoxtalDimensionUnit },
    dependencies: { logger?: LiveRatesLogger, fetch?: typeof fetch, now?: () => number } = {},
  ) {
    this.#options = options
    this.#logger = dependencies.logger
    this.#now = dependencies.now ?? Date.now
    this.#cache = new TtlCache(options.cacheMaxEntries, this.#now)
    if (options.live) {
      this.#client = new BoxtalQuoteClient({
        apiUrl: options.live.apiUrl,
        accessKey: options.live.accessKey,
        secretKey: options.live.secretKey,
        timeoutMs: options.timeoutMs,
        ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
      })
    }
  }

  /** Whether quotations are asked at all (the API v1 keys are set). */
  get live(): boolean {
    return !!this.#client
  }

  /** The fallback of an offer: the option's own, else the plugin's for the offer code. */
  fallbackFor(offerCode: string, optionFallback?: number): number | undefined {
    return isAmount(optionFallback) ? optionFallback : this.#options.fallbackAmounts[offerCode]
  }

  async price(input: BoxtalPriceInput): Promise<BoxtalPriceResult> {
    const notOffered = (reason: BoxtalNotOfferedReason): BoxtalPriceResult => {
      this.#logger?.debug?.(`medusa-plugin-boxtal: the offer ${input.offerCode} is not offered for this cart (${reason}).`)
      return { source: 'not_offered', reason }
    }
    const fallback = (reason: BoxtalFallbackReason, status?: number): BoxtalPriceResult => {
      const amount = this.fallbackFor(input.offerCode, input.fallbackAmount)
      if (amount === undefined)
        throw new BoxtalNoPriceError(input.offerCode, reason)
      if (reason === 'auth_error')
        this.#logger?.warn(`medusa-plugin-boxtal: configuration error: Boxtal's API v1 refused the quotation keys (HTTP ${status}); charging its fallback price of ${amount} EUR for the offer ${input.offerCode} until the liveRates keys are fixed.`)
      else if (reason !== 'live_rates_off' && reason !== 'incomplete_address')
        this.#logger?.warn(`medusa-plugin-boxtal: no live Boxtal price for the offer ${input.offerCode} (${reason}); charging its fallback price of ${amount} EUR.`)
      return { amount, source: 'fallback', reason }
    }

    // A destination postcode Boxtal can never quote is refused whether live
    // prices are on or not, so no fallback is sold for it.
    const destination = completeAddress(input.destination)
    const destinationPostalCode = destination ? quotePostalCode(destination.countryCode, destination.postalCode) : undefined
    if (destination && !destinationPostalCode)
      return notOffered('invalid_postcode')
    if (!this.#client)
      return fallback('live_rates_off')
    const v1 = v1OfferOf(input.offerCode, this.#options.offers)
    if (!v1)
      return fallback('no_offer_mapping')
    const origin = completeAddress(input.origin)
    if (!origin || !destination || !destinationPostalCode) {
      this.#logger?.debug?.(`medusa-plugin-boxtal: no live price for the offer ${input.offerCode} until the ${origin ? 'shipping address' : 'stock location\'s address'} has a country, postcode and city.`)
      return fallback('incomplete_address')
    }
    const originPostalCode = quotePostalCode(origin.countryCode, origin.postalCode)
    if (!originPostalCode)
      return fallback('api_error')

    const parcel = quoteParcel(input.items, { ...this.#options, defaultItem: this.#options.defaultItem })
    // One reading of the sender's day for the key and the request: an answer is never another day's.
    const collectionDate = this.#today()
    const key = JSON.stringify([
      collectionDate,
      origin.countryCode.toUpperCase(),
      originPostalCode.replace(/\s/g, '').toUpperCase(),
      cityKey(origin.city),
      destination.countryCode.toUpperCase(),
      destinationPostalCode.replace(/\s/g, '').toUpperCase(),
      cityKey(destination.city),
      parcel.weightKg.toFixed(1),
      `${parcel.lengthCm}x${parcel.widthCm}x${parcel.heightCm}`,
      v1.operator,
    ])

    const quote = await this.#routeQuote(key, {
      origin: { ...origin, postalCode: originPostalCode },
      destination: { ...destination, postalCode: destinationPostalCode },
      parcel,
      operator: v1.operator,
      collectionDate,
    })
    if (!quote.ok && 'refused' in quote) {
      this.#logger?.warn(`medusa-plugin-boxtal: Boxtal refused to quote the offer ${input.offerCode} (HTTP ${quote.status}): it is not offered for this cart.`)
      return { source: 'not_offered', reason: 'quotation_refused' }
    }
    if (!quote.ok)
      return fallback(quote.reason, quote.status)
    const offer = quote.offers.find(candidate => candidate.operator === v1.operator && candidate.service === v1.service)
    if (!offer)
      return notOffered('no_matching_offer')
    if (offer.currency !== 'EUR')
      return fallback('not_eur')
    // A delivery already past says nothing about this parcel.
    const delivery = offer.delivery && offer.delivery.delivery_date >= this.#today() ? offer.delivery : undefined
    return { amount: Math.round(offer.taxInclusive * 100) / 100, source: 'live', ...(delivery ? { delivery } : {}) }
  }

  /** The sender's calendar day. */
  #today(): string {
    return dayIn(this.#options.timeZone, this.#now())
  }

  /** The quotation of a day, route, parcel and carrier: from the cache, from a request in flight, or asked now. */
  #routeQuote(key: string, route: Pick<QuoteRequest, 'origin' | 'destination' | 'parcel' | 'operator' | 'collectionDate'>): Promise<RouteQuote> {
    const cached = this.#cache.get(key)
    if (cached)
      return Promise.resolve(cached)
    const pending = this.#inFlight.get(key)
    if (pending)
      return pending
    const asked = this.#ask(route).then((quote) => {
      // A refusal is Boxtal's answer for the route, kept like a quotation.
      this.#cache.set(key, quote, quote.ok || 'refused' in quote ? this.#options.cacheTtlMs : this.#options.failureTtlMs)
      return quote
    }).finally(() => this.#inFlight.delete(key))
    this.#inFlight.set(key, asked)
    return asked
  }

  async #ask(route: Pick<QuoteRequest, 'origin' | 'destination' | 'parcel' | 'operator' | 'collectionDate'>): Promise<RouteQuote> {
    try {
      const offers = await this.#client!.quote({
        ...route,
        contentCode: this.#options.live!.contentCode,
        senderType: this.#options.senderType,
        recipientType: this.#options.recipientType,
      })
      return { ok: true, offers }
    }
    catch (error) {
      if (error instanceof BoxtalTransportError)
        return { ok: false, reason: error.kind === 'timeout' ? 'timeout' : 'unreachable' }
      if (error instanceof BoxtalQuoteError)
        return { ok: false, reason: error.kind === 'error' ? 'api_error' : 'malformed' }
      if (error instanceof BoxtalApiError) {
        // 400, 422: Boxtal says the shipment cannot be quoted. 401, 403: the
        // keys, a configuration error. Anything else: a failure to answer.
        if (error.status === 400 || error.status === 422)
          return { ok: false, refused: true, status: error.status }
        if (error.status === 401 || error.status === 403)
          return { ok: false, reason: 'auth_error', status: error.status }
        return { ok: false, reason: 'api_error', status: error.status }
      }
      return { ok: false, reason: 'malformed' }
    }
  }
}

/**
 * A city as the quotation's cache tells it from another: without its accents, case and ligatures (œ, æ, ß), with
 * hyphens, dashes, apostrophes and runs of spaces as one separator, so `Saint-Etienne` and `Saint Étienne` are one key.
 * For the key only: Boxtal is sent the city as written.
 */
function cityKey(city: string): string {
  return city
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\p{Pd}\s'`\u2018\u2019\u02BC]+/gu, ' ')
    .trim()
    .toLowerCase()
    // Ligatures, which the decomposition leaves whole: `Vœuil` and `Voeuil`, `Gießen` and `Giessen` are one key
    .replace(/[œæß]/g, letter => LIGATURES[letter]!)
}

const LIGATURES: Record<string, string> = { œ: 'oe', æ: 'ae', ß: 'ss' }

function completeAddress(address: Partial<QuoteAddress>): QuoteAddress | undefined {
  const countryCode = address.countryCode?.trim()
  const postalCode = address.postalCode?.trim()
  const city = address.city?.trim()
  return countryCode && postalCode && city ? { countryCode, postalCode, city } : undefined
}
