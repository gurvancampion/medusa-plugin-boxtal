/**
 * The plugin's handlers for Medusa's workflow hooks, exported so that a host
 * that needs one of the same hooks can compose with them.
 *
 * Medusa 2.23.2 takes one handler per hook ("Cannot define multiple hook
 * handlers"). By default the plugin registers these itself when its module
 * loads (`register.ts`). A host that needs one of these hooks sets the
 * plugin option `registerHooks: false`, registers its own handlers on the
 * three hooks (in its own `src/workflows/hooks/`), and calls these from them:
 * `boxtalShippingOptionsContext` merged into its context,
 * `validateCartForBoxtal` before or after its own checks.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import type BoxtalModuleService from '../../modules/boxtal/service'
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils'
import { calculateShippingOptionsPricesWorkflow, listShippingOptionsForCartWorkflow } from '@medusajs/medusa/core-flows'
import { BOXTAL_AVAILABLE_CONTEXT, BOXTAL_DELIVERY_REFUSED_CODE, BOXTAL_DESTINATION_COUNTRY_ATTRIBUTE, BOXTAL_PROVIDER_ID, offersServing, optionOffers, pickupMatchesAddress, readPickupMethodData } from '../../boxtal'
import { BOXTAL_MODULE } from '../../modules/boxtal'

/** The cart the shipping-options hooks give their handler, as far as the plugin reads it. */
export interface CartForShippingOptions {
  shipping_address?: { country_code?: string | null } | null
}

/**
 * The shipping-options context the plugin adds to a cart's option lists
 * while Boxtal is on: `{ boxtal_available: 'true' }`, and the cart's
 * destination country under `BOXTAL_DESTINATION_COUNTRY_ATTRIBUTE` when it
 * has one. Nothing while Boxtal is off. A Boxtal option carries the rule
 * `BOXTAL_AVAILABLE_RULE`, so it is listed, and accepted as a cart's
 * method, only while Boxtal is on; a pickup option of a network that serves
 * a few countries of its zone carries an `in` rule on the country.
 */
export function boxtalShippingOptionsContext(container: MedusaContainer, cart?: CartForShippingOptions | null): Record<string, string> {
  if (!container.resolve<BoxtalModuleService>(BOXTAL_MODULE).enabled())
    return {}
  const country = cart?.shipping_address?.country_code?.trim().toLowerCase()
  return { ...BOXTAL_AVAILABLE_CONTEXT, ...(country ? { [BOXTAL_DESTINATION_COUNTRY_ATTRIBUTE]: country } : {}) }
}

/** What `completeCartWorkflow`'s `validate` hook gives its handler, as far as the plugin reads it. */
export interface CartToComplete {
  id?: string | null
  completed_at?: string | Date | null
  shipping_address?: { address_1?: string | null, postal_code?: string | null, city?: string | null, country_code?: string | null } | null
  shipping_methods?: ({ shipping_option_id?: string | null, data?: Record<string, unknown> | null } | null)[] | null
}

/**
 * Of these options, the ids of those the shop would offer the cart now: by
 * default Medusa's own `listShippingOptionsForCartWorkflow`, which applies
 * each option's rules with the context of the shipping-options hooks (the
 * plugin's `boxtal_available` and destination country among them).
 */
export type OfferedShippingOptions = (container: MedusaContainer, cartId: string, optionIds: string[]) => Promise<string[]>

async function offeredByMedusa(container: MedusaContainer, cartId: string, optionIds: string[]): Promise<string[]> {
  const { result } = await listShippingOptionsForCartWorkflow(container).run({
    input: { cart_id: cartId, option_ids: optionIds, is_return: false },
  })
  return (result as { id: string }[]).map(option => option.id)
}

/** A cart's method, by its option and saved data. */
export interface MethodToPrice {
  id: string
  data: Record<string, unknown>
}

/**
 * Of these methods of the cart, the option ids of those Boxtal says it does
 * not sell now, at their saved offer. A method Boxtal could not be asked for
 * (no answer, refused keys) is not one of them.
 */
export type UnquotedMethods = (container: MedusaContainer, cartId: string, methods: MethodToPrice[]) => Promise<string[]>

