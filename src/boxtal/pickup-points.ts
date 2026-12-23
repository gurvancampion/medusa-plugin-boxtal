/**
 * Pickup points: Boxtal's API v3.2 point search for one offer
 * (`GET /shipping/v3.2/parcel-point-by-shipping-offer`, `operationType`
 * `ARRIVAL`), the points normalised to the shape this package stores and
 * answers, the shipping method's data for a pickup offer, the fingerprint of
 * the delivery address a point was chosen for, and a search with a short
 * in-memory cache, throttles and a back-off on Boxtal's 429 and 5xx. Pure
 * TypeScript: no Medusa import, no environment read.
 *
 * Boxtal has no lookup of a point by its code: a point is verified by
 * repeating the search it came from and finding its exact code in the
 * results (`BoxtalPickupPoints.find`, which bypasses the cache).
 */
import type { BoxtalOffer } from './catalogue'
import type { BoxtalParcelPointReader } from './client'
import type { NearbyParcelPoint, ParcelPointWeekday } from './types'
import { createHash } from 'node:crypto'
import { BoxtalApiError, BoxtalTransportError } from './client'

/** The weekdays as Boxtal names them, Monday first. */
export const PARCEL_POINT_WEEKDAYS: readonly ParcelPointWeekday[] = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']

export type BoxtalWeekday = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday'

/** A point's postal address. */
export interface BoxtalPickupPointAddress {
  street: string
  city: string
  postal_code: string | null
  /** Lower case, two letters, as Medusa writes countries. */
  country_code: string
}

/** One day of a point's opening hours: `HH:MM` periods, none when closed. */
export interface BoxtalOpeningDay {
  day: BoxtalWeekday
  periods: { opens: string, closes: string }[]
}

/** A pickup point as the search route answers it and the shipping method stores it. */
export interface BoxtalPickupPoint {
  /** Boxtal's point code, sent as the shipment's `pickupPointCode`. */
  code: string
  name: string
  /** The offer's network the point belongs to (Boxtal's `ParcelPointNetworksEnum`). */
  network: string
  address: BoxtalPickupPointAddress
  latitude: number | null
  longitude: number | null
  /** Monday to Sunday, always seven days; empty when Boxtal gave no hours. */
  opening_hours: BoxtalOpeningDay[]
  /** Metres from the place searched, when Boxtal said. */
  distance_m: number | null
}

/** Where points are searched: a country and a postcode, a city, or both, and optionally a street there. */
export interface BoxtalPickupSearch {
  /** Lower case, two letters. */
  country_code: string
  /**
   * The street line, house number included, as people write it in the
   * country (`12 bis rue Imaginaire`, `Rathausstraße 15`). Boxtal reads the
   * number there and ignores its own `number` field.
   */
  street?: string
  postal_code?: string
  city?: string
}

/**
 * A pickup shipping method's `data`: only what the provider built itself
 * after finding the point in Boxtal's answer to the search it repeated, never
 * what the caller sent.
 */
export interface BoxtalPickupMethodData {
  offer_code: string
  delivery_type: 'pickup_point'
  network: string
  /** The point as Boxtal described it when it was verified (no distance: it depends on the search). */
  pickup_point: Omit<BoxtalPickupPoint, 'distance_m'>
  /** The search the point was found by, repeated before the label is bought. */
  search: BoxtalPickupSearch
  /**
   * `deliveryAddressFingerprint` of the cart's shipping address when the
   * point was chosen. A cart whose address no longer matches it is not
   * completed, and loses the method when its address changes.
   */
  address_fingerprint: string
  /** ISO time the point was found in Boxtal's answer. */
  verified_at: string
}

/**
 * Why a search or a verification failed. `code` is stable for programs;
 * `message` is for the buyer; `status` is the HTTP status a route answers.
 *
 * - `invalid_search`: the place is not one a search can be made around
 *   (missing or malformed postcode and city), or Boxtal refused it (422).
 * - `throttled`: this caller (a cart) or the shop searched too often; try
 *   again after `retryAfterSeconds`.
 * - `unavailable`: Boxtal answered 429 or 5xx, timed out or could not be
 *   reached; searches wait (`retryAfterSeconds`) before asking again.
 */
