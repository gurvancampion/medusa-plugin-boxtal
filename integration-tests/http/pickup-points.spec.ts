import type { Shop } from '../helpers/order'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { standInParcelPointCode, standInStreetIndex } from 'medusa-plugin-boxtal/stand-in'
import { createAdminAndLogin } from '../helpers/admin'
import { useBoxtal } from '../helpers/boxtal'
import { answer, BOXTAL_BUYER_ADDRESS, BOXTAL_BUYER_EMAIL, boxtalRoutes, createProduct, MEASURED_PRODUCT, placeBoxtalOrder } from '../helpers/order'
import seed, { PICKUP_OFFER_CODE, PICKUP_OFFERS } from '../seed'

jest.setTimeout(180_000)

// Boxtal on for this file, without live prices: each offer costs its fallback
// amount. Points come from the stand-in, eight per search and network, codes
// computable with `standInParcelPointCode`. The pickup option lists the points
// of three networks (seed.ts); the point chosen here is Mondial Relay's.
const boxtal = useBoxtal()

const PARCEL_POINTS = { method: 'GET', path: '/shipping/v3.2/parcel-point-by-shipping-offer' }
const POST_ORDER = { method: 'POST', path: '/shipping/v3.1/shipping-order' }

interface Option { id: string, provider_id: string, type?: { code?: string } }

medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    let shop: Shop
    let locationId: string

    beforeAll(async () => {
      const { publishableKey } = await seed({ container: getContainer() })
      const storefront = { headers: { 'x-publishable-api-key': publishableKey } }
      const admin = await createAdminAndLogin(getContainer(), api)
      const { data } = await api.get('/store/regions', storefront)
      shop = { api, storefront, admin, regionId: data.regions[0].id }
      const { data: { stores: [store] } } = await api.get('/admin/stores', admin)
      locationId = store.default_location_id
    })

    const searches = () => boxtal.standIn().calls(PARCEL_POINTS)

    /** A cart with one product and the address, through the Store API. */
    async function cartFor(address: Record<string, string> = BOXTAL_BUYER_ADDRESS) {
      const variantId = await createProduct(shop, MEASURED_PRODUCT)
      const { data: { cart } } = await api.post('/store/carts', { region_id: shop.regionId }, shop.storefront)
      await api.post(`/store/carts/${cart.id}/line-items`, { variant_id: variantId, quantity: 1 }, shop.storefront)
      await api.post(`/store/carts/${cart.id}`, { email: BOXTAL_BUYER_EMAIL, shipping_address: address }, shop.storefront)
      return cart.id as string
    }

    async function boxtalOption(cartId: string, code: 'home_standard' | 'pickup_points'): Promise<Option> {
      const { data: { shipping_options: options } } = await api.get(`/store/shipping-options?cart_id=${cartId}&fields=+type.code`, shop.storefront)
      const option = (options as Option[]).find(candidate => candidate.provider_id === 'boxtal_boxtal' && candidate.type?.code === code)
      if (!option)
        throw new Error(`No Boxtal ${code} option for cart ${cartId}`)
      return option
    }

    function pickupPoints(cartId: string, optionId: string, search: Record<string, string> = {}, options = shop.storefront) {
      return answer(api.post('/store/boxtal/pickup-points', { cart_id: cartId, shipping_option_id: optionId, ...search }, options))
    }

    async function cartWithMethods(cartId: string) {
      const { data: { cart } } = await api.get(`/store/carts/${cartId}?fields=*shipping_methods,metadata`, shop.storefront)
      return cart as { shipping_methods: { shipping_option_id: string, amount: number, data: Record<string, any> }[], metadata: unknown }
    }

    /** Medusa's native "create fulfilment" for the whole order: nothing is bought yet. */
    async function prepare(order: { id: string, items: { id: string, quantity: number }[] }, pickupOptionId: string) {
      await api.post(`/admin/orders/${order.id}/fulfillments`, {
        items: order.items.map(item => ({ id: item.id, quantity: item.quantity })),
        location_id: locationId,
        shipping_option_id: pickupOptionId,
      }, shop.admin)
      const { data } = await api.get(boxtalRoutes(order.id).read, shop.admin)
      return data.order.fulfillments[0] as { id: string, pickup_point: unknown }
    }

    async function payAndComplete(cartId: string) {
      const { data: { payment_collection: collection } } = await api.post('/store/payment-collections', { cart_id: cartId }, shop.storefront)
      await api.post(`/store/payment-collections/${collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, shop.storefront)
      return answer(api.post(`/store/carts/${cartId}/complete`, {}, shop.storefront))
    }

    describe('the search route', () => {
      it('lists the points around the cart\'s address, nearest first, then around another postcode', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')

        const around = await pickupPoints(cartId, pickup.id)
        expect(around.status).toBe(200)
        expect(around.data.search).toEqual({ country_code: 'fr', street: '1 Test Street', postal_code: '75001', city: 'Paris' })
        expect(around.data.street_found).toBe(true)
        // Eight points of each of the three networks, the nearest 20 answered.
        expect(around.data.pickup_points).toHaveLength(20)
        expect(around.data.pickup_points[0]).toMatchObject({
          code: standInParcelPointCode('FR', '75001', standInStreetIndex('1 Test Street')),
          network: 'MONR_NETWORK',
          offer_code: PICKUP_OFFER_CODE,
          carrier: 'Mondial Relay',
          amount: 5,
          address: { postal_code: expect.any(String), country_code: 'fr' },
          latitude: expect.any(Number),
          longitude: expect.any(Number),
          distance_m: expect.any(Number),
        })
        expect(around.data.pickup_points[0].opening_hours).toHaveLength(7)
        const distances = around.data.pickup_points.map((point: { distance_m: number }) => point.distance_m)
        expect(distances).toEqual([...distances].sort((a, b) => a - b))
        // One search per network from the street, and one without it, which tells whether Boxtal knew the street.
        const fromStreet = searches().filter(call => call.query.street)
        expect(fromStreet.map(call => call.query.shippingOfferCode![0]).sort()).toEqual(PICKUP_OFFERS.map(offer => offer.offer_code).sort())
        expect(fromStreet[0]!.query).toMatchObject({ operationType: ['ARRIVAL'], countryIsoCode: ['FR'], postalCode: ['75001'], city: ['Paris'], street: ['1 Test Street'] })
        expect(searches()).toHaveLength(4)

        const elsewhere = await pickupPoints(cartId, pickup.id, { postal_code: '69002', city: 'Lyon' })
        expect(elsewhere.data.search).toEqual({ country_code: 'fr', postal_code: '69002', city: 'Lyon' })
        expect(elsewhere.data).not.toHaveProperty('street_found')
        expect(elsewhere.data.pickup_points[0].code).toBe(standInParcelPointCode('FR', '69002', 0))
      })

      it('lists another point first for each of two addresses of one postcode', async () => {
        const firsts: string[] = []
        for (const street of ['10 rue Imaginaire', '200 rue Imaginaire']) {
          const cartId = await cartFor({ ...BOXTAL_BUYER_ADDRESS, address_1: street })
          const { data } = await pickupPoints(cartId, (await boxtalOption(cartId, 'pickup_points')).id)
          expect(data.search).toEqual({ country_code: 'fr', street, postal_code: '75001', city: 'Paris' })
          firsts.push(data.pickup_points[0].code)
        }
        expect(firsts[0]).not.toBe(firsts[1])
      })

      it('searches from an address typed in full, and from a street alone in the town of the delivery address', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')

        const full = await pickupPoints(cartId, pickup.id, { street: '12 bis, place Fictive', postal_code: '69002', city: 'Lyon' })
        expect(full.data).toMatchObject({ search: { country_code: 'fr', street: '12 bis, place Fictive', postal_code: '69002', city: 'Lyon' }, street_found: true })
        expect(full.data.pickup_points[0].code).toBe(standInParcelPointCode('FR', '69002', standInStreetIndex('12 bis, place Fictive')))

        const alone = await pickupPoints(cartId, pickup.id, { street: '25 rue du Modèle' })
        expect(alone.data).toMatchObject({ search: { street: '25 rue du Modèle', postal_code: '75001', city: 'Paris' }, street_found: true })

        // In the town, but not in the postcode of the delivery address: the whole town is searched.
        const inTown = await pickupPoints(cartId, pickup.id, { street: '3 rue d\'Ailleurs' })
        expect(inTown.data.search).toEqual({ country_code: 'fr', street: '3 rue d\'Ailleurs', city: 'Paris' })
        expect(inTown.data.street_found).toBe(true)
        // Typed with its postcode, it is searched there only.
        const held = await pickupPoints(cartId, pickup.id, { street: '3 rue d\'Ailleurs', postal_code: '75001', city: 'Paris' })
        expect(held.data).toMatchObject({ search: { postal_code: '75001' }, street_found: false })
      })

      it('takes the place in the body only: no search has an address in its URL', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')
        const query = new URLSearchParams({ cart_id: cartId, shipping_option_id: pickup.id, street: '10 rue Imaginaire' })
        expect((await answer(api.get(`/store/boxtal/pickup-points?${query}`, shop.storefront))).status).toBe(404)
        expect((await answer(api.post(`/store/boxtal/pickup-points?${query}`, {}, shop.storefront))).status).toBe(400)
        expect(searches()).toHaveLength(0)
      })

      it('counts the wider search of a street alone for the cart: its searches of the minute run out twice as fast, the points already found are still answered, and a point is still saved', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')
        // 12 a minute by default: the window opened once, then five searches of an unknown street alone, two each.
        await pickupPoints(cartId, pickup.id)
        const answers = []
        for (let search = 0; search < 7; search++)
          answers.push(await pickupPoints(cartId, pickup.id, { street: `${search} rue Introuvable` }))
        // The sixth may search the postcode, not the whole town any more: its points are answered all the same.
        for (const { status, data } of answers.slice(0, 6))
          expect({ status, found: data.street_found, points: data.pickup_points?.length }).toEqual({ status: 200, found: false, points: 20 })
        expect(answers[6]).toMatchObject({ status: 429, data: { code: 'throttled' } })
        const saved = await answer(api.post(`/store/carts/${cartId}/shipping-methods`, {
          option_id: pickup.id,
          data: { pickup_point_code: standInParcelPointCode('FR', '75001', 0), offer_code: PICKUP_OFFER_CODE },
        }, shop.storefront))
        expect(saved.status).toBe(200)
      })

      it('goes on around the postcode and the city when the street is not found, and says so', async () => {
        const cartId = await cartFor({ ...BOXTAL_BUYER_ADDRESS, address_1: '12 rue Introuvable' })
        const pickup = await boxtalOption(cartId, 'pickup_points')
        const { status, data } = await pickupPoints(cartId, pickup.id)
        expect(status).toBe(200)
        expect(data.street_found).toBe(false)
        const around = await pickupPoints(cartId, pickup.id, { postal_code: '75001', city: 'Paris' })
        expect(data.pickup_points).toEqual(around.data.pickup_points)
      })

      it('answers the same search from its cache', async () => {
        const cartId = await cartFor({ ...BOXTAL_BUYER_ADDRESS, postal_code: '13001', city: 'Marseille' })
        const pickup = await boxtalOption(cartId, 'pickup_points')
        await pickupPoints(cartId, pickup.id)
        await pickupPoints(cartId, pickup.id)
        // Three networks, and one search without the street.
        expect(searches()).toHaveLength(4)
      })

      it('refuses a home option, a bad search, a cart without an address and a request without the publishable key', async () => {
        const cartId = await cartFor()
        const home = await boxtalOption(cartId, 'home_standard')
        const pickup = await boxtalOption(cartId, 'pickup_points')

        expect(await pickupPoints(cartId, home.id)).toMatchObject({ status: 400, data: { code: 'not_a_pickup_option' } })
        expect(await pickupPoints(cartId, 'so_unknown')).toMatchObject({ status: 400, data: { code: 'not_a_pickup_option' } })
        expect(await pickupPoints(cartId, pickup.id, { postal_code: '<script>' })).toMatchObject({ status: 400, data: { code: 'invalid_search' } })
        expect((await pickupPoints(cartId, pickup.id, { country_code: 'de' })).status).toBe(400)
        expect(await pickupPoints('cart_unknown', pickup.id)).toMatchObject({ status: 404, data: { code: 'cart_not_found' } })
        expect((await pickupPoints(cartId, pickup.id, {}, { headers: {} })).status).toBe(400)

        const { data: { cart: bare } } = await api.post('/store/carts', { region_id: shop.regionId }, shop.storefront)
        // Medusa gives a cart of a one-country region that country, but no place in it.
        expect(await pickupPoints(bare.id, pickup.id)).toMatchObject({ status: 400, data: { code: 'invalid_search' } })
        const { data: { region } } = await api.post('/admin/regions', { name: 'Two countries', currency_code: 'eur', countries: ['be', 'lu'] }, shop.admin)
        const { data: { cart: nowhere } } = await api.post('/store/carts', { region_id: region.id }, shop.storefront)
        expect(await pickupPoints(nowhere.id, pickup.id)).toMatchObject({ status: 400, data: { code: 'no_shipping_address' } })
        expect(searches()).toHaveLength(0)
      })
    })

    describe('the chosen point', () => {
      it('is checked with Boxtal and kept on the shipping method, nothing in the cart\'s metadata', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')
        const code = standInParcelPointCode('FR', '75001', 2)
        await api.post(`/store/carts/${cartId}/shipping-methods`, {
          option_id: pickup.id,
          data: { pickup_point_code: code, pickup_point_search: { postal_code: '75001', city: 'Paris' }, price: 0, offer_code: PICKUP_OFFER_CODE, network: 'UPSE_NETWORK' },
        }, shop.storefront)

        const cart = await cartWithMethods(cartId)
        expect(cart.metadata).toBeNull()
        expect(cart.shipping_methods).toHaveLength(1)
        const [method] = cart.shipping_methods
        expect(method!.shipping_option_id).toBe(pickup.id)
        // Mondial Relay's price, whatever the caller sends.
        expect(method!.amount).toBe(5)
        expect(Object.keys(method!.data).sort()).toEqual(['address_fingerprint', 'delivery_type', 'network', 'offer_code', 'pickup_point', 'search', 'verified_at'])
        expect(method!.data).toMatchObject({
          offer_code: PICKUP_OFFER_CODE,
          delivery_type: 'pickup_point',
          network: 'MONR_NETWORK',
          pickup_point: { code, name: 'Épicerie Centrale', address: { country_code: 'fr' } },
          search: { country_code: 'fr', postal_code: '75001', city: 'Paris' },
        })
        expect(method!.data.pickup_point.distance_m).toBeUndefined()
      })

      it('is refused when missing, unknown or in another country', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')
        const choose = (data?: Record<string, unknown>) => answer(api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickup.id, ...(data ? { data } : {}) }, shop.storefront))

        expect(await choose()).toMatchObject({ status: 400, data: { message: expect.stringContaining('pickup_point_code') } })
        expect(await choose({ pickup_point_code: 'FR9999999', offer_code: PICKUP_OFFER_CODE })).toMatchObject({ status: 400, data: { message: expect.stringContaining('choose another pickup point') } })
        expect((await choose({ pickup_point_code: standInParcelPointCode('BE', '1000', 0), offer_code: PICKUP_OFFER_CODE, pickup_point_search: { country_code: 'be', postal_code: '1000' } })).status).toBe(400)
        expect(await choose({ pickup_point_code: standInParcelPointCode('FR', '75001', 0) })).toMatchObject({ status: 400, data: { message: expect.stringContaining('offer_code') } })
        expect((await cartWithMethods(cartId)).shipping_methods).toHaveLength(0)
      })

      it('is dropped with its method when the delivery address changes, and the cart cannot complete without a new one', async () => {
        const cartId = await cartFor()
        const pickup = await boxtalOption(cartId, 'pickup_points')
        await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: pickup.id, data: { pickup_point_code: standInParcelPointCode('FR', '75001', 0), offer_code: PICKUP_OFFER_CODE } }, shop.storefront)

        // Only the phone changes: the point stays.
        await api.post(`/store/carts/${cartId}`, { shipping_address: { ...BOXTAL_BUYER_ADDRESS, phone: '+33698765432' } }, shop.storefront)
        expect((await cartWithMethods(cartId)).shipping_methods).toHaveLength(1)

        // Another street in the same zone: the method goes.
        await api.post(`/store/carts/${cartId}`, { shipping_address: { ...BOXTAL_BUYER_ADDRESS, address_1: '8 rue Imaginaire', postal_code: '75004' } }, shop.storefront)
        expect((await cartWithMethods(cartId)).shipping_methods).toHaveLength(0)

        const refused = await payAndComplete(cartId)
        expect(refused.status).not.toBe(200)
        expect(JSON.stringify(refused.data)).toMatch(/shipping method/i)

        // A new point for the new address: the cart completes.
        await api.post(`/store/carts/${cartId}/shipping-methods`, {
          option_id: pickup.id,
          data: { pickup_point_code: standInParcelPointCode('FR', '75004', 1), offer_code: PICKUP_OFFER_CODE },
        }, shop.storefront)
        const placed = await payAndComplete(cartId)
        expect(placed).toMatchObject({ status: 200, data: { type: 'order' } })
      })

      it('leaves a home delivery alone when the address changes in the same zone', async () => {
        const cartId = await cartFor()
        const home = await boxtalOption(cartId, 'home_standard')
        await api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: home.id }, shop.storefront)
        const [before] = (await cartWithMethods(cartId)).shipping_methods
        await api.post(`/store/carts/${cartId}`, { shipping_address: { ...BOXTAL_BUYER_ADDRESS, address_1: '8 rue Imaginaire', postal_code: '75004' } }, shop.storefront)
        const { shipping_methods: after } = await cartWithMethods(cartId)
        expect(after).toHaveLength(1)
        expect(after[0]).toMatchObject({ shipping_option_id: home.id, data: before!.data })
      })
    })

    describe('an order to a pickup point', () => {
      it('keeps the point on its shipping method, shows it to the shopkeeper and sends it with the label purchase', async () => {
        const code = standInParcelPointCode('FR', '75001', 3)
        const { order, pickupOptionId } = await placeBoxtalOrder(shop, { pickup: { code } })

        const { data: { order: stored } } = await api.get(`/store/orders/${order.id}?fields=*shipping_methods`, shop.storefront)
        expect(stored.shipping_methods[0].data).toMatchObject({ delivery_type: 'pickup_point', pickup_point: { code } })

        const { data: { order: view } } = await api.get(boxtalRoutes(order.id).read, shop.admin)
        expect(view.pickup_point).toMatchObject({ code, network: 'MONR_NETWORK', address: { country_code: 'fr' } })

        const prepared = await prepare(order, pickupOptionId)
        expect(prepared.pickup_point).toMatchObject({ code })

        boxtal.standIn().clearCalls()
        const bought = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(bought).toMatchObject({ status: 200, data: { fulfillment: { state: 'booked' } } })
        // Checked again at Boxtal, never from the cache, before the one POST.
        expect(searches()).toHaveLength(1)
        const [sent] = boxtal.standIn().calls(POST_ORDER)
        expect(sent!.body).toMatchObject({ shippingOfferCode: PICKUP_OFFER_CODE, shipment: { pickupPointCode: code } })
      })

      it('found from a street is saved, then checked again before its label, with that street', async () => {
        const search = { street: '200 rue Imaginaire', postal_code: '75001', city: 'Paris' }
        const code = standInParcelPointCode('FR', '75001', standInStreetIndex(search.street))
        const { order, pickupOptionId } = await placeBoxtalOrder(shop, { pickup: { code, search } })
        const { data: { order: stored } } = await api.get(`/store/orders/${order.id}?fields=*shipping_methods`, shop.storefront)
        expect(stored.shipping_methods[0].data.search).toEqual({ country_code: 'fr', ...search })

        const prepared = await prepare(order, pickupOptionId)
        boxtal.standIn().clearCalls()
        const bought = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(bought).toMatchObject({ status: 200, data: { fulfillment: { state: 'booked' } } })
        expect(searches().map(call => call.query)).toEqual([expect.objectContaining({ street: [search.street], postalCode: ['75001'], city: ['Paris'] })])
        expect(boxtal.standIn().calls(POST_ORDER)[0]!.body).toMatchObject({ shipment: { pickupPointCode: code } })
      })

      it('sends nothing when Boxtal no longer lists the point', async () => {
        const code = standInParcelPointCode('FR', '75001', 4)
        const { order, pickupOptionId } = await placeBoxtalOrder(shop, { pickup: { code } })
        const prepared = await prepare(order, pickupOptionId)

        boxtal.standIn().withdrawParcelPoint(code)
        const refused = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(refused).toMatchObject({ status: 409, data: { code: 'pickup_point_gone' } })
        expect(boxtal.standIn().calls(POST_ORDER)).toHaveLength(0)
        const { data: { order: after } } = await api.get(boxtalRoutes(order.id).read, shop.admin)
        expect(after.fulfillments[0].state).toBe('prepared')
      })
    })

    // Last: the back-off it starts lasts beyond the test (the process keeps it).
    describe('while Boxtal is failing', () => {
      it('answers 503 with retry-after while Boxtal is failing, and waits before asking again', async () => {
        const cartId = await cartFor({ ...BOXTAL_BUYER_ADDRESS, postal_code: '33000', city: 'Bordeaux' })
        const pickup = await boxtalOption(cartId, 'pickup_points')
        // Each of the three networks' searches fails: none is left to ask without the street.
        for (let request = 0; request < 3; request++)
          boxtal.standIn().script('GET', PARCEL_POINTS.path, { kind: 'status', status: 503 })

        const failed = await pickupPoints(cartId, pickup.id)
        expect(failed).toMatchObject({ status: 503, data: { code: 'unavailable', retry_after: expect.any(Number) } })
        const again = await pickupPoints(cartId, pickup.id, { postal_code: '33800', city: 'Bordeaux' })
        expect(again).toMatchObject({ status: 503, data: { code: 'unavailable' } })
        expect(searches()).toHaveLength(3)
      })

      it('stops a label purchase while the point cannot be checked, sending nothing', async () => {
        const code = standInParcelPointCode('FR', '75001', 5)
        const { order, pickupOptionId } = await placeBoxtalOrder(shop, { pickup: { code } })
        const prepared = await prepare(order, pickupOptionId)

        boxtal.standIn().script('GET', PARCEL_POINTS.path, { kind: 'status', status: 503 })
        const refused = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(refused).toMatchObject({ status: 502, data: { code: 'pickup_point_unverified' } })
        expect(boxtal.standIn().calls(POST_ORDER)).toHaveLength(0)
        const { data: { order: after } } = await api.get(boxtalRoutes(order.id).read, shop.admin)
        expect(after.fulfillments[0].state).toBe('prepared')
      })
    })
  },
})
