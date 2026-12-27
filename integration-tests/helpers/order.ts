import { randomUUID } from 'node:crypto'
import { PICKUP_OFFER_CODE } from '../seed'

/** The runner's HTTP client, as far as these helpers use it. */
interface Api {
  get: (url: string, options?: RequestOptions) => Promise<{ data: any }>
  post: (url: string, body: unknown, options?: RequestOptions) => Promise<{ data: any }>
}

interface RequestOptions { headers: Record<string, string> }

export interface Shop {
  api: Api
  storefront: RequestOptions
  admin: RequestOptions
  regionId: string
}

/** A French buyer with the phone number Boxtal requires. */
export const BOXTAL_BUYER_ADDRESS = {
  first_name: 'Test',
  last_name: 'Buyer',
  address_1: '1 Test Street',
  city: 'Paris',
  postal_code: '75001',
  country_code: 'fr',
  phone: '+33612345678',
}

export const BOXTAL_BUYER_EMAIL = 'buyer@example.com'

/** The weight (grams) and dimensions (centimetres) of a product's one variant. */
export interface Measures { weight?: number, length?: number, width?: number, height?: number }

/** What a parcel is built from: 800 g, 35 × 25 × 4 cm. */
export const MEASURED_PRODUCT: Measures = { weight: 800, length: 35, width: 25, height: 4 }

/** A product at 45 EUR with one variant, one in stock, through the Admin API. Returns the variant's id. */
export async function createProduct({ api, admin }: Shop, measures: Measures): Promise<string> {
  const suffix = randomUUID().slice(0, 8)
  const [{ data: { stores: [store] } }, { data: { shipping_profiles: [profile] } }] = await Promise.all([
    api.get('/admin/stores', admin),
    api.get('/admin/shipping-profiles?type=default', admin),
  ])
  const { data: { product } } = await api.post('/admin/products?fields=+variants.inventory_items.inventory_item_id', {
    title: `Sample product ${suffix}`,
    handle: `sample-${suffix}`,
    status: 'published',
    options: [{ title: 'Size', values: ['M'] }],
    variants: [{ title: 'M', manage_inventory: true, options: { Size: 'M' }, prices: [{ currency_code: 'eur', amount: 45 }], ...measures }],
    sales_channels: [{ id: store.default_sales_channel_id }],
    shipping_profile_id: profile.id,
  }, admin)
  const [variant] = product.variants
  await api.post(`/admin/inventory-items/${variant.inventory_items[0].inventory_item_id}/location-levels`, {
    location_id: store.default_location_id,
    stocked_quantity: 1,
  }, admin)
  return variant.id
}

export interface PlacedOrder {
  order: { id: string, items: { id: string, quantity: number }[], [key: string]: any }
  /** The Boxtal home option, the one chosen unless a pickup point was asked for. */
  homeOptionId: string
  /** The Boxtal pickup-point option. */
  pickupOptionId: string
  /** The completed cart the order came from. */
  cartId: string
}

/**
 * A buyer's order through the Store API with the Boxtal home option: the
 * products (one each), the address, the shipping method, a payment session
 * with Medusa's system provider, cart completion. Then, unless `payment` is
 * `authorized`, the payment is captured through the Admin API.
 */
export async function placeBoxtalOrder(shop: Shop, input: {
  products?: Measures[]
  address?: Record<string, string>
  payment?: 'captured' | 'authorized'
  /** The home offer the buyer chooses, instead of the option's cheapest. */
  homeOffer?: string
  /** A pickup point, chosen with the pickup-point option instead of the home one: its code, and the place it was found around when not the address. */
  pickup?: { code: string, search?: Record<string, string> }
} = {}): Promise<PlacedOrder> {
  const { api, storefront, admin, regionId } = shop
  const variants = await Promise.all((input.products ?? [MEASURED_PRODUCT]).map(measures => createProduct(shop, measures)))

  const { data: { cart } } = await api.post('/store/carts', { region_id: regionId }, storefront)
  for (const variantId of variants)
    await api.post(`/store/carts/${cart.id}/line-items`, { variant_id: variantId, quantity: 1 }, storefront)
  await api.post(`/store/carts/${cart.id}`, { email: BOXTAL_BUYER_EMAIL, shipping_address: input.address ?? BOXTAL_BUYER_ADDRESS }, storefront)

  const { data: { shipping_options: options } } = await api.get(`/store/shipping-options?cart_id=${cart.id}&fields=+type.code`, storefront)
  const home = options.find((option: { provider_id: string, type?: { code?: string } }) => option.provider_id === 'boxtal_boxtal' && option.type?.code === 'home_standard')
  if (!home)
    throw new Error('No Boxtal home option for this cart: is the application seeded (seed.ts)?')
  const pickup = options.find((option: { type?: { code?: string } }) => option.type?.code === 'pickup_points')
  await api.post(`/store/carts/${cart.id}/shipping-methods`, input.pickup
    ? { option_id: pickup.id, data: { pickup_point_code: input.pickup.code, offer_code: PICKUP_OFFER_CODE, ...(input.pickup.search ? { pickup_point_search: input.pickup.search } : {}) } }
    : { option_id: home.id, ...(input.homeOffer ? { data: { offer_code: input.homeOffer, offer_chosen: true } } : {}) }, storefront)

  const { data: { payment_collection: collection } } = await api.post('/store/payment-collections', { cart_id: cart.id }, storefront)
  await api.post(`/store/payment-collections/${collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, storefront)
  const { data: completed } = await api.post(`/store/carts/${cart.id}/complete`, {}, storefront)
  if (completed.type !== 'order')
    throw new Error(`The cart did not become an order: ${JSON.stringify(completed.error ?? completed)}`)

  if ((input.payment ?? 'captured') === 'captured') {
    const { data: { order } } = await api.get(`/admin/orders/${completed.order.id}?fields=*payment_collections.payments`, admin)
    for (const payment of order.payment_collections.flatMap((collection: { payments: { id: string }[] }) => collection.payments))
      await api.post(`/admin/payments/${payment.id}/capture`, {}, admin)
  }
  return { order: completed.order, homeOptionId: home.id, pickupOptionId: pickup.id, cartId: cart.id }
}

/** The plugin's admin routes for an order. */
export function boxtalRoutes(orderId: string) {
  const base = `/admin/boxtal/orders/${orderId}`
  return {
    read: base,
    ship: `${base}/ship`,
    purchase: (fulfillmentId: string) => `${base}/fulfillments/${fulfillmentId}/purchase`,
    resolve: (fulfillmentId: string) => `${base}/fulfillments/${fulfillmentId}/resolve`,
    cancel: (fulfillmentId: string) => `${base}/fulfillments/${fulfillmentId}/cancel`,
    fetch: (fulfillmentId: string) => `${base}/fulfillments/${fulfillmentId}/fetch`,
    label: (fulfillmentId: string) => `${base}/fulfillments/${fulfillmentId}/label`,
  }
}

/** The answer of a request that may be refused: status and body, never a throw. */
export async function answer(request: Promise<{ status?: number, data: any }>): Promise<{ status: number, data: any }> {
  try {
    const response = await request
    return { status: response.status ?? 200, data: response.data }
  }
  catch (error: any) {
    if (!error.response)
      throw error
    return { status: error.response.status, data: error.response.data }
  }
}
