import type {
  CalculatedShippingOptionPrice,
  CalculateShippingOptionPriceContext,
  CreateFulfillmentResult,
  FulfillmentOption,
  Logger,
  ValidateFulfillmentDataContext,
} from '@medusajs/framework/types'
import type { BoxtalFulfillmentData, BoxtalHomeMethodData, BoxtalOffer, BoxtalPickupMethodData, BoxtalPickupSearch, BoxtalPriceResult, QuoteItem, ResolvedOptionOffer, ValidatedBoxtalOptions } from '../../boxtal'
import { AbstractFulfillmentProviderService, MedusaError } from '@medusajs/framework/utils'
import {
  BoxtalClient,
  BoxtalLiveRates,
  BoxtalNoPriceError,
  BoxtalPickupPointError,
  BoxtalPickupPoints,
  checkPickupSearch,
  deliveryAddressFingerprint,
  isAmount,
  offersServing,
  optionOffers,
  pickupMatchesAddress,
  pickupPointSnapshot,
  readPickupMethodData,
  toHomeOptionData,
  toOptionData,
  toPickupPointsOptionData,
  validateBoxtalOptions,
} from '../../boxtal'

/** A cart line as Medusa's price calculation context holds it (`cartFieldsForCalculateShippingOptionsPrices`). */
interface ContextItem {
  quantity?: unknown
  variant?: { weight?: unknown, length?: unknown, width?: unknown, height?: unknown } | null
  product?: { weight?: unknown } | null
}

interface ContextAddress {
  address_1?: string | null
  country_code?: string | null
  postal_code?: string | null
  city?: string | null
}

/** What the price calculation reads of the cart: its context, or `validateFulfillmentData`'s, which holds the same. */
interface CartContext {
  currency_code?: string | null
  shipping_address?: ContextAddress | null
  items?: ContextItem[] | null
  from_location?: { address?: ContextAddress | null } | null
}

/** One offer with what pricing it for the cart gave. */
interface PricedOffer {
  entry: ResolvedOptionOffer
  result: BoxtalPriceResult | BoxtalNoPriceError
}

/**
 * An offer behind an option's price, returned beside the amount: the one a home
 * option is sold at (`boxtal_offer`), and those Boxtal quoted
 * (`boxtal_offers`). Medusa's `POST /store/shipping-options/:id/calculate`
 * answers the provider's price as it is, in `calculated_price`.
 */
export interface BoxtalPricedOffer {
  offer_code: string
  carrier: string
  service: string
  /** Calendar days from hand-over to delivery, as quoted; absent when the quotation gives none or the price is a fallback. */
  delivery_days?: number
  /** Tax-inclusive, in EUR: only in a home option's `boxtal_offers`, for a storefront to offer the choice. */
  amount?: number
}

function pricedOffer({ offer }: ResolvedOptionOffer, price: Extract<BoxtalPriceResult, { amount: number }>): BoxtalPricedOffer {
  const days = price.source === 'live' ? price.delivery?.days : undefined
  return { offer_code: offer.code, carrier: offer.carrier, service: offer.service, ...(days === undefined ? {} : { delivery_days: days }) }
}

const POINT_CODE = /^[\w.-]{1,64}$/

/** Medusa's logger, when the container has one: Medusa's container throws for a name it does not hold. */
function loggerOf(container: Record<string, unknown>): Logger | undefined {
  try {
    return container.logger as Logger | undefined
  }
  catch {
    return undefined
  }
}

const measure = (value: unknown): number | null => {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : null
}

