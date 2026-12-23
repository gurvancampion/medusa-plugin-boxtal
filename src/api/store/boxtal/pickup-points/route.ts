import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { BoxtalOffer, BoxtalPickupPoints, BoxtalPickupSearch, PickupOfferSearchResult, PickupOffersSearch } from '../../../../boxtal'
import type BoxtalModuleService from '../../../../modules/boxtal/service'
import type { PickupPointsBody } from '../../../validators'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { calculateShippingOptionsPricesWorkflow, listShippingOptionsForCartWorkflow } from '@medusajs/medusa/core-flows'
import { BOXTAL_PROVIDER_ID, BoxtalPickupPointError, offersServing, optionOffers, pickupSearchFor } from '../../../../boxtal'
import { BOXTAL_MODULE } from '../../../../modules/boxtal'

function refuse(res: MedusaResponse, status: number, code: string, message: string, retryAfterSeconds?: number) {
  if (retryAfterSeconds)
    res.setHeader('retry-after', String(retryAfterSeconds))
  res.status(status).json({
    type: status === 400 ? 'invalid_data' : status === 404 ? 'not_found' : status === 429 ? 'too_many_requests' : status === 409 ? 'not_allowed' : 'unexpected_state',
    code,
    message,
    ...(retryAfterSeconds ? { retry_after: retryAfterSeconds } : {}),
  })
}

/** One pickup offer of the option for the cart: its price, and how its search went. */
interface OfferSummary {
  offer_code: string
  carrier: string
  service: string
  network: string
  /** The offer's price for the cart (EUR, tax included), or null when it is not offered or could not be priced. */
  amount: number | null
  /** `ok`: searched and priced; `not_offered`: Boxtal does not sell it for this cart; `unavailable`: its search or its pricing failed. */
  status: 'ok' | 'not_offered' | 'unavailable'
  points: number
}

/**
 * `POST /store/boxtal/pickup-points` with `{ cart_id, shipping_option_id, street?, postal_code?, city? }`:
 * the pickup points of one of the cart's Boxtal pickup options, nearest first,
 * around the cart's shipping address, street included, or around another place
 * in the same country: a street, a postcode, a city. It reads and changes
 * nothing, but is a `POST` so that a buyer's address is never in a URL, which
 * request logs keep. The offers come from the option, never from the caller:
 * an option the cart is not offered, or that is not a Boxtal pickup option,
 * is refused. Every offer of the option serving the cart's country is
 * searched and priced for the cart in parallel; the points of an offer that
 * is not offered (no price) are left out. Answers
 * `{ pickup_points, search, offers, street_found? }`: each point with its `offer_code`,
 * `carrier`, `service` and `amount` (the price the cart pays for it, which
 * the storefront sends back as `offer_code` with the chosen `pickup_point_code`),
 * `search` (sent back unchanged as `pickup_point_search`), one entry per offer, and,
 * when a street was searched, whether Boxtal knew it: with `street_found`
 * false the points are those around the postcode and the city.
 *
 * Searches are cached briefly in the process, throttled per cart (once per
 * request) and for the shop, and wait after Boxtal's 429 and 5xx. An offer
 * whose search or pricing failed is `unavailable` in `offers` and the others'
 * points are listed; only when every offered carrier failed is the search
 * refused (`everyCarrierFailed`: 400 `invalid_search` when each refused the
 * place, else 429 or 503, with `retry-after` when a wait is known). An offer
 * Medusa prices with no amount is `not_offered`; one whose pricing threw
 * (no quotation and no fallback) is a failure, never "not offered". Needs the
 * publishable key, like every Store API route.
 */
