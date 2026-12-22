import type { Shop } from '../helpers/order'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { createAdminAndLogin } from '../helpers/admin'
import { useBoxtal } from '../helpers/boxtal'
import { answer, boxtalRoutes, placeBoxtalOrder } from '../helpers/order'
import seed from '../seed'

jest.setTimeout(180_000)

// Boxtal on for this file only, with a default packed parcel.
const boxtal = useBoxtal({ env: { BOXTAL_DEFAULT_PARCEL: '1.2,40,30,10' } })

const ORDERS = '/shipping/v3.1/shipping-order'
const ONE_ORDER = /^\/shipping\/v3\.1\/shipping-order\/[^/]+$/

medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    let shop: Shop

    beforeAll(async () => {
      const { publishableKey } = await seed({ container: getContainer() })
      const storefront = { headers: { 'x-publishable-api-key': publishableKey } }
      const admin = await createAdminAndLogin(getContainer(), api)
      const { data } = await api.get('/store/regions', storefront)
      shop = { api, storefront, admin, regionId: data.regions[0].id }
    })

    const calls = (method: string, path: string | RegExp = ORDERS) => boxtal.standIn().calls({ method, path })

    /** A shipped-through-Boxtal order whose purchase answer was lost: unknown, with the order created at Boxtal. */
    async function anUnknownPurchase() {
      const { order } = await placeBoxtalOrder(shop)
      boxtal.standIn().script('POST', ORDERS, { kind: 'hang' })
      const { data } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)
      expect(data.fulfillment.state).toBe('unknown')
      const created = boxtal.standIn().orders().find(candidate => candidate.externalId === data.fulfillment.id)!
      return { order, fulfillment: data.fulfillment, created }
    }

    async function nativeFulfillment(orderId: string) {
      const { data } = await api.get(`/admin/orders/${orderId}?fields=*fulfillments`, shop.admin)
      return data.order.fulfillments[0]
    }

    describe('the default parcel', () => {
      it('is sent for an item without weight or dimensions', async () => {
        const { order } = await placeBoxtalOrder(shop, { products: [{}] })

        const { data } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        expect(data.fulfillment.state).toBe('booked')
        expect((calls('POST')[0]!.body as any).shipment.packages[0]).toMatchObject({ weight: 1.2, length: 40, width: 30, height: 10 })
      })

      it('gives way to the variant\'s own weight', async () => {
        const { order } = await placeBoxtalOrder(shop, { products: [{ weight: 450 }] })

        await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        expect((calls('POST')[0]!.body as any).shipment.packages[0]).toMatchObject({ weight: 0.45, length: 40, width: 30, height: 10 })
      })
    })

    describe('resolving an unknown purchase', () => {
      it('accepts Boxtal\'s order id once read back from Boxtal, with cancellation refused until confirmed', async () => {
        const { order, fulfillment, created } = await anUnknownPurchase()

        const { data } = await api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: created.id }, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'booked', attention: null, boxtal_order_id: created.id, shipment_id: created.shipmentId, binding_proof: 'operator_unverified', actions: ['fetch', 'resolve'] })
        expect(calls('GET', ONE_ORDER).map(call => call.path)).toEqual([`${ORDERS}/${created.id}`])
        const stored = await nativeFulfillment(order.id)
        expect(stored.data.resolution).toMatchObject({ boxtal_order_id: created.id, state: 'booked', checks: ['exists_at_boxtal', 'tracking_names_no_package', 'bound_to_no_other_fulfillment'] })
        // Resolved: a purchase now answers the booking, without a request.
        await api.post(boxtalRoutes(order.id).purchase(fulfillment.id), {}, shop.admin)
        expect(calls('POST')).toHaveLength(1)
      })

      it('refuses an id Boxtal does not know, and keeps the purchase unknown', async () => {
        const { order, fulfillment } = await anUnknownPurchase()

        const refused = await answer(api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: 'NOSUCHORDER' }, shop.admin))

        expect(refused).toMatchObject({ status: 400, data: { code: 'boxtal_order_not_found' } })
        expect((await api.get(boxtalRoutes(order.id).read, shop.admin)).data.order.fulfillments[0].state).toBe('unknown')
      })

      it('refuses an id that already belongs to another fulfilment', async () => {
        const booked = await placeBoxtalOrder(shop)
        const { data: { fulfillment: bookedFulfillment } } = await api.post(boxtalRoutes(booked.order.id).ship, {}, shop.admin)
        const { order, fulfillment } = await anUnknownPurchase()

        const refused = await answer(api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: bookedFulfillment.boxtal_order_id }, shop.admin))

        expect(refused).toMatchObject({ status: 409, data: { code: 'boxtal_order_bound_elsewhere' } })
      })

      it('binds one Boxtal order to one fulfilment when two orders are resolved with it at the same time', async () => {
        const first = await anUnknownPurchase()
        const second = await anUnknownPurchase()
        const id = first.created.id
        // Boxtal answers both reads late, so that the two resolutions overlap.
        boxtal.standIn().script('GET', `${ORDERS}/${id}`, { kind: 'delay', ms: 700 })
        boxtal.standIn().script('GET', `${ORDERS}/${id}`, { kind: 'delay', ms: 700 })

        const answers = await Promise.all([first, second].map(({ order, fulfillment }) =>
          answer(api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: id }, shop.admin))))

        expect(answers.map(response => response.status).sort()).toEqual([200, 409])
        expect(answers.find(response => response.status === 409)!.data.code).toBe('boxtal_order_bound_elsewhere')
        const states = await Promise.all([first, second].map(async ({ order }) => (await api.get(boxtalRoutes(order.id).read, shop.admin)).data.order.fulfillments[0]))
        expect(states.filter(view => view.state === 'booked' && view.boxtal_order_id === id)).toHaveLength(1)
        expect(states.filter(view => view.state === 'unknown')).toHaveLength(1)
      })

      it('records a proven Boxtal order already cancelled as cancelled', async () => {
        const { order, fulfillment, created } = await anUnknownPurchase()
        boxtal.standIn().setTracking(created.id, { status: 'ANNOUNCED' })
        // Someone cancelled it in Boxtal's dashboard meanwhile.
        await fetch(`${boxtal.standIn().url}${ORDERS}/${created.id}`, {
          method: 'DELETE',
          headers: { authorization: `Basic ${Buffer.from('boxtal-access-key-integration-tests-only:boxtal-secret-key-integration-tests-only').toString('base64')}` },
        })

        const { data } = await api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: created.id }, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'cancelled', boxtal_status: 'CANCELLED', binding_proof: 'tracking_external_id', actions: ['cancel'] })
      })

      it('takes the operator\'s word that Boxtal created nothing, after which the label may be bought again', async () => {
        const { order } = await placeBoxtalOrder(shop)
        boxtal.standIn().script('POST', ORDERS, { kind: 'hang', create: false })
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        const { data: resolved } = await api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { not_created: true }, shop.admin)
        expect(resolved.fulfillment).toMatchObject({ state: 'rejected', actions: ['purchase', 'cancel'] })

        const { data: bought } = await api.post(boxtalRoutes(order.id).purchase(fulfillment.id), {}, shop.admin)
        expect(bought.fulfillment).toMatchObject({ state: 'booked', attempts: 2 })
        expect(calls('POST')).toHaveLength(2)
      })

      it('refuses to resolve a purchase that is not unknown', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        const refused = await answer(api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: fulfillment.boxtal_order_id }, shop.admin))
        expect(refused).toMatchObject({ status: 409, data: { code: 'nothing_to_resolve' } })

        const invalid = await answer(api.post(boxtalRoutes(order.id).resolve(fulfillment.id), { boxtal_order_id: 'x', not_created: true }, shop.admin))
        expect(invalid.status).toBe(400)
      })
    })

    describe('cancelling', () => {
      it('cancels a prepared fulfilment in Medusa and calls nothing at Boxtal', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const { data: { stores: [store] } } = await api.get('/admin/stores', shop.admin)
        await api.post(`/admin/orders/${order.id}/fulfillments`, {
          items: order.items.map(item => ({ id: item.id, quantity: 1 })),
          location_id: store.default_location_id,
          shipping_option_id: homeOptionId,
        }, shop.admin)
        const prepared = await nativeFulfillment(order.id)

        const { data } = await api.post(boxtalRoutes(order.id).cancel(prepared.id), {}, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'prepared', canceled_at: expect.any(String), actions: [] })
        expect(boxtal.standIn().calls()).toEqual([])
        expect((await api.get(boxtalRoutes(order.id).read, shop.admin)).data.order.can_ship).toBe(true)
      })

      it('cancels a booked label at Boxtal, reads the status back, then cancels the fulfilment in Medusa', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        const { data } = await api.post(boxtalRoutes(order.id).cancel(fulfillment.id), {}, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'cancelled', boxtal_status: 'CANCELLED', canceled_at: expect.any(String), actions: [] })
        expect(boxtal.standIn().calls().filter(call => call.method !== 'POST').map(call => `${call.method} ${call.path}`)).toEqual([
          `DELETE ${ORDERS}/${fulfillment.boxtal_order_id}`,
          `GET ${ORDERS}/${fulfillment.boxtal_order_id}`,
        ])
        expect(boxtal.standIn().orders()[0]!.status).toBe('CANCELLED')
        const { data: { order: after } } = await api.get(`/admin/orders/${order.id}?fields=fulfillment_status`, shop.admin)
        expect(after.fulfillment_status).toBe('canceled')
      })

      it('keeps the label booked when Boxtal refuses to cancel it', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)
        boxtal.standIn().script('DELETE', ONE_ORDER, { kind: 'status', status: 422 })

        const refused = await answer(api.post(boxtalRoutes(order.id).cancel(fulfillment.id), {}, shop.admin))

        expect(refused).toMatchObject({ status: 409, data: { code: 'boxtal_refused_cancellation' } })
        expect((await nativeFulfillment(order.id))).toMatchObject({ canceled_at: null, data: { state: 'booked' } })
      })

      it('is refused while the purchase\'s outcome is unknown, through this route and Medusa\'s own', async () => {
        const { order, fulfillment } = await anUnknownPurchase()
        const before = boxtal.standIn().calls().length

        const refused = await answer(api.post(boxtalRoutes(order.id).cancel(fulfillment.id), {}, shop.admin))
        expect(refused).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown' } })

        const native = await answer(api.post(`/admin/orders/${order.id}/fulfillments/${fulfillment.id}/cancel`, {}, shop.admin))
        expect(native.status).toBe(400)
        expect(native.data.message).toContain('of unknown outcome')
        expect((await nativeFulfillment(order.id))).toMatchObject({ canceled_at: null, data: { state: 'unknown' } })
        expect(boxtal.standIn().calls()).toHaveLength(before)
      })

      it('is refused by Medusa\'s own cancel button for a booked label, which stays booked', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        const native = await answer(api.post(`/admin/orders/${order.id}/fulfillments/${fulfillment.id}/cancel`, {}, shop.admin))

        expect(native.status).toBe(400)
        expect(native.data.message).toContain('cancel it from the order\'s Boxtal panel')
        expect((await nativeFulfillment(order.id))).toMatchObject({ canceled_at: null, data: { state: 'booked' } })
        const { data: { order: after } } = await api.get(`/admin/orders/${order.id}?fields=fulfillment_status`, shop.admin)
        expect(after.fulfillment_status).toBe('fulfilled')
        expect(calls('DELETE', ONE_ORDER)).toEqual([])
      })
    })
  },
})