/**
 * The Fulfillment Module provider for Boxtal. Registered with id `boxtal`, so
 * its provider id is `boxtal_boxtal`.
 *
 * Prices: an option with `price_type: calculated` is priced for the cart by
 * Boxtal's API v1 quotation (`liveRates`), with the option's fallback when no
 * live price can be had, and no price (so it is not offered) when Boxtal
 * answers without its offer; a flat option keeps its own price. Returns are
 * refused.
 *
 * An option names one offer (`offer_code`), or several of one delivery type
 * (`offers`). Among pickup offers the buyer chooses by choosing a point, and
 * the option's price is that point's offer's, the cheapest of them until a
 * point is chosen. Among home offers the one the caller names is sold,
 * else the cheapest quoted for the address (`cheapestHome`): it is
 * saved on the method when the buyer chooses the option, then priced and
 * booked whatever the quotes become.
 *
 * Pickup points: a pickup offer's shipping method is accepted only with a
 * point found again in Boxtal's own answer to the point search
 * (`validateFulfillmentData`); it holds the fingerprint of the address it was
 * chosen for, and loses its price, so Medusa drops the method, as soon as
 * the cart's address no longer matches it (`calculatePrice`).
 */
export class BoxtalFulfillmentProviderService extends AbstractFulfillmentProviderService {
  static identifier = 'boxtal'

  readonly #options: ValidatedBoxtalOptions
  readonly #rates: BoxtalLiveRates
  readonly #points: BoxtalPickupPoints

  /** Called by Medusa's provider loader before registering: wrong options stop the start. */
  static validateOptions(options: Record<string, unknown>): void {
    validateBoxtalOptions(options)
  }