/**
 * Medusa's own price calculation, with each method's saved data: the
 * provider's `calculatePrice`, so the same parcel, the same quotations kept in
 * memory and the same time limit (`liveRates.timeoutMs`) as at checkout. It
 * asks for the saved offer's carrier only, and answers no amount when Boxtal
 * answers without that offer or refuses to quote; without an answer it
 * charges the fallback, or refuses (`not_allowed`) when there is none, which
 * says nothing about the offer.
 */
async function unquotedByProvider(container: MedusaContainer, cartId: string, methods: MethodToPrice[]): Promise<string[]> {
  const unquoted = await Promise.all(methods.map(async (method) => {
    const { result, errors } = await calculateShippingOptionsPricesWorkflow(container).run({
      input: { cart_id: cartId, shipping_options: [method] },
      throwOnError: false,
    })
    if (!errors?.length)
      return (result as { calculated_amount?: number }[])[0]?.calculated_amount === undefined ? [method.id] : []
    const error = errors[0]!.error as Error & { type?: string }
    if (error?.type !== MedusaError.Types.NOT_ALLOWED)
      throw error
    container.resolve(ContainerRegistrationKeys.LOGGER)
      .warn(`medusa-plugin-boxtal: the cart ${cartId} is completed at its agreed delivery price, which could not be checked with Boxtal: ${error.message}`)
    return []
  }))
  return unquoted.flat()
}

/**
 * A refusal of the cart's delivery at completion. Every one carries the same
 * `code`, which Medusa's error handler puts in the 400's body beside the
 * message: a storefront tells these refusals by the code, never by the words.
 */
function deliveryRefused(message: string): MedusaError {
  return new MedusaError(MedusaError.Types.NOT_ALLOWED, message, BOXTAL_DELIVERY_REFUSED_CODE)
}

/** The refusal of a cart that holds a Boxtal method while Boxtal is switched off. */
const DISABLED_REFUSAL = 'The delivery option chosen for this cart is no longer available. Choose a delivery option again, then place the order.'

/** The refusal of a cart whose pickup method has no valid point: worded for the buyer, and naming the shipping method. */
const PICKUP_REFUSAL = 'The pickup point of this cart\'s shipping method does not match its delivery address any more: choose a pickup point again for the new address, then place the order.'

/** The refusal of a cart whose method's option is no longer offered for it. */
const OPTION_REFUSAL = 'The delivery option chosen for this cart is no longer available for its delivery address. Choose a delivery option again, then place the order.'

/** The refusal of a cart whose method's carrier offer is no longer the option's, or no longer serves the delivery country. */
const OFFER_REFUSAL = 'The carrier of this cart\'s shipping method no longer delivers to this country with this delivery option: choose a delivery option again, then place the order.'

/** The refusal of a cart whose pickup method's carrier offer no longer serves the delivery country. */
const PICKUP_COUNTRY_REFUSAL = 'The carrier of this cart\'s pickup point no longer delivers to this country: choose a delivery option again, then place the order.'

/** The refusal of a cart whose method's saved carrier offer Boxtal does not quote now. */
const QUOTE_REFUSAL = 'The carrier of this cart\'s shipping method is not available for this delivery any more: choose a delivery option again, then place the order.'

/**
 * The plugin's checks on a cart about to be completed
 * (`completeCartWorkflow`'s `validate` hook, before the order and the
 * payment). Throws a `MedusaError` (`not_allowed`, answered 400 with the code
 * `BOXTAL_DELIVERY_REFUSED_CODE`) that tells the buyer what to do, and changes
 * nothing. Medusa 2.23.2's completion
 * checks shipping profiles only: it neither applies the options' rules again
 * nor prices the methods again, so the plugin holds one invariant there:
 * every shipping method of the cart is one the shop
 * would offer this cart now.
 *
 * - Boxtal switched off and the cart holds the method of a Boxtal option:
 *   refused (Medusa's completion re-reads the cart's options without their
 *   rules, so it would make an order no one can ship through Boxtal).
 * - Every method's option, Boxtal or not, is still offered to the cart under
 *   its current rules (`offered`, by default Medusa's own option list for
 *   the cart, with the shipping-options hooks' context): a manual option
 *   hidden while Boxtal is on, an option whose country rule was narrowed, a
 *   deleted option, are refused. A manual method chosen and completed while
 *   Boxtal is off stays valid.
 * - A Boxtal method's saved offer is still one of its option's offers, and
 *   serves the delivery country (`offersServing` on the option as it reads
 *   now): the offer the buyer paid for is the offer whose label is bought.
 * - A pickup method has a verified point chosen for this delivery address
 *   (`deliveryAddressFingerprint`), of its saved offer and network.
 * - Last, a Boxtal method with a calculated price: Boxtal still quotes its
 *   saved offer (`unquoted`, by default the provider's own price calculation).
 *   Within the time a quotation is kept nothing is asked; after it, one
 *   quotation per method, of the saved offer's carrier. Boxtal answering
 *   without the offer, or refusing to quote (400, 422), refuses the cart.
 *   Another price, no answer (time-out, transport, 5xx) or refused keys let
 *   it through at the agreed amount: the buyer pays what they were shown, and
 *   the offer is never replaced by another carrier's.
 *
 * A cart already completed (Medusa answers its order again) is let through:
 * its order keeps the offer it was saved with.
 */
