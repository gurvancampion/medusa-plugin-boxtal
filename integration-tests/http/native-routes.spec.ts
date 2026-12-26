import type { Shop } from '../helpers/order'
import { createOrderShipmentWorkflow } from '@medusajs/medusa/core-flows'
import { version as medusaVersion } from '@medusajs/medusa/package.json'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { LOCK_GATE, orderLockKey } from 'medusa-plugin-boxtal/workflows/label/records'
import { createAdminAndLogin } from '../helpers/admin'
import { useBoxtal } from '../helpers/boxtal'
import { answer, boxtalRoutes, placeBoxtalOrder } from '../helpers/order'
import seed from '../seed'

jest.setTimeout(240_000)

// Boxtal on for this file only, with a 4 s request time limit: a purchase the
// stand-in answers after 1.5 s still books.
const boxtal = useBoxtal({ env: { BOXTAL_REQUEST_TIMEOUT_MS: '4000' } })

const ORDERS = '/shipping/v3.1/shipping-order'

/** Whether Medusa has the routes that cancel or revert a stored workflow execution: since 2.25.3. */
const [, MINOR, PATCH] = medusaVersion.split('.').map(Number) as [number, number, number]
const CANCELS_EXECUTIONS = MINOR > 25 || (MINOR === 25 && PATCH >= 3)

