import type { BoxtalFulfillmentData } from 'medusa-plugin-boxtal/boxtal'
import type { Shop } from '../helpers/order'
import { Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { DEFAULT_CATALOGUE, DEFAULT_PICKUP_GLOBAL_PER_MINUTE } from 'medusa-plugin-boxtal/boxtal'
import { standInParcelPointCode } from 'medusa-plugin-boxtal/stand-in'
import { createAdminAndLogin } from '../helpers/admin'
import { useBoxtal } from '../helpers/boxtal'
import { answer, BOXTAL_BUYER_ADDRESS, BOXTAL_BUYER_EMAIL, boxtalRoutes, MEASURED_PRODUCT, placeBoxtalOrder } from '../helpers/order'
import seed, { DEARER_HOME_OFFER, HOME_OFFER_CODE, PICKUP_OFFER_CODE, SENDER } from '../seed'

jest.setTimeout(180_000)

// Boxtal on for this file only, against its own stand-in, with no default
// parcel and a 4 s request time limit: longer than the 2 s Medusa's own
// order lock waits, for the lock test.
const boxtal = useBoxtal({ env: { BOXTAL_REQUEST_TIMEOUT_MS: '4000' } })

const POST_ORDER = { method: 'POST', path: '/shipping/v3.1/shipping-order' }

/** Polls until `check` passes; never sleeps a fixed time. */
async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let value = await read()
  while (!check(value)) {
    if (Date.now() > deadline)
      throw new Error(`Still not there after ${timeoutMs} ms: ${JSON.stringify(value)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
    value = await read()
  }
  return value
}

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

    const posts = () => boxtal.standIn().calls(POST_ORDER)

    /** Medusa's native "create fulfilment" for the whole order, as the admin's button does. */
    async function prepare(order: { id: string, items: { id: string, quantity: number }[] }, homeOptionId: string, items = order.items) {
      await api.post(`/admin/orders/${order.id}/fulfillments`, {
        items: items.map(item => ({ id: item.id, quantity: item.quantity })),
        location_id: locationId,
        shipping_option_id: homeOptionId,
      }, shop.admin)
      const { data } = await api.get(boxtalRoutes(order.id).read, shop.admin)
      return data.order.fulfillments[0] as { id: string, state: string, actions: string[] }
    }

    async function read(orderId: string) {
      const { data } = await api.get(boxtalRoutes(orderId).read, shop.admin)
      return data.order as { can_ship: boolean, ship_unavailable_reason: string | null, fulfillments: any[] }
    }

    describe('the admin routes', () => {
      it('reject a request without a session', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const routes = boxtalRoutes(order.id)

        for (const [method, url] of [
          ['get', routes.read],
          ['post', routes.ship],
          ['post', routes.purchase('ful_x')],
          ['post', routes.resolve('ful_x')],
          ['post', routes.cancel('ful_x')],
        ] as const) {
          const refused = await answer(method === 'get' ? api.get(url) : api.post(url, {}))
          expect([url, refused.status]).toEqual([url, 401])
        }
        expect(posts()).toEqual([])
      })

      it('reject a fulfilment that belongs to another order, and one that is not Boxtal\'s', async () => {
        const first = await placeBoxtalOrder(shop)
        const second = await placeBoxtalOrder(shop)
        const fulfillment = await prepare(first.order, first.homeOptionId)

        for (const url of [
          boxtalRoutes(second.order.id).purchase(fulfillment.id),
          boxtalRoutes(second.order.id).cancel(fulfillment.id),
          boxtalRoutes(second.order.id).resolve(fulfillment.id),
        ]) {
          const refused = await answer(api.post(url, url.endsWith('resolve') ? { not_created: true } : {}, shop.admin))
          expect(refused).toMatchObject({ status: 404, data: { code: 'fulfillment_not_in_order' } })
        }

        // A manual fulfilment of the second order.
        const { data: { shipping_options: [manual] } } = await api.get(`/admin/shipping-options?provider_id=manual_manual&limit=1`, shop.admin)
        await api.post(`/admin/orders/${second.order.id}/fulfillments`, {
          items: second.order.items.map(item => ({ id: item.id, quantity: 1 })),
          location_id: locationId,
          shipping_option_id: manual.id,
        }, shop.admin)
        const { data: { order: withManual } } = await api.get(`/admin/orders/${second.order.id}?fields=*fulfillments`, shop.admin)
        const refused = await answer(api.post(boxtalRoutes(second.order.id).purchase(withManual.fulfillments[0].id), {}, shop.admin))
        expect(refused).toMatchObject({ status: 400, data: { code: 'not_a_boxtal_fulfillment' } })
        expect(posts()).toEqual([])
      })
    })

    describe('buying the label of a prepared fulfilment', () => {
      it('commits submitting before the request, sends one request with the fulfilment id as externalId, and saves Boxtal\'s order as booked', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        expect(prepared).toMatchObject({ state: 'prepared', actions: ['purchase', 'cancel'] })
        expect(posts()).toEqual([])

        // Boxtal answers late: meanwhile the state is already committed.
        boxtal.standIn().script('POST', POST_ORDER.path, { kind: 'delay', ms: 800 })
        const purchase = answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        const during = await eventually(() => read(order.id), view => view.fulfillments[0].state !== 'prepared')
        expect(during.fulfillments[0]).toMatchObject({ state: 'submitting', stale: false, actions: [] })
        expect(posts()).toHaveLength(1)

        const bought = await purchase
        const [sent] = posts()
        const [created] = boxtal.standIn().orders()
        expect(bought).toMatchObject({
          status: 200,
          data: {
            fulfillment: {
              id: prepared.id,
              state: 'booked',
              boxtal_order_id: created!.id,
              shipment_id: created!.shipmentId,
              boxtal_status: 'PENDING',
              carrier: 'Mondial Relay',
              actions: ['fetch', 'cancel'],
              last_attempt: { number: 1, outcome: 'booked', http_status: 200 },
            },
          },
        })
        const { data: { stock_locations: [location] } } = await api.get('/admin/stock-locations?fields=*address', shop.admin)
        expect(sent!.body).toEqual({
          shippingOfferCode: HOME_OFFER_CODE,
          labelType: 'PDF_A4',
          insured: false,
          shipment: {
            externalId: prepared.id,
            fromAddress: {
              type: 'RESIDENTIAL',
              contact: {
                firstName: SENDER.contact.boxtal_sender_first_name,
                lastName: SENDER.contact.boxtal_sender_last_name,
                email: SENDER.contact.boxtal_sender_email,
                phone: location.address.phone,
              },
              location: { street: location.address.address_1, city: 'Paris', postalCode: location.address.postal_code, countryIsoCode: 'FR' },
            },
            toAddress: {
              type: 'RESIDENTIAL',
              contact: { firstName: 'Test', lastName: 'Buyer', email: BOXTAL_BUYER_EMAIL, phone: BOXTAL_BUYER_ADDRESS.phone },
              location: { street: BOXTAL_BUYER_ADDRESS.address_1, city: 'Paris', postalCode: '75001', countryIsoCode: 'FR' },
            },
            packages: [{
              type: 'PARCEL',
              // The variant: 800 g, 35 × 25 × 4 cm.
              weight: 0.8,
              length: 35,
              width: 25,
              height: 4,
              value: { value: 45, currency: 'EUR' },
              content: { id: 'content:v1:10000', description: 'Sample goods' },
              externalId: prepared.id,
            }],
          },
        })
        expect(created!.externalId).toBe(prepared.id)

        // Stored on the fulfilment: Boxtal's ids, and the attempt with its fingerprint.
        const { data: { order: stored } } = await api.get(`/admin/orders/${order.id}?fields=*fulfillments`, shop.admin)
        const data = stored.fulfillments[0].data as BoxtalFulfillmentData
        expect(data).toMatchObject({
          state: 'booked',
          boxtal: { shipping_order_id: created!.id, shipment_id: created!.shipmentId, status: 'PENDING', source: 'purchase' },
          attempts: [{ number: 1, external_id: prepared.id, outcome: 'booked', fingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) }],
        })
      })

      it('answers the existing booking to a second call, without a request', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        const first = await api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)

        const second = await api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)

        expect(second.data.fulfillment).toEqual(first.data.fulfillment)
        expect(posts()).toHaveLength(1)
      })

      it('sends one request for two purchase calls at the same time', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        boxtal.standIn().script('POST', POST_ORDER.path, { kind: 'delay', ms: 500 })

        const [one, two] = await Promise.all([
          answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)),
          answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)),
        ])

        expect(posts()).toHaveLength(1)
        expect([one.status, two.status]).toEqual([200, 200])
        expect(one.data.fulfillment.state).toBe('booked')
        expect(two.data.fulfillment.boxtal_order_id).toBe(one.data.fulfillment.boxtal_order_id)
      })
    })

    // Medusa keeps the price it asked for when the option was set on the cart.
    describe('a home carrier the buyer chooses', () => {
      it('is charged its own price, not the cheapest one\'s, and is the one booked', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop, { homeOffer: DEARER_HOME_OFFER.offer_code })
        const { data: { order: stored } } = await api.get(`/store/orders/${order.id}?fields=*shipping_methods`, shop.storefront)
        expect(stored.shipping_methods).toEqual([expect.objectContaining({
          amount: DEARER_HOME_OFFER.fallback_amount,
          data: expect.objectContaining({ offer_code: DEARER_HOME_OFFER.offer_code, offer_chosen: true }),
        })])

        const prepared = await prepare(order, homeOptionId)
        await api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)
        expect(posts()[0]!.body).toMatchObject({ shippingOfferCode: DEARER_HOME_OFFER.offer_code })
      })
    })

    describe('the lock', () => {
      it('leaves Medusa\'s own order lock free while a purchase holds the Boxtal one', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        // Longer than the 2 s Medusa's order-edit workflow waits for its lock.
        boxtal.standIn().script('POST', POST_ORDER.path, { kind: 'delay', ms: 3000 })
        const purchase = answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        await eventually(() => read(order.id), view => view.fulfillments[0].state === 'submitting')

        // beginOrderEditOrderWorkflow takes Medusa's lock on the order id.
        const edit = await answer(api.post('/admin/order-edits', { order_id: order.id }, shop.admin))

        expect(edit.status).toBe(200)
        expect((await read(order.id)).fulfillments[0].state).toBe('submitting')
        expect((await purchase).data.fulfillment.state).toBe('booked')
        expect(posts()).toHaveLength(1)
      })
    })

    describe('Medusa\'s own fulfilment routes during a purchase', () => {
      /** A purchase held open by the stand-in, seen `submitting`. */
      async function aPurchaseInFlight(ms = 1500) {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        boxtal.standIn().script('POST', POST_ORDER.path, { kind: 'delay', ms })
        const purchase = answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        await eventually(() => read(order.id), view => view.fulfillments[0].state === 'submitting')
        return { order, prepared, purchase }
      }

      it('a native cancellation waits for the purchase, then meets the bought label and is refused', async () => {
        const { order, prepared, purchase } = await aPurchaseInFlight()

        const cancel = await answer(api.post(`/admin/orders/${order.id}/fulfillments/${prepared.id}/cancel`, {}, shop.admin))

        // It ran after the purchase had its answer: the provider refused a bought label, not one being bought.
        expect(cancel.status).toBe(400)
        expect(cancel.data.message).toContain('cancel it from the order\'s Boxtal panel')
        expect((await purchase).data.fulfillment).toMatchObject({ state: 'booked', canceled_at: null })
        expect((await read(order.id)).fulfillments[0]).toMatchObject({ state: 'booked', canceled_at: null, attention: null })
        expect(posts()).toHaveLength(1)
      })

      it('a native shipment waits for the purchase, then ships the bought label', async () => {
        const { order, prepared, purchase } = await aPurchaseInFlight()

        const shipment = await answer(api.post(`/admin/orders/${order.id}/fulfillments/${prepared.id}/shipments`, {
          items: order.items.map(item => ({ id: item.id, quantity: item.quantity })),
        }, shop.admin))

        expect(shipment.status).toBe(200)
        expect((await purchase).data.fulfillment.state).toBe('booked')
        expect((await read(order.id)).fulfillments[0]).toMatchObject({ state: 'booked', shipped_at: expect.any(String) })
        expect(posts()).toHaveLength(1)
      })

      it('a cancellation that lands during the purchase outside the plugin\'s lock is flagged, blocks a second label, and its label can be cancelled', async () => {
        const { order, prepared, purchase } = await aPurchaseInFlight()
        // What a native cancellation that read the fulfilment while it was
        // still `prepared` writes once the purchase has re-read it: run here
        // through the Fulfillment Module, as a host's own code could, not
        // through Medusa's route (which waits for the purchase).
        await getContainer().resolve(Modules.FULFILLMENT).updateFulfillment(prepared.id, { canceled_at: new Date() } as never)

        const bought = await purchase

        expect(bought.data.fulfillment).toMatchObject({
          state: 'booked',
          canceled_at: expect.any(String),
          attention: 'label_on_cancelled_fulfillment',
          cancelled_during_purchase_at: expect.any(String),
          actions: ['cancel'],
        })
        // No second label while this one is live, and the panel says why.
        const shown = await read(order.id)
        expect(shown).toMatchObject({ can_ship: false, ship_unavailable_reason: expect.stringContaining(prepared.id) })
        const ship = await answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin))
        expect(ship).toMatchObject({ status: 409, data: { code: 'label_still_live' } })
        expect(ship.data.message).toContain(prepared.id)
        expect(posts()).toHaveLength(1)

        // The widget's cancel action cancels it at Boxtal.
        const cancelled = await answer(api.post(boxtalRoutes(order.id).cancel(prepared.id), {}, shop.admin))
        expect(cancelled).toMatchObject({ status: 200, data: { fulfillment: { state: 'cancelled', boxtal_status: 'CANCELLED', actions: [] } } })
        expect(boxtal.standIn().calls({ method: 'DELETE' })).toHaveLength(1)
        expect(await read(order.id)).toMatchObject({ can_ship: true })
      })
    })

    describe('"ship this order"', () => {
      it('prepares the fulfilment with Medusa\'s own workflow, then buys its label, and returns the state', async () => {
        const { order } = await placeBoxtalOrder(shop)
        expect(await read(order.id)).toMatchObject({ can_ship: true, fulfillments: [] })

        const { data } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'booked', boxtal_order_id: boxtal.standIn().orders()[0]!.id })
        expect(posts()).toHaveLength(1)
        const { data: { order: shipped } } = await api.get(`/admin/orders/${order.id}?fields=fulfillment_status,*fulfillments`, shop.admin)
        expect(shipped.fulfillment_status).toBe('fulfilled')
        expect(shipped.fulfillments.map((fulfillment: any) => fulfillment.id)).toEqual([data.fulfillment.id])
        expect(await read(order.id)).toMatchObject({ can_ship: false, ship_unavailable_reason: 'The order already has a fulfilment.' })
      })

      it('prepares one fulfilment and sends one request for two calls at the same time', async () => {
        const { order } = await placeBoxtalOrder(shop)
        boxtal.standIn().script('POST', POST_ORDER.path, { kind: 'delay', ms: 300 })

        const answers = await Promise.all([
          answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin)),
          answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin)),
        ])

        expect(answers.map(response => response.status)).toEqual([200, 200])
        expect(posts()).toHaveLength(1)
        const { data: { order: shipped } } = await api.get(`/admin/orders/${order.id}?fields=*fulfillments`, shop.admin)
        expect(shipped.fulfillments).toHaveLength(1)
      })
    })

    describe('a purchase whose outcome is not known', () => {
      it.each([
        ['no answer within the time limit', { kind: 'hang' as const }, 'timeout'],
        ['a dropped connection', { kind: 'drop' as const }, 'connection_lost'],
        ['a server error', { kind: 'status' as const, status: 503 }, 'server_error'],
        ['a 200 without a shipping order', { kind: 'malformed' as const }, 'malformed_answer'],
        ['an answer that cannot be saved', { kind: 'unsavable' as const }, 'save_failed'],
      ])('after %s, is unknown, and every later purchase is refused without a request', async (_case, behaviour, reason) => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        boxtal.standIn().script('POST', POST_ORDER.path, behaviour)

        const attempted = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))

        expect(attempted.status).toBe(200)
        expect(attempted.data.fulfillment).toMatchObject({
          state: 'unknown',
          attention: 'check_with_boxtal',
          // An answer that could not be saved leaves its order id as a hint,
          // which "fetch again" may read back and check.
          actions: reason === 'save_failed' ? ['fetch', 'resolve'] : ['resolve'],
          last_attempt: { outcome: 'unknown', reason },
        })
        expect(posts()).toHaveLength(1)

        for (const url of [boxtalRoutes(order.id).purchase(prepared.id), boxtalRoutes(order.id).ship]) {
          const refused = await answer(api.post(url, {}, shop.admin))
          expect(refused).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown' } })
        }
        expect(posts()).toHaveLength(1)
      })

      it('refuses a purchase left submitting by a process that stopped (a restart), without a request', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        // Setup: what a process that died after committing `submitting`
        // leaves in the database, an hour ago.
        const fulfillments = getContainer().resolve(Modules.FULFILLMENT)
        const { data } = await fulfillments.retrieveFulfillment(prepared.id, { select: ['data'] })
        await fulfillments.updateFulfillment(prepared.id, {
          data: {
            ...data,
            state: 'submitting',
            attempts: [{ number: 1, fingerprint: 'sha256:0', external_id: prepared.id, submitted_at: new Date(Date.now() - 3_600_000).toISOString() }],
          },
        })

        const refused = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))

        expect(refused).toMatchObject({ status: 409, data: { code: 'purchase_in_progress' } })
        expect(refused.data.message).toContain('check with Boxtal')
        expect((await read(order.id)).fulfillments[0]).toMatchObject({ state: 'submitting', stale: true, attention: 'check_with_boxtal', actions: ['resolve'] })
        expect(posts()).toEqual([])
      })
    })

    describe('a purchase Boxtal refuses', () => {
      it('is rejected after a real-shaped 422 with Boxtal\'s error body, persists projected errors without free text, and permits one retry', async () => {
        const status = 422
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        boxtal.standIn().script('POST', POST_ORDER.path, {
          kind: 'status',
          status,
          body: {
            status,
            timestamp: '2026-01-15T09:00:00.000000+01:00',
            errors: [
              {
                code: 'ValidationException',
                parameters: [
                  {
                    code: 'ValidationException.NotBlank',
                    field: 'shipment.toAddress.location.countryIsoCode',
                    message: 'missing value',
                    value: null,
                    parameters: [],
                  },
                ],
              },
            ],
          },
        })

        const rejected = await api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)

        expect(rejected.data.fulfillment).toMatchObject({
          state: 'rejected',
          attention: null,
          actions: ['purchase', 'cancel'],
          last_attempt: { outcome: 'rejected', reason: 'refused', http_status: status, errors: [{ code: 'ValidationException.NotBlank', field: 'shipment.toAddress.location.countryIsoCode' }] },
        })
        expect(JSON.stringify(rejected.data.fulfillment.last_attempt.errors)).not.toContain('missing value')

        const retried = await api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin)
        expect(retried.data.fulfillment).toMatchObject({ state: 'booked', attempts: 2 })
        expect(posts()).toHaveLength(2)
      })

      it.each([
        ['a 400, which Boxtal does not document for a purchase', 400, { status: 400, errors: [{ code: 'ValidationException' }] }],
        ['a 422 whose body is not Boxtal\'s error shape', 422, '<html>Unprocessable</html>'],
        ['a contradictory 422 carrying an order in content alongside real validation errors', 422, {
          status: 422,
          timestamp: '2026-01-15T09:00:00.000000+01:00',
          content: { id: 'SYNTHETIC_ORDER', status: 'CONFIRMED' },
          errors: [
            {
              code: 'ValidationException',
              parameters: [
                {
                  code: 'ValidationException.NotBlank',
                  field: 'shipment.fromAddress.location.countryIsoCode',
                  message: 'missing value',
                  value: null,
                  parameters: [],
                },
              ],
            },
          ],
        }],
        ['a 422 with an undocumented outer error code', 422, { status: 422, errors: [{ code: 'UnexpectedException', parameters: null }] }],
      ])('is unknown after %s, and neither ship nor purchase sends a second POST', async (_case, status, body) => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const prepared = await prepare(order, homeOptionId)
        boxtal.standIn().script('POST', POST_ORDER.path, { kind: 'status', status, body })

        const failed = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(failed.status).toBe(200)
        expect(failed.data.fulfillment).toMatchObject({ state: 'unknown', last_attempt: { outcome: 'unknown', reason: 'unexpected_status', http_status: status } })

        const again = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(again).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown' } })
        const shipAgain = await answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin))
        expect(shipAgain.status).toBe(409)
        expect(posts()).toHaveLength(1)
      })
    })

    describe('a label for a pickup point', () => {
      it('is bought although the visitors\' searches used up their limit', async () => {
        const { order } = await placeBoxtalOrder(shop, { pickup: { code: standInParcelPointCode('FR', '75001', 0) } })
        const points = getContainer().resolve<any>('boxtal').pickupPoints()
        const offer = DEFAULT_CATALOGUE.find(candidate => candidate.code === PICKUP_OFFER_CODE)!
        const visits = await Promise.allSettled(Array.from({ length: DEFAULT_PICKUP_GLOBAL_PER_MINUTE + 1 }, (_, n) =>
          points.search({ offer, search: { country_code: 'fr', postal_code: String(10_000 + n) }, caller: `cart_${n}` })))
        expect(visits.filter(visit => visit.status === 'rejected')).toMatchObject([{ reason: { code: 'throttled' } }])

        const { data } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'booked', offer_code: PICKUP_OFFER_CODE })
        expect(posts()).toHaveLength(1)
      })
    })

    describe('what cannot be bought', () => {
      it('refuses an order of several items, before and after preparing it', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop, { products: [MEASURED_PRODUCT, MEASURED_PRODUCT] })

        const ship = await answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin))
        expect(ship).toMatchObject({ status: 400, data: { code: 'several_pieces' } })
        expect(ship.data.message).toContain('one item only')

        const prepared = await prepare(order, homeOptionId)
        const purchase = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(purchase).toMatchObject({ status: 400, data: { code: 'several_pieces' } })
        expect(posts()).toEqual([])
      })

      it('refuses a partial fulfilment', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop, { products: [MEASURED_PRODUCT, MEASURED_PRODUCT] })
        const prepared = await prepare(order, homeOptionId, order.items.slice(0, 1))

        const refused = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))

        expect(refused).toMatchObject({ status: 400, data: { code: 'partial_fulfillment' } })
        expect(refused.data.message).toContain('not a partial fulfilment')
        expect(posts()).toEqual([])
      })

      it('refuses an unpaid order (payment authorized, not captured)', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop, { payment: 'authorized' })

        const ship = await answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin))
        expect(ship).toMatchObject({ status: 400, data: { code: 'not_paid' } })
        expect(ship.data.message).toBe('The order\'s payment is authorized: a label is bought only for a paid order (payment captured).')

        const prepared = await prepare(order, homeOptionId)
        const purchase = await answer(api.post(boxtalRoutes(order.id).purchase(prepared.id), {}, shop.admin))
        expect(purchase).toMatchObject({ status: 400, data: { code: 'not_paid' } })
        expect(posts()).toEqual([])
      })

      it('refuses an item without weight when no default parcel is configured', async () => {
        const { order } = await placeBoxtalOrder(shop, { products: [{}] })

        const refused = await answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin))

        expect(refused).toMatchObject({ status: 400, data: { code: 'no_weight' } })
        expect(refused.data.message).toBe('The item has no weight and no default parcel is configured: give the product variant a weight, or set the plugin\'s defaultParcel option.')
        // Refused before anything was sent; the fulfilment stays prepared.
        expect((await read(order.id)).fulfillments[0]).toMatchObject({ state: 'prepared', attempts: 0 })
        expect(posts()).toEqual([])
      })

      it('refuses a shipping address without the phone number Boxtal needs', async () => {
        const { phone: _phone, ...address } = BOXTAL_BUYER_ADDRESS
        const { order } = await placeBoxtalOrder(shop, { address })

        const refused = await answer(api.post(boxtalRoutes(order.id).ship, {}, shop.admin))

        expect(refused).toMatchObject({ status: 400, data: { code: 'recipient_incomplete', message: 'The order\'s shipping address has no phone, which Boxtal needs to buy a label.' } })
        expect(posts()).toEqual([])
      })
    })
  },
})