  constructor(container: Record<string, unknown>, options: Record<string, unknown>) {
    super()
    this.#options = validateBoxtalOptions(options)
    const logger = loggerOf(container)
    this.#rates = new BoxtalLiveRates(
      { ...this.#options.liveRates, weightUnit: this.#options.weightUnit, dimensionUnit: this.#options.dimensionUnit },
      logger ? { logger } : {},
    )
    if (!this.#rates.live)
      logger?.warn('medusa-plugin-boxtal: liveRates has no API v1 keys, so Boxtal options with a calculated price charge their fallback price.')
    // Verifies chosen points only: always asks Boxtal again, never from a cache.
    const client = new BoxtalClient({ ...this.#options, timeoutMs: this.#options.requestTimeoutMs })
    this.#points = new BoxtalPickupPoints(client, this.#options.pickupPoints, logger ? { logger } : {})
  }

  /**
   * The catalogue, one option per offer, and the options of several
   * carriers, home and pickup, with every such offer the catalogue has.
   */
  async getFulfillmentOptions(): Promise<FulfillmentOption[]> {
    const options: FulfillmentOption[] = this.#options.catalogue.map(offer => ({ ...toOptionData(offer) }))
    for (const several of [toHomeOptionData(this.#options.catalogue), toPickupPointsOptionData(this.#options.catalogue)]) {
      if (several.offers?.length)
        options.push({ ...several })
    }
    return options
  }

  /**
   * True when `data` names a catalogue offer with its own delivery type and
   * network, or several offers of the catalogue (`offers`) with their common
   * delivery type, and is not a return. Medusa 2.23.2 calls this only
   * through the Fulfillment Module's `validateFulfillmentOption`.
   */
  async validateOption(data: Record<string, unknown>): Promise<boolean> {
    if (data.is_return === true)
      return false
    const offers = optionOffers(data, this.#options.catalogue)
    if (!offers)
      return false
    if (data.offers !== undefined)
      return data.delivery_type === offers[0]!.offer.deliveryType && data.network === undefined
    const offer = offers[0]!.offer
    return data.delivery_type === offer.deliveryType
      && (data.network ?? undefined) === offer.network
  }

  /**
   * Builds the shipping method's data itself; whatever else the caller sent
   * is dropped. A home offer: `{ offer_code, delivery_type: 'home' }`, from
   * the option alone; on an option of several home offers, the one the caller
   * names (`offer_code`), refused when it is not one of the option's sold for
   * this address, else the cheapest quoted now for the cart (`cheapestHome`),
   * with its `carrier` and `service`, and `offer_chosen: true` when the caller
   * says a buyer chose the named offer. A pickup offer: the caller names a point
   * (`pickup_point_code`), the offer it was listed for (`offer_code`, one of
   * the option's offers serving the cart's country; needed only when there
   * are several) and, optionally, the place it searched around
   * (`pickup_point_search: { postal_code?, city? }`, default the cart's
   * address; the country is always the cart's). The offer's search is
   * repeated without the cache, the exact code must be in Boxtal's answer,
   * and the data holds that offer, the point as Boxtal described it, that
   * search and the fingerprint of the cart's address
   * (`BoxtalPickupMethodData`). An option whose offers do not serve the
   * cart's country is refused.
   */
  async validateFulfillmentData(
    optionData: Record<string, unknown>,
    data: Record<string, unknown>,
    context: ValidateFulfillmentDataContext,
  ): Promise<BoxtalHomeMethodData | BoxtalPickupMethodData> {
    const offers = optionOffers(optionData, this.#options.catalogue)
    if (!offers) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'This shipping option names no Boxtal offer of the catalogue: choose another delivery method.',
      )
    }
    const address = (context as unknown as { shipping_address?: ContextAddress | null }).shipping_address
    const serving = offersServing(offers, address?.country_code)
    if (!serving.length) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'This delivery option is not offered for the delivery address\'s country: choose another delivery method.',
      )
    }
    const first = serving[0]!.offer
    if (first.deliveryType === 'home') {
      if (optionData.offers === undefined)
        return { offer_code: first.code, delivery_type: 'home' }
      const named = typeof data?.offer_code === 'string' ? data.offer_code : undefined
      const entries = named === undefined ? serving : serving.filter(entry => entry.offer.code === named)
      const sold = cheapestHome(await this.#priceOffers(entries, context as unknown as CartContext))
      if (!sold) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          'This delivery option is not offered for the delivery address right now: choose another delivery method.',
        )
      }
      const { code, carrier, service } = sold.entry.offer
      return { offer_code: code, delivery_type: 'home', carrier, service, ...(named !== undefined && data.offer_chosen === true ? { offer_chosen: true as const } : {}) }
    }
    if (!POINT_CODE.test(typeof data?.pickup_point_code === 'string' ? data.pickup_point_code.trim() : '')) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'Choose a pickup point for this delivery option (pickup_point_code).',
      )
    }
    const given = typeof data?.offer_code === 'string' ? data.offer_code : undefined
    const chosen = given !== undefined ? serving.find(entry => entry.offer.code === given) : serving.length === 1 ? serving[0] : undefined
    if (!chosen) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        given !== undefined
          ? 'This pickup point\'s carrier is not offered with this delivery option for the delivery address: choose another pickup point.'
          : 'Name the offer the pickup point was listed for (offer_code), as the pickup-point search answered it.',
      )
    }
    return await this.#validatePickup(chosen.offer, data ?? {}, address)
  }

  async #validatePickup(offer: BoxtalOffer, data: Record<string, unknown>, address: ContextAddress | null | undefined): Promise<BoxtalPickupMethodData> {
    const code = typeof data.pickup_point_code === 'string' ? data.pickup_point_code.trim() : ''
    if (!POINT_CODE.test(code)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'Choose a pickup point for this delivery option (pickup_point_code).',
      )
    }
    const country = address?.country_code?.trim().toLowerCase()
    if (!country) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'Enter the delivery address before choosing a pickup point.',
      )
    }
    const given = (data.pickup_point_search ?? {}) as Record<string, unknown>
    if (typeof given !== 'object' || Array.isArray(given))
      throw new MedusaError(MedusaError.Types.INVALID_DATA, 'pickup_point_search must be an object with a postal_code and a city.')
    if (given.country_code !== undefined && String(given.country_code).trim().toLowerCase() !== country) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'A pickup point is chosen in the delivery address\'s country.',
      )
    }
    const searched = given.postal_code !== undefined || given.city !== undefined
    let search: BoxtalPickupSearch
    try {
      search = checkPickupSearch({
        country_code: country,
        postal_code: searched ? given.postal_code : address?.postal_code ?? undefined,
        city: searched ? given.city : address?.city ?? undefined,
      })
    }
    catch (error) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, (error as Error).message)
    }

    let point
    try {
      point = await this.#points.find({ offer, search, code })
    }
    catch (error) {
      if (error instanceof BoxtalPickupPointError)
        throw new MedusaError(error.code === 'invalid_search' ? MedusaError.Types.INVALID_DATA : MedusaError.Types.NOT_ALLOWED, error.message)
      throw error
    }
    if (!point) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'This pickup point is not offered for this delivery option around the place searched any more: choose another pickup point.',
      )
    }
    return {
      offer_code: offer.code,
      delivery_type: 'pickup_point',
      network: offer.network!,
      pickup_point: pickupPointSnapshot(point),
      search,
      address_fingerprint: deliveryAddressFingerprint(address),
      verified_at: new Date().toISOString(),
    }
  }

  /**
   * Medusa asks this when a calculated option is created or updated, with the
   * whole option. True when its data names offers of the catalogue (one, or
   * several of one delivery type) that each have a fallback price (its
   * own, the option's `fallback_amount`, else `liveRates.fallbackAmounts`),
   * so that checkout has a price to charge when Boxtal does not answer.
   */
  async canCalculate(option: { data?: Record<string, unknown> | null } | Record<string, unknown>): Promise<boolean> {
    const data = ((option as { data?: unknown }).data ?? {}) as Record<string, unknown>
    const offers = optionOffers(data, this.#options.catalogue)
    if (!offers || data.is_return === true)
      return false
    return offers.every(entry => this.#rates.fallbackFor(entry.offer.code, entry.fallbackAmount) !== undefined)
  }

  /**
   * The price of a calculated option for the cart in `context`: the live
   * tax-inclusive EUR price of the option's offer from Boxtal's API v1
   * quotation (from the stock location's address to the shipping address,
   * the cart's items as one parcel), else the offer's fallback price, with a
   * warning in the log.
   *
   * No price (`calculated_amount` undefined), so that the option is not
   * offered and Medusa removes a method of it from the cart: none of the
   * option's offers serves the cart's country (`countries`), Boxtal answered
   * the quotation without the offer, or the destination postcode is one
   * Boxtal cannot quote (a Dutch postcode without its letters).
   *
   * The offer priced is the one the method was saved with, whatever the
   * option has become, so that nobody is charged one carrier's price for
   * another's delivery: the offer a pickup `data` names
   * (`offer_code`), or a home method's (`{ offer_code, delivery_type: 'home' }`).
   * There is no price when the option no longer has that offer or it no
   * longer serves the country, so Medusa drops the method and the buyer
   * chooses again: the offer paid for is always the offer whose label is
   * bought. Without a named offer (a new choice), the price is the cheapest of
   * the option's offers serving the country; for a home option, the cheapest
   * quoted, else the first listed that has only its fallback, and the answer
   * also names that offer (`boxtal_offer`, `BoxtalPricedOffer`) and, for an
   * option of several offers, lists those quoted, the cheapest first, each with
   * its amount (`boxtal_offers`). The amount
   * depends on `data` through that offer code only; a caller's data for a home
   * option that is not a home method's is ignored. Medusa prices a method it adds with
   * what the caller sent, then again with the data stored
   * (`validateFulfillmentData`'s) when it refreshes the cart's methods
   * within the same request, so the amount kept is the stored offer's.
   *
   * For a pickup offer, when `data` is a pickup method's data (Medusa passes
   * the stored method's data when it refreshes the cart's methods, after an
   * address change among others) and the cart's address no longer matches
   * the fingerprint the point was chosen for, there is no price either: a
   * stale pickup point never stays on a cart.
   *
   * A pickup price also names the offers it was taken from that Boxtal quoted
   * for this address, each with its delay (`boxtal_offers`), for the
   * storefront to say how long delivery takes: never an offer charged at its
   * fallback, and no field at all when none was quoted. Information only.
   */
  async calculatePrice(
    optionData: Record<string, unknown>,
    data: Record<string, unknown>,
    context: CalculateShippingOptionPriceContext,
  ): Promise<CalculatedShippingOptionPrice & { boxtal_offer?: BoxtalPricedOffer, boxtal_offers?: BoxtalPricedOffer[] }> {
    const offers = optionOffers(optionData, this.#options.catalogue)
    if (!offers) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        'This shipping option names no Boxtal offer of the catalogue: its price cannot be calculated.',
      )
    }
    const cart = context as unknown as CartContext
    if (cart.currency_code && cart.currency_code.toLowerCase() !== 'eur') {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        'Boxtal prices are in EUR: this option cannot be priced for a cart in another currency.',
      )
    }
    const none = { calculated_amount: undefined as unknown as number, is_calculated_price_tax_inclusive: true }
    const chosen = offers[0]!.offer.deliveryType === 'pickup_point' ? readPickupMethodData(data) : undefined
    if (chosen && !pickupMatchesAddress(chosen, cart.shipping_address))
      return none
    const serving = offersServing(offers, cart.shipping_address?.country_code)
    const named = namedOffer(offers[0]!.offer.deliveryType, data)
    const priced: ResolvedOptionOffer[] = named !== undefined ? serving.filter(entry => entry.offer.code === named) : serving
    if (!priced.length)
      return none

    const results = await this.#priceOffers(priced, cart)
    if (offers[0]!.offer.deliveryType === 'home') {
      const sold = cheapestHome(results)
      if (sold) {
        const quoted = optionData.offers === undefined
          ? []
          : results
              .flatMap(({ entry, result }) => !(result instanceof BoxtalNoPriceError) && result.source === 'live' ? [{ ...pricedOffer(entry, result), amount: result.amount }] : [])
              .sort((a, b) => a.amount - b.amount)
        return {
          calculated_amount: sold.price.amount,
          is_calculated_price_tax_inclusive: true,
          boxtal_offer: pricedOffer(sold.entry, sold.price),
          ...(quoted.length ? { boxtal_offers: quoted } : {}),
        }
      }
    }
    const amounts = results.flatMap(({ result }) => !(result instanceof BoxtalNoPriceError) && result.amount !== undefined ? [result.amount] : [])
    if (amounts.length) {
      const quoted = results.flatMap(({ entry, result }) => !(result instanceof BoxtalNoPriceError) && result.source === 'live' ? [pricedOffer(entry, result)] : [])
      return {
        calculated_amount: Math.min(...amounts),
        is_calculated_price_tax_inclusive: true,
        ...(quoted.length ? { boxtal_offers: quoted } : {}),
      }
    }
    if (results.some(({ result }) => result instanceof BoxtalNoPriceError)) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        'This Boxtal shipping option cannot be priced right now: choose another delivery method.',
      )
    }
    return none
  }

  /** Prices each offer for the cart, in parallel: one quotation per carrier, kept in memory (`BoxtalLiveRates`). */
  async #priceOffers(entries: readonly ResolvedOptionOffer[], cart: CartContext): Promise<PricedOffer[]> {
    const address = (value: ContextAddress | null | undefined) => ({
      countryCode: value?.country_code ?? undefined,
      postalCode: value?.postal_code ?? undefined,
      city: value?.city ?? undefined,
    })
    const items: QuoteItem[] = (cart.items ?? []).map(item => ({
      quantity: measure(item.quantity) ?? 0,
      weight: measure(item.variant?.weight) ?? measure(item.product?.weight),
      length: measure(item.variant?.length),
      width: measure(item.variant?.width),
      height: measure(item.variant?.height),
    }))
    return await Promise.all(entries.map(async (entry): Promise<PricedOffer> => {
      try {
        const result = await this.#rates.price({
          offerCode: entry.offer.code,
          ...(isAmount(entry.fallbackAmount) ? { fallbackAmount: entry.fallbackAmount } : {}),
          origin: address(cart.from_location?.address),
          destination: address(cart.shipping_address),
          items,
        })
        return { entry, result }
      }
      catch (error) {
        if (error instanceof BoxtalNoPriceError)
          return { entry, result: error }
        throw error
      }
    }))
  }

  /**
   * Prepares the fulfilment and buys nothing: the label is bought by a
   * separate purchase step, from the state written here.
   */
  async createFulfillment(data: Record<string, unknown>): Promise<CreateFulfillmentResult> {
    const offer = this.#offer(data)
    if (!offer) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        'A Boxtal fulfilment needs the order\'s Boxtal shipping method: its data names no Boxtal offer of the catalogue.',
      )
    }
    const prepared: BoxtalFulfillmentData = {
      state: 'prepared',
      offer_code: offer.code,
      delivery_type: offer.deliveryType,
      ...(offer.network ? { network: offer.network } : {}),
      method_data: data,
    }
    return { data: prepared as unknown as Record<string, unknown>, labels: [] }
  }

  /**
   * Medusa's native cancellation calls this last, with the fulfilment's
   * stored data, and rolls the cancellation back when it throws. Nothing
   * active at Boxtal (`prepared`, `rejected`, `cancelled`): it calls nobody.
   * A purchase in flight or of unknown outcome (`submitting`, `unknown`) and
   * a bought label (`booked`) are refused: the label is cancelled at Boxtal
   * first, through the plugin's cancel route, which then runs this
   * cancellation itself.
   */
  async cancelFulfillment(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const state = (data as Partial<BoxtalFulfillmentData>).state
    if (state === undefined || state === 'prepared' || state === 'rejected' || state === 'cancelled')
      return {}
    if (state === 'booked') {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        'This fulfilment has a Boxtal label: cancel it from the order\'s Boxtal panel, which cancels the label at Boxtal before cancelling the fulfilment.',
      )
    }
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `This fulfilment's Boxtal label purchase is ${state === 'submitting' ? 'in progress' : 'of unknown outcome'}: check it with Boxtal and resolve it from the order's Boxtal panel before cancelling.`,
    )
  }

  async createReturnFulfillment(): Promise<CreateFulfillmentResult> {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      'Boxtal shipping options do not handle returns: use another provider\'s return option.',
    )
  }

  /** The catalogue offer that `data.offer_code` (or `data.id`) names. */
  #offer(data: Record<string, unknown>): BoxtalOffer | undefined {
    const code = data.offer_code ?? data.id
    return typeof code === 'string'
      ? this.#options.catalogue.find(offer => offer.code === code)
      : undefined
  }
}