/** Polls until `check` passes; never sleeps a fixed time. */
async function eventually<T>(read: () => Promise<T> | T, check: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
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

/**
 * Every Medusa 2.23.2 route that can cancel, ship or mark delivered a
 * fulfilment (docs/guards.md), as a
 * request on one order's fulfilment.
 */
interface Target { orderId: string, fulfillmentId: string, items: { id: string, quantity: number }[] }
type Request = (target: Target) => [string, Record<string, unknown>]

const SHIP_OR_DELIVER: Record<string, Request> = {
  'POST /admin/orders/:id/fulfillments/:fulfillment_id/shipments': t => [`/admin/orders/${t.orderId}/fulfillments/${t.fulfillmentId}/shipments`, { items: t.items }],
  'POST /admin/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered': t => [`/admin/orders/${t.orderId}/fulfillments/${t.fulfillmentId}/mark-as-delivered`, {}],
  'POST /admin/fulfillments/:id/shipment': t => [`/admin/fulfillments/${t.fulfillmentId}/shipment`, { labels: [] }],
}

const CANCEL: Record<string, Request> = {
  'POST /admin/orders/:id/fulfillments/:fulfillment_id/cancel': t => [`/admin/orders/${t.orderId}/fulfillments/${t.fulfillmentId}/cancel`, {}],
  'POST /admin/fulfillments/:id/cancel': t => [`/admin/fulfillments/${t.fulfillmentId}/cancel`, {}],
}

/**
 * The same route as Medusa's router matches it in other spellings: Express
 * matches paths without regard to letter case, and with a trailing slash.
 */
const SPELLINGS: Record<string, (url: string) => string> = {
  'as written': url => url,
  'its last segment in capitals': url => url.replace(/[^/]+$/, segment => segment.toUpperCase()),
  'with a trailing slash': url => `${url}/`,
}

const spelled = (routes: Record<string, Request>) => Object.entries(routes).flatMap(([route, request]) =>
  Object.entries(SPELLINGS).map(([spelling, spell]) => [`${route}, ${spelling}`, ((target: Target) => {
    const [url, body] = request(target)
    return [spell(url), body]
  }) as Request] as const))

/** Every workflow of Medusa 2.23.2 that writes a fulfilment, with the input it expects. */
const FULFILLMENT_WORKFLOWS: Record<string, (target: Target) => Record<string, unknown>> = {
  'cancel-fulfillment-workflow': t => ({ id: t.fulfillmentId }),
  'create-shipment-workflow': t => ({ id: t.fulfillmentId, labels: [] }),
  'mark-fulfillment-as-delivered-workflow': t => ({ id: t.fulfillmentId }),
  'update-fulfillment-workflow': t => ({ id: t.fulfillmentId, shipped_at: new Date().toISOString() }),
  'cancel-order-fulfillment': t => ({ order_id: t.orderId, fulfillment_id: t.fulfillmentId }),
  'create-order-shipment': t => ({ order_id: t.orderId, fulfillment_id: t.fulfillmentId, items: t.items }),
  'mark-order-fulfillment-as-delivered-workflow': t => ({ orderId: t.orderId, fulfillmentId: t.fulfillmentId }),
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

    const posts = () => boxtal.standIn().calls({ method: 'POST', path: ORDERS })

    async function native(orderId: string) {
      const { data } = await api.get(`/admin/orders/${orderId}?fields=*fulfillments`, shop.admin)
      return data.order.fulfillments[0] as { id: string, canceled_at: string | null, shipped_at: string | null, delivered_at: string | null, data: Record<string, any> }
    }

    async function view(orderId: string) {
      const { data } = await api.get(boxtalRoutes(orderId).read, shop.admin)
      return data.order.fulfillments[0]
    }

    /** An order whose Boxtal purchase never got an answer: `unknown`, the order created at Boxtal. */
    async function anUnknownPurchase(): Promise<Target> {
      const { order } = await placeBoxtalOrder(shop)
      boxtal.standIn().script('POST', ORDERS, { kind: 'hang' })
      const { data } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)
      expect(data.fulfillment.state).toBe('unknown')
      return { orderId: order.id, fulfillmentId: data.fulfillment.id, items: order.items.map(item => ({ id: item.id, quantity: 1 })) }
    }

    /** A purchase held open by the stand-in, seen `submitting`. */
    async function aPurchaseInFlight(ms = 1500) {
      const { order, homeOptionId } = await placeBoxtalOrder(shop)
      const items = order.items.map(item => ({ id: item.id, quantity: 1 }))
      await api.post(`/admin/orders/${order.id}/fulfillments`, { items, location_id: locationId, shipping_option_id: homeOptionId }, shop.admin)
      const fulfillmentId = (await native(order.id)).id
      boxtal.standIn().script('POST', ORDERS, { kind: 'delay', ms })
      const purchase = answer(api.post(boxtalRoutes(order.id).purchase(fulfillmentId), {}, shop.admin))
      await eventually(() => view(order.id), current => current.state === 'submitting')
      return { target: { orderId: order.id, fulfillmentId, items }, purchase }
    }

    describe('every Medusa route that ships or delivers a fulfilment', () => {
      it.each(spelled(SHIP_OR_DELIVER))('%s refuses a Boxtal fulfilment whose purchase outcome is unknown', async (_route, request) => {
        const target = await anUnknownPurchase()
        const [url, body] = request(target)

        const refused = await answer(api.post(url, body, shop.admin))

        expect(refused).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown' } })
        expect(await native(target.orderId)).toMatchObject({ shipped_at: null, delivered_at: null, canceled_at: null, data: { state: 'unknown' } })
        expect(posts()).toHaveLength(1)
      })

      it('passes a manual fulfilment straight through, on the routes without an order id and on a workflow run', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { shipping_options: [manual] } } = await api.get('/admin/shipping-options?provider_id=manual_manual&limit=1', shop.admin)
        const items = order.items.map(item => ({ id: item.id, quantity: 1 }))
        await api.post(`/admin/orders/${order.id}/fulfillments`, { items, location_id: locationId, shipping_option_id: manual.id }, shop.admin)
        const fulfillmentId = (await native(order.id)).id

        expect((await answer(api.post(`/admin/fulfillments/${fulfillmentId}/shipment`, { labels: [] }, shop.admin))).status).toBe(200)
        expect((await answer(api.post('/admin/workflows-executions/mark-fulfillment-as-delivered-workflow/run', { input: { id: fulfillmentId } }, shop.admin))).status).toBe(200)
        expect(await native(order.id)).toMatchObject({ shipped_at: expect.any(String), delivered_at: expect.any(String) })
      })

      it('offers to resolve an unknown purchase whose fulfilment was shipped outside these routes', async () => {
        const target = await anUnknownPurchase()
        // Setup: a host's own code ships it, running Medusa's workflow directly (no route, no guard).
        const { errors } = await createOrderShipmentWorkflow(getContainer()).run({
          input: { order_id: target.orderId, fulfillment_id: target.fulfillmentId, items: target.items, labels: [] },
          throwOnError: false,
        })
        expect(errors).toEqual([])

        expect(await view(target.orderId)).toMatchObject({ state: 'unknown', shipped_at: expect.any(String), attention: 'check_with_boxtal', actions: ['resolve'] })
        const resolved = await answer(api.post(boxtalRoutes(target.orderId).resolve(target.fulfillmentId), { not_created: true }, shop.admin))
        expect(resolved).toMatchObject({ status: 200, data: { fulfillment: { state: 'rejected' } } })
      })
    })

    describe('every Medusa route that cancels a fulfilment', () => {
      it.each(spelled(CANCEL))('%s waits for a purchase in flight, then meets the bought label and leaves it booked', async (_route, request) => {
        const { target, purchase } = await aPurchaseInFlight()
        const [url, body] = request(target)

        const cancel = await answer(api.post(url, body, shop.admin))

        // It ran after the purchase had its answer: the provider refused a
        // bought label (not one being bought), and the fulfilment stands.
        expect(cancel.status).not.toBe(200)
        expect(JSON.stringify(cancel.data)).toContain('cancel it from the order\'s Boxtal panel')
        expect((await purchase).data.fulfillment.state).toBe('booked')
        expect(await native(target.orderId)).toMatchObject({ canceled_at: null, data: { state: 'booked' } })
        expect((await view(target.orderId)).attention).toBeNull()
        expect(posts()).toHaveLength(1)
      })
    })

    describe('a run of a workflow that writes a fulfilment', () => {
      it.each(Object.entries(FULFILLMENT_WORKFLOWS))('%s is refused for a Boxtal fulfilment, however the path is spelled and wherever the body names it', async (workflowId, input) => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)
        const target = { orderId: order.id, fulfillmentId: fulfillment.id, items: order.items.map(item => ({ id: item.id, quantity: 1 })) }
        const before = await native(order.id)

        for (const spell of Object.values(SPELLINGS)) {
          for (const body of [
            { input: input(target) },
            // The id anywhere else in the body: the run is refused all the same.
            { input: { ...input(target), data: { state: 'rejected' } } },
            { input: { nested: [{ deep: { fulfillment: target.fulfillmentId } }] } },
          ]) {
            const refused = await answer(api.post(spell(`/admin/workflows-executions/${workflowId}/run`), body, shop.admin))
            expect(refused).toMatchObject({ status: 409, data: { code: 'boxtal_fulfillment_protected' } })
          }
        }

        expect(await native(order.id)).toEqual(before)
        // A second purchase still answers the booking, without a request.
        await api.post(boxtalRoutes(order.id).purchase(fulfillment.id), {}, shop.admin)
        expect(posts()).toHaveLength(1)
      })

      it('create-shipment-workflow carrying a purchase state, on a booked label not shipped', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)

        const refused = await answer(api.post('/admin/workflows-executions/create-shipment-workflow/run', { input: { id: fulfillment.id, data: { state: 'rejected' } } }, shop.admin))

        expect(refused).toMatchObject({ status: 409, data: { code: 'boxtal_fulfillment_protected' } })
        expect(await native(order.id)).toMatchObject({ shipped_at: null, canceled_at: null, data: { state: 'booked' } })
      })

      ;(CANCELS_EXECUTIONS ? it : it.skip)('cannot be cancelled or reverted once done: Medusa keeps no execution of it', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { shipping_options: [manual] } } = await api.get('/admin/shipping-options?provider_id=manual_manual&limit=1', shop.admin)
        await api.post(`/admin/orders/${order.id}/fulfillments`, { items: order.items.map(item => ({ id: item.id, quantity: 1 })), location_id: locationId, shipping_option_id: manual.id }, shop.admin)
        const input = { id: (await native(order.id)).id, labels: [] }
        const execution = '/admin/workflows-executions/create-shipment-workflow'
        await api.post(`${execution}/run`, { input, transaction_id: 'shipped' }, shop.admin)

        expect((await answer(api.post(`${execution}/cancel`, { transaction_id: 'shipped' }, shop.admin))).status).toBe(404)
        expect((await answer(api.post(`${execution}/compensation/retry`, { transaction_id: 'shipped' }, shop.admin))).status).toBe(400)
        expect(await native(order.id)).toMatchObject({ shipped_at: expect.any(String), canceled_at: null })
      })
    })

    describe('the lock held for Medusa\'s handler', () => {
      it('is kept when the client goes away while the native shipment waits, and let go once Medusa has answered', async () => {
        const { target, purchase } = await aPurchaseInFlight()
        const key = orderLockKey(target.orderId)
        const [url, body] = SHIP_OR_DELIVER['POST /admin/orders/:id/fulfillments/:fulfillment_id/shipments']!(target)
        const controller = new AbortController()
        const shipment = answer(api.post(url, body, { ...shop.admin, signal: controller.signal })).catch(error => ({ status: 0, data: String(error) }))
        // The shipment waits behind the purchase in this process's lock queue.
        await eventually(() => LOCK_GATE.size(key), size => size === 2)

        controller.abort() // The dashboard is closed.
        await shipment
        expect((await purchase).data.fulfillment.state).toBe('booked')

        // Medusa's handler still ran, once the purchase let the lock go, and
        // the lock went once it had answered: not before, not at a cap.
        await eventually(() => native(target.orderId), current => !!current.shipped_at)
        await eventually(() => LOCK_GATE.size(key), size => size === 0, 5_000)
        const fetched = await answer(api.post(boxtalRoutes(target.orderId).fetch(target.fulfillmentId), {}, shop.admin))
        expect(fetched.status).toBe(200)
        expect(posts()).toHaveLength(1)
      })
    })
  },
})