export class BoxtalPickupPointError extends Error {
  constructor(
    readonly code: 'invalid_search' | 'throttled' | 'unavailable',
    message: string,
    readonly status: 400 | 429 | 503,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
    this.name = 'BoxtalPickupPointError'
  }
}

const CONTROL = /\p{Cc}/gu
const text = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string' && typeof value !== 'number')
    return undefined
  const cleaned = String(value).replace(CONTROL, '').replace(/\s+/g, ' ').trim()
  return cleaned && cleaned.length <= max ? cleaned : undefined
}

const POSTCODE = /^[\p{L}\p{N}][\p{L}\p{N} -]{0,14}$/u
// An apostrophe may come first: `'s-Hertogenbosch`.
const CITY = /^['‘’]?[\p{L}\p{N}][\p{L}\p{N}\p{M} '’.,()-]{0,79}$/u
const COUNTRY = /^[a-z]{2}$/i

const MAX_STREET = 160

/**
 * The place to search around, checked: a two-letter country and a postcode
 * or a city (or both) of plausible shape. Throws `invalid_search`. A street is
 * only tidied and cut, never refused: Boxtal takes any text, and searches
 * around the postcode and the city when it does not know the street.
 */
export function checkPickupSearch(input: { country_code?: unknown, street?: unknown, postal_code?: unknown, city?: unknown }): BoxtalPickupSearch {
  const country = typeof input.country_code === 'string' ? input.country_code.trim() : ''
  if (!COUNTRY.test(country))
    throw new BoxtalPickupPointError('invalid_search', 'Pickup points are searched in a country: the delivery address has none.', 400)
  const postal = typeof input.postal_code === 'string' ? input.postal_code.replace(/\s+/g, ' ').trim() : ''
  const city = typeof input.city === 'string' ? input.city.replace(/\s+/g, ' ').trim() : ''
  if (postal && !POSTCODE.test(postal))
    throw new BoxtalPickupPointError('invalid_search', 'This postcode does not look like one: check it and search again.', 400)
  if (city && !CITY.test(city))
    throw new BoxtalPickupPointError('invalid_search', 'This city does not look like one: check it and search again.', 400)
  if (!postal && !city)
    throw new BoxtalPickupPointError('invalid_search', 'Enter a postcode or a city to search pickup points around.', 400)
  const street = typeof input.street === 'string' ? input.street.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_STREET).trim() : ''
  return {
    country_code: country.toLowerCase(),
    ...(street ? { street } : {}),
    ...(postal ? { postal_code: postal } : {}),
    ...(city ? { city } : {}),
  }
}

/**
 * The place a caller asks to search around, in the delivery address's
 * country: the address itself (street included) when it names none, the
 * address's town when it names a street alone (`streetOnly`), else exactly
 * the place named. Throws `invalid_search`.
 */
export function pickupSearchFor(given: { street?: unknown, postal_code?: unknown, city?: unknown }, address: FingerprintAddress | null | undefined): { search: BoxtalPickupSearch, streetOnly: boolean } {
  const placed = given.postal_code !== undefined || given.city !== undefined
  const streetOnly = !placed && given.street !== undefined
  return {
    search: checkPickupSearch({
      country_code: address?.country_code,
      street: placed || streetOnly ? given.street : address?.address_1,
      postal_code: placed ? given.postal_code : address?.postal_code,
      city: placed ? given.city : address?.city,
    }),
    streetOnly,
  }
}

/** The address fields a fingerprint covers, as Medusa's address holds them. */
export interface FingerprintAddress {
  address_1?: string | null
  postal_code?: string | null
  city?: string | null
  country_code?: string | null
}