/**
 * The offer a method's data was saved with, to be priced and booked as is:
 * any `offer_code` of a pickup option's data (the point's offer, which
 * `validateFulfillmentData` checks), and a home method's own
 * (`delivery_type: 'home'`, as `validateFulfillmentData` builds it).
 */
function namedOffer(deliveryType: BoxtalOffer['deliveryType'], data: Record<string, unknown> | null | undefined): string | undefined {
  if (typeof data?.offer_code !== 'string')
    return undefined
  return deliveryType === 'pickup_point' || data.delivery_type === 'home' ? data.offer_code : undefined
}

/**
 * The home offer to sell among those priced for a cart: the cheapest
 * Boxtal quoted (the first listed among equals), else, when no quotation could
 * be had, the first listed with a fallback price. An offer Boxtal answered
 * without, or refused to quote, is never one. A quoted offer wins over a
 * cheaper fallback: a fallback is a guess.
 */
function cheapestHome(priced: readonly PricedOffer[]): { entry: ResolvedOptionOffer, price: Extract<BoxtalPriceResult, { amount: number }> } | undefined {
  const sellable = priced.flatMap(({ entry, result }) =>
    result instanceof BoxtalNoPriceError || result.source === 'not_offered' ? [] : [{ entry, price: result }])
  const quoted = sellable.filter(({ price }) => price.source === 'live')
  return quoted.length
    ? quoted.reduce((cheapest, candidate) => candidate.price.amount < cheapest.price.amount ? candidate : cheapest)
    : sellable[0]
}