export async function POST(req: MedusaRequest<PickupPointsBody>, res: MedusaResponse) {
  const module = req.scope.resolve<BoxtalModuleService>(BOXTAL_MODULE)
  if (!module.enabled())
    return refuse(res, 409, 'boxtal_disabled', 'Delivery to a pickup point is not available right now: choose another delivery option.')

  const { cart_id: cartId, shipping_option_id: optionId, ...given } = req.validatedBody
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [cart] } = await query.graph({
    entity: 'cart',
    fields: ['id', 'completed_at', 'shipping_address.country_code', 'shipping_address.address_1', 'shipping_address.postal_code', 'shipping_address.city'],
    filters: { id: cartId },
  })
  if (!cart)
    return refuse(res, 404, 'cart_not_found', 'This cart does not exist.')
  if (cart.completed_at)
    return refuse(res, 409, 'cart_completed', 'This cart is already an order.')
  const address = cart.shipping_address
  if (!address?.country_code)
    return refuse(res, 400, 'no_shipping_address', 'Enter the delivery address before choosing a pickup point.')

  const { result: options } = await listShippingOptionsForCartWorkflow(req.scope).run({
    input: { cart_id: cartId, option_ids: [optionId], is_return: false },
  })
  const option = (options as { id: string, provider_id?: string, data?: Record<string, unknown> | null }[]).find(candidate => candidate.id === optionId)
  const offers = option?.provider_id === BOXTAL_PROVIDER_ID ? optionOffers(option.data, module.catalogue()) : undefined
  if (!offers || offers[0]!.offer.deliveryType !== 'pickup_point')
    return refuse(res, 400, 'not_a_pickup_option', 'This delivery option is not a pickup-point option of this cart.')

  let place: ReturnType<typeof pickupSearchFor>
  try {
    place = pickupSearchFor(given, address)
  }
  catch (error) {
    if (error instanceof BoxtalPickupPointError)
      return refuse(res, error.status, error.code, error.message, error.retryAfterSeconds)
    throw error
  }

  const serving = offersServing(offers, address.country_code).map(entry => entry.offer)
  const several = offers.length > 1
  let found: PickupOffersSearch & { search: BoxtalPickupSearch }
  let prices: Price[]
  try {
    [found, prices] = await Promise.all([
      searchAround(module.pickupPoints(), { ...place, offers: serving, caller: cartId }),
      Promise.all(serving.map(offer => priceFor(req, cartId, optionId, several ? { offer_code: offer.code } : {}))),
    ])
  }
  catch (error) {
    if (error instanceof BoxtalPickupPointError)
      return refuse(res, error.status, error.code, error.message, error.retryAfterSeconds)
    throw error
  }

  const { offers: results, search, streetFound } = found
  const amountOf = (index: number) => {
    const price = prices[index]!
    return price.kind === 'priced' ? price.amount : null
  }
  // A carrier's failure: its search, or its pricing (a failure to price it is not "not offered").
  const failureOf = (result: PickupOfferSearchResult, index: number) =>
    result.error ?? (prices[index]!.kind === 'failed' ? PRICING_FAILED : undefined)
  const summaries: OfferSummary[] = results.map((result, index) => ({
    offer_code: result.offer.code,
    carrier: result.offer.carrier,
    service: result.offer.service,
    network: result.offer.network!,
    amount: amountOf(index),
    status: prices[index]!.kind === 'not_offered' ? 'not_offered' : failureOf(result, index) ? 'unavailable' : 'ok',
    points: failureOf(result, index) || amountOf(index) === null ? 0 : result.points?.length ?? 0,
  }))
  const offered = results.filter((_, index) => prices[index]!.kind !== 'not_offered')
  const failed = offered.filter(result => failureOf(result, results.indexOf(result)))
  // One carrier's failure is its own (`unavailable` in `offers`): the others' points are listed.
  // Only when every offered carrier failed is the search refused, as one answer for the buyer.
  if (offered.length && failed.length === offered.length) {
    const refusal = everyCarrierFailed(failed.map(result => failureOf(result, results.indexOf(result))!))
    return refuse(res, refusal.status, refusal.code, refusal.message, refusal.retryAfterSeconds)
  }

  const max = module.options().pickupPoints.maxResults
  const points = offered.filter(result => !failed.includes(result)).flatMap((result) => {
    const index = results.indexOf(result)
    return (result.points ?? []).map(point => ({
      ...point,
      offer_code: result.offer.code,
      carrier: result.offer.carrier,
      service: result.offer.service,
      amount: amountOf(index)!,
    }))
  })
    .sort((a, b) => (a.distance_m ?? Number.POSITIVE_INFINITY) - (b.distance_m ?? Number.POSITIVE_INFINITY) || a.amount - b.amount)
    .slice(0, max)
  res.json({ pickup_points: points, search, offers: summaries, ...(streetFound === undefined ? {} : { street_found: streetFound }) })
}