const fold = (value: string | null | undefined) =>
  (value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * `sha256:<hex>` of the delivery address's street, postcode, city and
 * country, compared without case or extra spaces. A pickup choice holds the
 * fingerprint of the address it was made for: any change of those four
 * fields, even inside the same zone, makes the choice stale. The name, phone
 * and second address line do not count.
 */
export function deliveryAddressFingerprint(address: FingerprintAddress | null | undefined): string {
  const fields = [address?.address_1, address?.postal_code, address?.city, address?.country_code].map(fold)
  return `sha256:${createHash('sha256').update(JSON.stringify(fields)).digest('hex')}`
}

/** The pickup method data in `data`, when it has the shape `BoxtalPickupMethodData`; undefined otherwise. */
export function readPickupMethodData(data: unknown): BoxtalPickupMethodData | undefined {
  const record = data as Partial<BoxtalPickupMethodData> | null | undefined
  if (!record || typeof record !== 'object' || record.delivery_type !== 'pickup_point')
    return undefined
  const point = record.pickup_point
  if (!point || typeof point !== 'object' || typeof point.code !== 'string' || !point.code)
    return undefined
  if (typeof record.address_fingerprint !== 'string' || typeof record.offer_code !== 'string')
    return undefined
  if (!record.search || typeof record.search !== 'object' || typeof record.search.country_code !== 'string')
    return undefined
  return record as BoxtalPickupMethodData
}

/** Whether a pickup choice was made for this delivery address (see `deliveryAddressFingerprint`). */
export function pickupMatchesAddress(data: Pick<BoxtalPickupMethodData, 'address_fingerprint'>, address: FingerprintAddress | null | undefined): boolean {
  return data.address_fingerprint === deliveryAddressFingerprint(address)
}

const TIME = /^(\d{2}):(\d{2})(?::\d{2})?$/

function openingHours(days: unknown): BoxtalOpeningDay[] {
  const source = (days && typeof days === 'object' ? days : {}) as Record<string, unknown>
  return PARCEL_POINT_WEEKDAYS.map((weekday) => {
    const periods = Array.isArray(source[weekday]) ? source[weekday] as unknown[] : []
    return {
      day: weekday.toLowerCase() as BoxtalWeekday,
      periods: periods.flatMap((period) => {
        const { openingTime, closingTime } = (period ?? {}) as { openingTime?: unknown, closingTime?: unknown }
        const opens = typeof openingTime === 'string' ? openingTime.match(TIME) : null
        const closes = typeof closingTime === 'string' ? closingTime.match(TIME) : null
        return opens && closes ? [{ opens: `${opens[1]}:${opens[2]}`, closes: `${closes[1]}:${closes[2]}` }] : []
      }).slice(0, 4),
    }
  })
}

const coordinate = (value: unknown, limit: number): number | null => {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= limit ? Math.round(number * 1e6) / 1e6 : null
}

/**
 * One point of Boxtal's answer, normalised, or undefined when it lacks what a
 * buyer and a label need (code, name, street, city, country) or belongs to
 * another network than the offer's.
 */
export function normaliseParcelPoint(entry: unknown, network: string): BoxtalPickupPoint | undefined {
  const nearby = (entry ?? {}) as Partial<NearbyParcelPoint>
  const point = (nearby.parcelPoint ?? {}) as Partial<NearbyParcelPoint['parcelPoint']>
  const code = text(point.code, 64)
  const name = text(point.name, 120)
  const location = (point.location ?? {}) as Record<string, unknown>
  const street = text([location.number, location.street].filter(part => typeof part === 'string' || typeof part === 'number').join(' '), 160)
  const city = text(location.city, 80)
  const country = text(location.countryIsoCode ?? location.country, 2)
  if (!code || !/^[\w.-]+$/.test(code) || !name || !street || !city || !country || !COUNTRY.test(country))
    return undefined
  const networks = Array.isArray(point.compatibleNetworks) ? point.compatibleNetworks.filter((value): value is string => typeof value === 'string') : []
  if (networks.length && !networks.includes(network))
    return undefined
  const position = (location.position ?? {}) as { latitude?: unknown, longitude?: unknown }
  const latitude = coordinate(position.latitude, 90)
  const longitude = coordinate(position.longitude, 180)
  const distance = typeof nearby.distanceFromSearchLocation === 'number' && Number.isFinite(nearby.distanceFromSearchLocation) && nearby.distanceFromSearchLocation >= 0
    ? Math.round(nearby.distanceFromSearchLocation)
    : null
  return {
    code,
    name,
    network,
    address: { street, city, postal_code: text(location.postalCode, 16) ?? null, country_code: country.toLowerCase() },
    latitude: latitude !== null && longitude !== null ? latitude : null,
    longitude: latitude !== null && longitude !== null ? longitude : null,
    opening_hours: openingHours(point.openingDays),
    distance_m: distance,
  }
}

/**
 * The points of Boxtal's answer: each normalised (`normaliseParcelPoint`),
 * those of another country than searched or another network than the
 * offer's dropped, one per code, nearest first, `max` at most.
 */
export function normaliseParcelPoints(body: unknown, input: { network: string, countryCode: string, max?: number }): BoxtalPickupPoint[] {
  const content = (body as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content))
    return []
  const seen = new Set<string>()
  const points: BoxtalPickupPoint[] = []
  for (const entry of content) {
    const point = normaliseParcelPoint(entry, input.network)
    if (!point || point.address.country_code !== input.countryCode.toLowerCase() || seen.has(point.code))
      continue
    seen.add(point.code)
    points.push(point)
  }
  return points
    .sort((a, b) => (a.distance_m ?? Number.POSITIVE_INFINITY) - (b.distance_m ?? Number.POSITIVE_INFINITY))
    .slice(0, input.max ?? DEFAULT_PICKUP_MAX_RESULTS)
}