export async function validateCartForBoxtal(
  container: MedusaContainer,
  cart: CartToComplete | null | undefined,
  dependencies: { offered?: OfferedShippingOptions, unquoted?: UnquotedMethods } = {},
): Promise<void> {
  if (!cart || cart.completed_at)
    return
  const methods = (cart.shipping_methods ?? []).filter((method): method is NonNullable<typeof method> => !!method)
  const optionIds = [...new Set(methods.map(method => method.shipping_option_id).filter((id): id is string => !!id))]
  if (!optionIds.length)
    return
  const module = container.resolve<BoxtalModuleService>(BOXTAL_MODULE)
  const fulfillment = container.resolve(Modules.FULFILLMENT)
  const options = await fulfillment.listShippingOptions({ id: optionIds }, { select: ['id', 'provider_id', 'price_type', 'data'], withDeleted: true })
  const boxtal = new Map(options.filter(option => option.provider_id === BOXTAL_PROVIDER_ID).map(option => [option.id, option]))
  if (boxtal.size && !module.enabled())
    throw deliveryRefused(DISABLED_REFUSAL)

  if (!cart.id)
    throw new MedusaError(MedusaError.Types.INVALID_DATA, 'The cart to complete has no id.')
  const offered = new Set(await (dependencies.offered ?? offeredByMedusa)(container, cart.id, optionIds))
  if (optionIds.some(id => !offered.has(id)))
    throw deliveryRefused(OPTION_REFUSAL)

  const country = cart.shipping_address?.country_code
  const toQuote: MethodToPrice[] = []
  for (const method of methods) {
    const option = method.shipping_option_id ? boxtal.get(method.shipping_option_id) : undefined
    if (!option)
      continue
    const optionData = option.data as Record<string, unknown> | null
    const offers = optionOffers(optionData, module.catalogue())
    if (!offers)
      throw deliveryRefused(OPTION_REFUSAL)
    if (offers[0]!.offer.deliveryType !== 'pickup_point') {
      // A home method: its saved offer (or, saved without one, the option's only offer).
      const saved = typeof method.data?.offer_code === 'string' ? method.data.offer_code : offers.length === 1 ? offers[0]!.offer.code : undefined
      const offer = offers.find(entry => entry.offer.code === saved)
      if (!offer || !offersServing([offer], country).length)
        throw deliveryRefused(OFFER_REFUSAL)
      if (option.price_type === 'calculated')
        toQuote.push({ id: option.id, data: { ...method.data, offer_code: offer.offer.code, delivery_type: 'home' } })
      continue
    }
    const chosen = readPickupMethodData(method.data)
    if (!chosen || !pickupMatchesAddress(chosen, cart.shipping_address))
      throw deliveryRefused(PICKUP_REFUSAL)
    const offer = offers.find(entry => entry.offer.code === chosen.offer_code && entry.offer.network === chosen.network)
    if (!offer)
      throw deliveryRefused(PICKUP_REFUSAL)
    if (!offersServing([offer], country).length)
      throw deliveryRefused(PICKUP_COUNTRY_REFUSAL)
    if (option.price_type === 'calculated')
      toQuote.push({ id: option.id, data: { ...method.data } })
  }

  if (toQuote.length && (await (dependencies.unquoted ?? unquotedByProvider)(container, cart.id, toQuote)).length)
    throw deliveryRefused(QUOTE_REFUSAL)
}
