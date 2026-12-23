import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import {
  createRegionsWorkflow,
  createShippingOptionsWorkflow,
  createShippingProfilesWorkflow,
  createStockLocationsWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
  updateStoresWorkflow,
} from '@medusajs/medusa/core-flows'
import { BOXTAL_AVAILABLE_RULE, BOXTAL_HOME_OPTION_ID, BOXTAL_PICKUP_POINTS_OPTION_ID, BOXTAL_PROVIDER_ID, BOXTAL_UNAVAILABLE_RULE, SENDER_METADATA_KEYS } from 'medusa-plugin-boxtal/boxtal'

/** An invented sender: the stock location and the contact Boxtal's label asks for. */
export const SENDER = {
  address: { address_1: '1 rue Imaginaire', postal_code: '75001', city: 'Paris', country_code: 'fr', phone: '+33100000000' },
  contact: {
    [SENDER_METADATA_KEYS.firstName]: 'Sample',
    [SENDER_METADATA_KEYS.lastName]: 'Sender',
    [SENDER_METADATA_KEYS.email]: 'sender@example.com',
  },
}

/** The offer a home delivery in France is sold with here: the first of the option, no live price being configured. */
export const HOME_OFFER_CODE = 'MONR-DomicileFrance'

/** The home option's other offer, which costs a buyer who chooses it more. */
export const DEARER_HOME_OFFER = { offer_code: 'POFR-ColissimoAccess', fallback_amount: 8 }

/** The first offer of the pickup-point option, whose points the tests choose. */
export const PICKUP_OFFER_CODE = 'MONR-CpourToi'

/** The pickup-point option's offers, one per network, each at its fallback price. */
export const PICKUP_OFFERS = [
  { offer_code: PICKUP_OFFER_CODE, fallback_amount: 5 },
  { offer_code: 'CHRP-Chrono2ShopDirect', fallback_amount: 6 },
  { offer_code: 'POFR-ColissimoPickupStation', fallback_amount: 7 },
]

/**
 * What the tests need of a Medusa shop, in one French region in EUR: a stock
 * location, a manual option offered while Boxtal is off, a Boxtal home option
 * (type code `home_standard`) and a pickup-point one (`pickup_points`). Medusa creates the store, its sales
 * channel and its publishable key when it starts.
 */
export default async function seed({ container }: { container: MedusaContainer }): Promise<{ publishableKey: string }> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const fulfillment = container.resolve(Modules.FULFILLMENT)

  const [store] = await container.resolve(Modules.STORE).listStores({}, { take: 1 })
  const salesChannelId = store!.default_sales_channel_id!
  const { data: [key] } = await query.graph({ entity: 'api_key', fields: ['token'], filters: { type: 'publishable' } })

  const { result: [region] } = await createRegionsWorkflow(container).run({
    input: { regions: [{ name: 'France', currency_code: 'eur', countries: ['fr'], automatic_taxes: false, payment_providers: ['pp_system_default'] }] },
  })
  const { result: [location] } = await createStockLocationsWorkflow(container).run({
    input: { locations: [{ name: 'Sample warehouse', address: { ...SENDER.address, metadata: { ...SENDER.contact } } }] },
  })
  await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: location!.id, add: [salesChannelId] } })
  await updateStoresWorkflow(container).run({
    input: {
      selector: { id: store!.id },
      update: { supported_currencies: [{ currency_code: 'eur', is_default: true }], default_region_id: region!.id, default_location_id: location!.id },
    },
  })

  const { result: [profile] } = await createShippingProfilesWorkflow(container).run({ input: { data: [{ name: 'Default Shipping Profile', type: 'default' }] } })
  const set = await fulfillment.createFulfillmentSets({
    name: 'Sample shipping',
    type: 'shipping',
    service_zones: [{ name: 'France', geo_zones: [{ type: 'country', country_code: 'fr' }] }],
  })
  const stockLocation = { [Modules.STOCK_LOCATION]: { stock_location_id: location!.id } }
  await link.create([
    { ...stockLocation, [Modules.FULFILLMENT]: { fulfillment_set_id: set.id } },
    { ...stockLocation, [Modules.FULFILLMENT]: { fulfillment_provider_id: 'manual_manual' } },
    { ...stockLocation, [Modules.FULFILLMENT]: { fulfillment_provider_id: BOXTAL_PROVIDER_ID } },
  ])

  const boxtalOptions = await fulfillment.retrieveFulfillmentOptions(BOXTAL_PROVIDER_ID)
  const home = boxtalOptions.find(option => option.id === BOXTAL_HOME_OPTION_ID)!
  const pickup = boxtalOptions.find(option => option.id === BOXTAL_PICKUP_POINTS_OPTION_ID)!
  const common = { service_zone_id: set.service_zones[0]!.id, shipping_profile_id: profile!.id }
  const rules = [
    { attribute: 'enabled_in_store', value: 'true', operator: 'eq' as const },
    { attribute: 'is_return', value: 'false', operator: 'eq' as const },
  ]
  await createShippingOptionsWorkflow(container).run({
    input: [
      {
        ...common,
        name: 'Manual delivery',
        price_type: 'flat',
        provider_id: 'manual_manual',
        type: { label: 'Standard', description: 'Delivery without Boxtal.', code: 'standard' },
        prices: [{ currency_code: 'eur', amount: 6 }],
        rules: [...rules, { ...BOXTAL_UNAVAILABLE_RULE }],
      },
      {
        ...common,
        name: 'Standard delivery',
        price_type: 'calculated',
        provider_id: BOXTAL_PROVIDER_ID,
        type: { label: 'Standard delivery', description: 'Delivery to the buyer\'s address.', code: 'home_standard' },
        data: { ...home, offers: [{ offer_code: HOME_OFFER_CODE, fallback_amount: 7 }, DEARER_HOME_OFFER] },
        rules: [...rules, { ...BOXTAL_AVAILABLE_RULE }],
      },
      {
        ...common,
        name: 'Pickup point',
        price_type: 'calculated',
        provider_id: BOXTAL_PROVIDER_ID,
        type: { label: 'Pickup point', description: 'Delivery to a pickup point.', code: 'pickup_points' },
        data: { ...pickup, offers: PICKUP_OFFERS },
        rules: [...rules, { ...BOXTAL_AVAILABLE_RULE }],
      },
    ],
  })
  return { publishableKey: key!.token }
}