/** The point as the shipping method keeps it: without the distance, which depends on the search. */
export function pickupPointSnapshot(point: BoxtalPickupPoint): BoxtalPickupMethodData['pickup_point'] {
  const { distance_m: _distance, ...snapshot } = point
  return structuredClone(snapshot)
}

// --- The search, cached and throttled -----------------------------------------

export const DEFAULT_PICKUP_CACHE_TTL_MS = 2 * 60_000
export const DEFAULT_PICKUP_CACHE_MAX_ENTRIES = 200
export const DEFAULT_PICKUP_MAX_RESULTS = 20
export const DEFAULT_PICKUP_PER_CALLER_PER_MINUTE = 12
export const DEFAULT_PICKUP_GLOBAL_PER_MINUTE = 120
export const DEFAULT_PICKUP_BACK_OFF_MS = 15_000
export const MAX_PICKUP_BACK_OFF_MS = 5 * 60_000

/** The plugin's `pickupPoints` option. */
export interface BoxtalPickupPointsOptions {
  /** How long a search's answer is reused, in milliseconds. Default two minutes; 0 caches nothing. */
  cacheTtlMs?: number
  /** At most this many searches are kept. Default 200. */
  cacheMaxEntries?: number
  /** At most this many points are answered, nearest first. Default 20. */
  maxResults?: number
  /** Searches one caller (a cart) may make per minute. Default 12. */
  perCallerPerMinute?: number
  /** Searches the whole shop may send to Boxtal per minute. Default 120. */
  globalPerMinute?: number
  /** The first wait after Boxtal answers 429 or 5xx or cannot be reached, in milliseconds; doubled at each failure in a row, five minutes at most. Default 15 s. */
  backOffMs?: number
}

export type ValidatedPickupPointsOptions = Required<BoxtalPickupPointsOptions>

/** Checks the `pickupPoints` option; throws a message naming the field at fault. */
export function validatePickupPointsOptions(input: unknown): ValidatedPickupPointsOptions {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input)))
    throw new Error('pickupPoints must be an object')
  const options = (input ?? {}) as Record<string, unknown>
  const whole = (name: keyof BoxtalPickupPointsOptions, fallback: number, min: number, max: number): number => {
    const value = options[name] ?? fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      throw new Error(`pickupPoints.${name} must be a whole number between ${min} and ${max}`)
    return value
  }
  return {
    cacheTtlMs: whole('cacheTtlMs', DEFAULT_PICKUP_CACHE_TTL_MS, 0, 60 * 60_000),
    cacheMaxEntries: whole('cacheMaxEntries', DEFAULT_PICKUP_CACHE_MAX_ENTRIES, 1, 100_000),
    maxResults: whole('maxResults', DEFAULT_PICKUP_MAX_RESULTS, 1, 100),
    perCallerPerMinute: whole('perCallerPerMinute', DEFAULT_PICKUP_PER_CALLER_PER_MINUTE, 1, 10_000),
    globalPerMinute: whole('globalPerMinute', DEFAULT_PICKUP_GLOBAL_PER_MINUTE, 1, 100_000),
    backOffMs: whole('backOffMs', DEFAULT_PICKUP_BACK_OFF_MS, 100, MAX_PICKUP_BACK_OFF_MS),
  }
}

/** A sliding window of request times: `take` records one, or answers how long to wait. */
class Window {
  readonly #times: number[] = []
  constructor(readonly limit: number) {}