/**
 * The offers' points around the place. Boxtal looks for a street inside the
 * postcode it is given, so a street named alone that the delivery address's
 * postcode does not have is looked for again in the whole town. When the cart
 * has no search left for that, the points already found are answered.
 */
async function searchAround(points: BoxtalPickupPoints, input: { offers: BoxtalOffer[], search: BoxtalPickupSearch, streetOnly: boolean, caller: string }): Promise<PickupOffersSearch & { search: BoxtalPickupSearch }> {
  const { offers, search, streetOnly, caller } = input
  const found = await points.searchOffers({ offers, search, caller })
  const { postal_code: postalCode, ...town } = search
  if (streetOnly && found.streetFound === false && postalCode && town.city) {
    const wider = await points.searchOffers({ offers, search: town, caller }).catch((error: unknown) => {
      if (error instanceof BoxtalPickupPointError)
        return undefined
      throw error
    })
    if (wider?.streetFound)
      return { ...wider, search: town }
  }
  return { ...found, search }
}

/**
 * The one refusal for a search every carrier failed: "check the postcode and
 * city" only when every carrier refused the place itself; otherwise the place
 * may be fine for a carrier that could not answer, so the buyer is told to try
 * again, after the shortest wait among them.
 */
function everyCarrierFailed(errors: readonly BoxtalPickupPointError[]): BoxtalPickupPointError {
  const retryable = errors.filter(error => error.code !== 'invalid_search')
  if (!retryable.length)
    return errors[0]!
  return retryable.reduce((soonest, error) => (error.retryAfterSeconds ?? 0) < (soonest.retryAfterSeconds ?? 0) ? error : soonest)
}

/** An offer's price for the cart: its amount, none (Medusa lists no price: not offered), or a failure to price it. */
type Price = { kind: 'priced', amount: number } | { kind: 'not_offered' } | { kind: 'failed' }

/** The refusal standing for a carrier that could not be priced: retryable, with no known wait. */
const PRICING_FAILED = new BoxtalPickupPointError(
  'unavailable',
  'Pickup points cannot be loaded right now: try again in a moment, or choose home delivery.',
  503,
)

/**
 * The option's price for the cart with this data, as Medusa calculates it (the
 * provider's `calculatePrice`): no amount is "not offered"; a throw (no
 * quotation and no fallback, or any other error) is a failure, logged.
 */
async function priceFor(req: MedusaRequest, cartId: string, optionId: string, data: Record<string, unknown>): Promise<Price> {
  try {
    const { result: [price] } = await calculateShippingOptionsPricesWorkflow(req.scope).run({
      input: { cart_id: cartId, shipping_options: [{ id: optionId, data }] },
    })
    const amount = (price as { calculated_amount?: unknown } | undefined)?.calculated_amount
    return typeof amount === 'number' && Number.isFinite(amount) ? { kind: 'priced', amount } : { kind: 'not_offered' }
  }
  catch (error) {
    req.scope.resolve(ContainerRegistrationKeys.LOGGER).warn(`medusa-plugin-boxtal: the pickup offer ${String(data.offer_code ?? 'of the option')} could not be priced for the point search: ${error instanceof Error ? error.message : String(error)}`)
    return { kind: 'failed' }
  }
}