  /** 0 when one more request fits in the last minute (and records it), or `always`; else the milliseconds until one does. */
  take(now: number, always = false): number {
    while (this.#times.length && this.#times[0]! <= now - 60_000)
      this.#times.shift()
    if (this.#times.length >= this.limit && !always)
      return this.#times[this.#times.length - this.limit]! + 60_000 - now
    this.#times.push(now)
    return 0
  }
}

/** What a search answers. */
export interface PickupSearchResult {
  points: BoxtalPickupPoint[]
  /** True when the answer came from the cache (no request to Boxtal). */
  cached: boolean
}

/** One offer's part of `searchOffers`: its points, or why they could not be had. */
export interface PickupOfferSearchResult {
  offer: BoxtalOffer
  points?: BoxtalPickupPoint[]
  error?: BoxtalPickupPointError
  cached: boolean
}

/** What a search of several offers answers. */
export interface PickupOffersSearch {
  offers: PickupOfferSearchResult[]
  /**
   * Whether Boxtal knew the street searched: false when the points are those
   * around the postcode and the city. Left out when no street was searched, or
   * when it cannot be told (no point, or a search failed).
   */
  streetFound?: boolean
}

interface PickupDependencies {
  /** For tests. Default `Date.now`. */
  now?: () => number
  logger?: { warn: (message: string) => void }
}

const MAX_CALLERS = 5000

/**
 * The point search, for one shop: answers from a short cache, throttles each
 * caller and the shop, shares one request between identical searches in
 * flight, and waits after a failure Boxtal may recover from, doubling the
 * wait at each failure of the offer in a row. What fails for one offer waits
 * for that offer only, so one carrier's outage never hides the others' points:
 * a 5xx, an unreachable host or a time-out, and a 403 (an offer
 * the account may not search). What fails for the shop's account waits for
 * every offer: a 429 (Boxtal's rate limit is the account's) and a 401 (the
 * keys are the account's, every offer would be refused alike). A success
 * starts the offer's count over. `find` verifies a code by repeating the
 * search without the cache (and without the caller's throttle, which is for
 * the buyer's browsing), within the shop's throttle and back-off like every
 * search a visitor can cause. Only the check before a label is bought
 * (`forPurchase`) is never refused by either, though it counts as one of the
 * shop's searches: visitors must not be able to stop it.
 */
export class BoxtalPickupPoints {
  readonly #reader: BoxtalParcelPointReader
  readonly #options: ValidatedPickupPointsOptions
  readonly #now: () => number
  readonly #logger?: PickupDependencies['logger']
  readonly #cache = new Map<string, { at: number, points: BoxtalPickupPoint[] }>()
  readonly #inFlight = new Map<string, Promise<BoxtalPickupPoint[]>>()
  readonly #callers = new Map<string, Window>()
  readonly #global: Window
  /**
   * Per offer code: failures in a row, until when its searches wait, and how
   * many failures it has had (`generation`), so that a success clears the
   * wait only when no failure came after the request was sent.
   */
  readonly #offerBackOff = new Map<string, { failures: number, blockedUntil: number, generation: number }>()
  /** Until when every search waits (a 429 or a 401). */
  #shopBlockedUntil = 0

  constructor(reader: BoxtalParcelPointReader, options: BoxtalPickupPointsOptions | ValidatedPickupPointsOptions = {}, dependencies: PickupDependencies = {}) {
    this.#reader = reader
    this.#options = validatePickupPointsOptions(options)
    this.#now = dependencies.now ?? Date.now
    this.#logger = dependencies.logger
    this.#global = new Window(this.#options.globalPerMinute)
  }

  /**
   * The offer's points around a place, nearest first. `caller` (a cart id)
   * is throttled on its own. Throws `BoxtalPickupPointError`.
   */
  async search(input: { offer: BoxtalOffer, search: BoxtalPickupSearch, caller?: string }): Promise<PickupSearchResult> {
    const network = networkOf(input.offer)
    const key = cacheKey(input.offer.code, input.search)
    const now = this.#now()
    const hit = this.#cache.get(key)
    if (hit && now - hit.at < this.#options.cacheTtlMs)
      return { points: structuredClone(hit.points), cached: true }
    if (input.caller) {
      const wait = this.#caller(input.caller).take(now)
      if (wait > 0)
        throw new BoxtalPickupPointError('throttled', 'Too many searches in a short time: wait a moment, then search again.', 429, Math.ceil(wait / 1000))
    }
    const points = await this.#fetch(key, input.offer.code, network, input.search, true)
    return { points: structuredClone(points), cached: false }
  }

  /**
   * The points of several pickup offers around one place, each offer
   * searched as `search` does, in parallel. The caller's throttle counts the
   * whole call once (when any offer has to be asked of Boxtal). One offer's
   * failure is its own entry's `error`; the call throws only for the
   * caller's throttle.
   *
   * Boxtal never says that it does not know a street: it answers exactly as
   * without one. So a search with a street then asks one offer that answered
   * points once more without it (from the cache for the next street of the same
   * town), and the same points at the same distances mean `streetFound: false`.
   */
  async searchOffers(input: { offers: readonly BoxtalOffer[], search: BoxtalPickupSearch, caller?: string }): Promise<PickupOffersSearch> {
    const now = this.#now()
    const keys = input.offers.map(offer => cacheKey(offer.code, input.search))
    const uncached = keys.some((key) => {
      const hit = this.#cache.get(key)
      return !hit || now - hit.at >= this.#options.cacheTtlMs
    })
    if (uncached && input.caller) {
      const wait = this.#caller(input.caller).take(now)
      if (wait > 0)
        throw new BoxtalPickupPointError('throttled', 'Too many searches in a short time: wait a moment, then search again.', 429, Math.ceil(wait / 1000))
    }
    const offers = await Promise.all(input.offers.map(offer => this.#searchOffer(offer, input.search)))
    const { street, ...around } = input.search
    const witness = street ? offers.find(result => result.points?.length) : undefined
    const without = witness && await this.#searchOffer(witness.offer, around)
    return {
      offers,
      ...(without?.points ? { streetFound: !samePoints(witness!.points!, without.points) } : {}),
    }
  }

  async #searchOffer(offer: BoxtalOffer, search: BoxtalPickupSearch): Promise<PickupOfferSearchResult> {
    try {
      return { offer, ...await this.search({ offer, search }) }
    }
    catch (error) {
      if (error instanceof BoxtalPickupPointError)
        return { offer, error, cached: false }
      throw error
    }
  }

  /**
   * The point with this exact code among the offer's points around the
   * place, asked of Boxtal again (never from the cache); undefined when
   * Boxtal no longer lists it there. Throws `BoxtalPickupPointError`.
   *
   * `forPurchase` is for a purchase by the staff only, never for a call a
   * visitor can cause: Boxtal is asked whatever the visitors' searches used up.
   */
  async find(input: { offer: BoxtalOffer, search: BoxtalPickupSearch, code: string, forPurchase?: boolean }): Promise<BoxtalPickupPoint | undefined> {
    const network = networkOf(input.offer)
    const key = `verify ${cacheKey(input.offer.code, input.search)}`
    const points = await this.#fetch(key, input.offer.code, network, input.search, false, input.forPurchase)
    return structuredClone(points.find(point => point.code === input.code))
  }

  /** Forgets the cache, the throttles and the back-off (tests). */
  clear(): void {
    this.#cache.clear()
    this.#callers.clear()
    this.#offerBackOff.clear()
    this.#shopBlockedUntil = 0
  }

  #caller(id: string): Window {
    let window = this.#callers.get(id)
    if (!window) {
      if (this.#callers.size >= MAX_CALLERS)
        this.#callers.delete(this.#callers.keys().next().value!)
      window = new Window(this.#options.perCallerPerMinute)
      this.#callers.set(id, window)
    }
    return window
  }

  #fetch(key: string, offerCode: string, network: string, search: BoxtalPickupSearch, browsing: boolean, forPurchase = false): Promise<BoxtalPickupPoint[]> {
    const running = this.#inFlight.get(key)
    if (running)
      return running
    const now = this.#now()
    const blockedUntil = Math.max(this.#shopBlockedUntil, this.#offerBackOff.get(offerCode)?.blockedUntil ?? 0)
    if (now < blockedUntil && !forPurchase)
      return Promise.reject(this.#unavailable(blockedUntil - now))
    const wait = this.#global.take(now, forPurchase)
    if (wait > 0)
      return Promise.reject(new BoxtalPickupPointError('throttled', 'Pickup points are searched too often right now: wait a moment, then search again.', 429, Math.ceil(wait / 1000)))

    const generation = this.#offerBackOff.get(offerCode)?.generation ?? 0
    const request = this.#reader.searchParcelPoints({
      shippingOfferCode: offerCode,
      operationType: 'ARRIVAL',
      countryIsoCode: search.country_code.toUpperCase(),
      ...(search.postal_code ? { postalCode: search.postal_code } : {}),
      ...(search.city ? { city: search.city } : {}),
      ...(search.street ? { street: search.street } : {}),
    }).then((body) => {
      // A search sent before a newer failure of the offer proves nothing about
      // it: the wait that failure set stays.
      const state = this.#offerBackOff.get(offerCode)
      if (state && state.generation === generation) {
        state.failures = 0
        state.blockedUntil = 0
      }
      const points = normaliseParcelPoints(body, { network, countryCode: search.country_code, max: this.#options.maxResults })
      if (browsing && this.#options.cacheTtlMs > 0)
        this.#remember(key, points)
      return points
    }, (error: unknown) => {
      throw this.#failure(offerCode, error)
    }).finally(() => {
      this.#inFlight.delete(key)
    })
    this.#inFlight.set(key, request)
    return request
  }

  #remember(key: string, points: BoxtalPickupPoint[]): void {
    this.#cache.delete(key)
    if (this.#cache.size >= this.#options.cacheMaxEntries)
      this.#cache.delete(this.#cache.keys().next().value!)
    this.#cache.set(key, { at: this.#now(), points })
  }

  #failure(offerCode: string, error: unknown): BoxtalPickupPointError {
    if (error instanceof BoxtalApiError && (error.status === 400 || error.status === 404 || error.status === 422))
      return new BoxtalPickupPointError('invalid_search', 'No pickup point can be searched around this place: check the postcode and city, then search again.', 400)
    const shopWide = error instanceof BoxtalApiError && (error.status === 429 || error.status === 401)
    const backOff = shopWide || error instanceof BoxtalTransportError || (error instanceof BoxtalApiError && (error.status === 403 || error.status >= 500))
    if (!backOff) {
      this.#logger?.warn(`medusa-plugin-boxtal: the pickup-point search of ${offerCode} failed (${error instanceof BoxtalApiError ? `HTTP ${error.status}` : (error as Error)?.name ?? 'error'}).`)
      return this.#unavailable(0)
    }
    const state = this.#offerBackOff.get(offerCode) ?? { failures: 0, blockedUntil: 0, generation: 0 }
    state.failures += 1
    state.generation += 1
    const delay = Math.min(this.#options.backOffMs * 2 ** (state.failures - 1), MAX_PICKUP_BACK_OFF_MS)
    const until = this.#now() + delay
    state.blockedUntil = Math.max(state.blockedUntil, until)
    this.#offerBackOff.set(offerCode, state)
    if (shopWide)
      this.#shopBlockedUntil = Math.max(this.#shopBlockedUntil, until)
    this.#logger?.warn(`medusa-plugin-boxtal: the pickup-point search of ${offerCode} failed (${error instanceof BoxtalApiError ? `HTTP ${error.status}` : (error as BoxtalTransportError).kind}); ${shopWide ? 'every search waits' : 'its searches wait'} ${Math.round(delay / 1000)} s.`)
    return this.#unavailable(delay)
  }

  #unavailable(waitMs: number): BoxtalPickupPointError {
    return new BoxtalPickupPointError(
      'unavailable',
      'Pickup points cannot be loaded right now: try again in a moment, or choose home delivery.',
      503,
      waitMs > 0 ? Math.ceil(waitMs / 1000) : undefined,
    )
  }
}

/** A pickup offer's network; a home offer has none and cannot be searched. */
function networkOf(offer: BoxtalOffer): string {
  if (offer.deliveryType !== 'pickup_point' || !offer.network)
    throw new BoxtalPickupPointError('invalid_search', `The offer ${offer.code} does not deliver to pickup points.`, 400)
  return offer.network
}

function cacheKey(offerCode: string, search: BoxtalPickupSearch): string {
  return [offerCode, search.country_code, fold(search.postal_code), fold(search.city), fold(search.street)].join('|')
}

/** The same points at the same distances: two searches made around one spot. */
function samePoints(a: readonly BoxtalPickupPoint[], b: readonly BoxtalPickupPoint[]): boolean {
  return a.length === b.length && a.every((point, index) => point.code === b[index]!.code && point.distance_m === b[index]!.distance_m)
}
