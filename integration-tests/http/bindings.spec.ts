import type { BoxtalFulfillmentData } from 'medusa-plugin-boxtal/boxtal'
import type { Shop } from '../helpers/order'
import { Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { labelDownloadPath } from 'medusa-plugin-boxtal/boxtal'
import { refreshWaitingLabels } from 'medusa-plugin-boxtal/workflows'
import { createAdminAndLogin } from '../helpers/admin'
import { BOXTAL_TEST_CREDENTIALS, boxtalHooksUrl, useBoxtal } from '../helpers/boxtal'
import { answer, boxtalRoutes, placeBoxtalOrder } from '../helpers/order'
import seed from '../seed'

jest.setTimeout(180_000)

// Boxtal on for this file only, with a 5 s request time limit: a purchase the
// stand-in holds for 4 s still books, and the test acts inside those 4 s.
const boxtal = useBoxtal({ env: { BOXTAL_REQUEST_TIMEOUT_MS: '5000' } })

const ORDERS = '/shipping/v3.1/shipping-order'
const DELETES = { method: 'DELETE', path: /^\/shipping\/v3\.1\/shipping-order\/[^/]+$/ }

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

// One Boxtal order, one fulfilment: an id the shopkeeper entered and nothing
// at Boxtal tied to the fulfilment (`operator_unverified`) is read-only until
// Boxtal proves it.
medusaIntegrationTestRunner({
  testSuite: ({ api, getContainer }) => {
    let shop: Shop
    let hooks: string

    beforeAll(async () => {
      const { publishableKey } = await seed({ container: getContainer() })
      const storefront = { headers: { 'x-publishable-api-key': publishableKey } }
      const admin = await createAdminAndLogin(getContainer(), api)
      const { data } = await api.get('/store/regions', storefront)
      shop = { api, storefront, admin, regionId: data.regions[0].id }
      hooks = boxtalHooksUrl(api)
    })

    const deletes = () => boxtal.standIn().calls(DELETES)

    async function read(orderId: string) {
      const { data } = await api.get(boxtalRoutes(orderId).read, shop.admin)
      return data.order.fulfillments[0]
    }

    /** Medusa's own record of the order's fulfilment: dates and labels. */
    async function native(orderId: string) {
      const { data: { order } } = await api.get(`/admin/orders/${orderId}?fields=*fulfillments,*fulfillments.labels`, shop.admin)
      const [fulfillment] = order.fulfillments
      return {
        canceled_at: fulfillment.canceled_at as string | null,
        shipped_at: fulfillment.shipped_at as string | null,
        delivered_at: fulfillment.delivered_at as string | null,
        labels: (fulfillment.labels ?? []).map(({ tracking_number, tracking_url, label_url }: Record<string, string>) => ({ tracking_number, tracking_url, label_url })),
      }
    }

    /** An order whose purchase's answer was lost: unknown, to resolve. `create`: Boxtal made the order behind the lost answer. */
    async function anUnknownPurchase(create = false) {
      const { order } = await placeBoxtalOrder(shop)
      boxtal.standIn().script('POST', ORDERS, { kind: 'drop', create })
      const { data } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)
      expect(data.fulfillment.state).toBe('unknown')
      return { orderId: order.id as string, fulfillmentId: data.fulfillment.id as string }
    }

    /** A paid order shipped through Boxtal: its label booked on Boxtal's answer. */
    async function aBookedLabel() {
      const { order } = await placeBoxtalOrder(shop)
      const { data: { fulfillment } } = await api.post(boxtalRoutes(order.id).ship, {}, shop.admin)
      expect(fulfillment).toMatchObject({ state: 'booked', binding_proof: 'purchase_answer' })
      return { orderId: order.id as string, fulfillmentId: fulfillment.id as string, boxtalOrderId: fulfillment.boxtal_order_id as string }
    }

    /**
     * Setup only: `b` holds `a`'s Boxtal order on the shopkeeper's word, as a
     * process that stopped between a purchase's write and its sweep leaves it
     * (no HTTP path leaves two holders behind).
     */
    async function holdOnTheShopkeepersWord(b: { fulfillmentId: string }, a: { fulfillmentId: string }) {
      const fulfillments = getContainer().resolve(Modules.FULFILLMENT)
      const { data: aData } = await fulfillments.retrieveFulfillment(a.fulfillmentId, { select: ['data'] })
      const { data: bData } = await fulfillments.retrieveFulfillment(b.fulfillmentId, { select: ['data'] })
      const boxtalOrder = (aData as unknown as BoxtalFulfillmentData).boxtal!
      await fulfillments.updateFulfillment(b.fulfillmentId, {
        data: {
          ...bData,
          state: 'booked',
          boxtal: boxtalOrder,
          binding: { boxtal_order_id: boxtalOrder.shipping_order_id, proof: 'operator_unverified', at: new Date().toISOString() },
        },
      })
    }

    it('refuses to cancel an order the shopkeeper entered while the purchase that created it is in flight, then gives it to that purchase', async () => {
      const b = await anUnknownPurchase()
      const { order: orderA } = await placeBoxtalOrder(shop)
      // A's purchase: Boxtal creates X at once and answers 4 s later.
      boxtal.standIn().script('POST', ORDERS, { kind: 'delay', ms: 4000 })
      const buying = answer(api.post(boxtalRoutes(orderA.id).ship, {}, shop.admin))
      const x = (await eventually(() => boxtal.standIn().orders(), orders => orders.length === 1))[0]!

      // Inside those 4 s: the shopkeeper enters X for B (nothing at Boxtal names a parcel yet) and cancels B at once.
      const { data: resolved } = await api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin)
      expect(resolved.fulfillment).toMatchObject({ state: 'booked', boxtal_order_id: x.id, binding_proof: 'operator_unverified' })
      const cancel = await answer(api.post(boxtalRoutes(b.orderId).cancel(b.fulfillmentId), {}, shop.admin))
      expect((await read(orderA.id)).state).toBe('submitting') // Still inside the purchase's interval.
      expect(deletes()).toEqual([])
      expect(cancel).toMatchObject({ status: 409, data: { code: 'binding_unproven' } })
      expect(resolved.fulfillment.actions).not.toContain('cancel')

      // A's answer names X: A is booked, B is back to unknown, saying why, and cannot cancel X.
      const bought = await buying
      expect(bought).toMatchObject({ status: 200, data: { fulfillment: { state: 'booked', boxtal_order_id: x.id, binding_proof: 'purchase_answer', attention: null } } })
      expect(await read(b.orderId)).toMatchObject({
        state: 'unknown',
        boxtal_order_id: null,
        attention: 'check_with_boxtal',
        actions: ['resolve'],
        demoted: { boxtal_order_id: x.id, reason: 'bound_elsewhere', by_fulfillment_id: bought.data.fulfillment.id },
      })
      expect(await answer(api.post(boxtalRoutes(b.orderId).cancel(b.fulfillmentId), {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown' } })
      expect(await answer(api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin))).toMatchObject({ status: 409, data: { code: 'boxtal_order_bound_elsewhere' } })
      expect(deletes()).toEqual([])

      // A cancels X: the one DELETE.
      const { data: cancelled } = await api.post(boxtalRoutes(orderA.id).cancel(bought.data.fulfillment.id), {}, shop.admin)
      expect(cancelled.fulfillment).toMatchObject({ state: 'cancelled' })
      expect(deletes()).toHaveLength(1)
    })

    it('cancelling the proven holder sends an unproven one back to unknown first, never to cancelled', async () => {
      const a = await aBookedLabel()
      const b = await anUnknownPurchase()
      await holdOnTheShopkeepersWord(b, a)

      const { data: cancelled } = await api.post(boxtalRoutes(a.orderId).cancel(a.fulfillmentId), {}, shop.admin)

      expect(cancelled.fulfillment).toMatchObject({ state: 'cancelled', boxtal_status: 'CANCELLED' })
      expect(deletes()).toHaveLength(1)
      expect(await read(b.orderId)).toMatchObject({
        state: 'unknown',
        boxtal_order_id: null,
        actions: ['resolve'],
        demoted: { boxtal_order_id: a.boxtalOrderId, reason: 'bound_elsewhere', by_fulfillment_id: a.fulfillmentId },
      })
      // B can neither cancel X, nor be read back or resolved into a cancelled label.
      expect(await answer(api.post(boxtalRoutes(b.orderId).cancel(b.fulfillmentId), {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown' } })
      expect(await answer(api.post(boxtalRoutes(b.orderId).fetch(b.fulfillmentId), {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'nothing_to_fetch' } })
      expect(await answer(api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: a.boxtalOrderId }, shop.admin))).toMatchObject({ status: 409, data: { code: 'boxtal_order_bound_elsewhere' } })
      await refreshWaitingLabels(getContainer(), { scanAll: true })
      expect(await read(b.orderId)).toMatchObject({ state: 'unknown' })
      expect(deletes()).toHaveLength(1)
    })

    it('an unproven binding whose Boxtal order reads cancelled goes back to unknown, never to cancelled', async () => {
      const b = await anUnknownPurchase(true)
      const x = boxtal.standIn().orders().find(order => order.externalId === b.fulfillmentId)!
      await api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin)
      // Cancelled in Boxtal's dashboard.
      const basic = Buffer.from(`${BOXTAL_TEST_CREDENTIALS.accessKey}:${BOXTAL_TEST_CREDENTIALS.secretKey}`).toString('base64')
      expect((await fetch(`${boxtal.standIn().url}${ORDERS}/${x.id}`, { method: 'DELETE', headers: { authorization: `Basic ${basic}` } })).status).toBe(200)

      await api.post(boxtalRoutes(b.orderId).fetch(b.fulfillmentId), {}, shop.admin)

      expect(await read(b.orderId)).toMatchObject({ state: 'unknown', actions: ['resolve'], demoted: { boxtal_order_id: x.id, reason: 'boxtal_order_cancelled' } })
      // Entered again, it is still not concluded cancelled on the shopkeeper's word.
      expect(await answer(api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin))).toMatchObject({ status: 409, data: { code: 'boxtal_order_cancelled_unproven' } })
      expect(await read(b.orderId)).toMatchObject({ state: 'unknown' })
    })

    it('an unproven binding writes nothing native, delivered included; a signed event naming it proves it and Medusa catches up', async () => {
      // B's own purchase created X and its answer was lost; the shopkeeper enters X before any tracking.
      const b = await anUnknownPurchase(true)
      const x = boxtal.standIn().orders().find(order => order.externalId === b.fulfillmentId)!
      const { data: resolved } = await api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin)
      expect(resolved.fulfillment).toMatchObject({ state: 'booked', binding_proof: 'operator_unverified' })

      // The label is ready, and the carrier walks the parcel to delivered with a tracking that names no parcel.
      boxtal.standIn().readyDocuments(x.id)
      for (const status of ['ANNOUNCED', 'SHIPPED', 'DELIVERED'])
        boxtal.standIn().setTracking(x.id, { status, packageExternalId: null })
      await api.post(boxtalRoutes(b.orderId).fetch(b.fulfillmentId), {}, shop.admin)
      await refreshWaitingLabels(getContainer(), { scanAll: true })

      const shown = await read(b.orderId)
      expect(shown).toMatchObject({
        state: 'booked',
        binding_proof: 'operator_unverified',
        documents: { label_ready: true },
        tracking: { phase: 'delivered', tracking_number: expect.any(String) },
        native: { label: null, pending: [] },
      })
      expect(shown.actions).toEqual(expect.arrayContaining(['download_label', 'resolve']))
      expect(shown.actions).not.toContain('cancel')
      expect(await native(b.orderId)).toEqual({ canceled_at: null, shipped_at: null, delivered_at: null, labels: [] })

      // Boxtal's signed event names B with X: proven, and Medusa's label, shipment and delivery follow.
      expect(await boxtal.standIn().sendEvent({ shippingOrderId: x.id, callbackUrl: hooks })).toMatchObject({ status: 200 })
      const caughtUp = await eventually(() => native(b.orderId), state => !!state.delivered_at)
      expect(caughtUp).toMatchObject({ shipped_at: expect.any(String), delivered_at: expect.any(String) })
      expect(caughtUp.labels).toEqual([expect.objectContaining({ label_url: labelDownloadPath(b.orderId, b.fulfillmentId) })])
      expect(await read(b.orderId)).toMatchObject({ binding_proof: 'signed_event', native: { pending: [] } })
    })

    it('confirms an unproven booking when a later tracking read names the delivered parcel', async () => {
      const b = await anUnknownPurchase(true)
      const x = boxtal.standIn().orders().find(order => order.externalId === b.fulfillmentId)!
      await api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin)
      boxtal.standIn().readyDocuments(x.id)
      boxtal.standIn().setTracking(x.id, { status: 'DELIVERED', packageExternalId: null })
      await api.post(boxtalRoutes(b.orderId).fetch(b.fulfillmentId), {}, shop.admin)
      expect(await native(b.orderId)).toMatchObject({ delivered_at: null, labels: [] })

      boxtal.standIn().setTracking(x.id, { status: 'DELIVERED' })
      const { data } = await api.post(boxtalRoutes(b.orderId).fetch(b.fulfillmentId), {}, shop.admin)
      expect(data.fulfillment).toMatchObject({ binding_proof: 'tracking_external_id' })
      expect(await native(b.orderId)).toMatchObject({ delivered_at: expect.any(String) })
    })

    it('a shopkeeper who entered a wrong id can enter "Boxtal has no order" again, and nothing is cancelled', async () => {
      const a = await aBookedLabel()
      const b = await anUnknownPurchase()
      await holdOnTheShopkeepersWord(b, a)

      const { data } = await api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { not_created: true }, shop.admin)

      expect(data.fulfillment).toMatchObject({ state: 'rejected', boxtal_order_id: null, actions: ['purchase', 'cancel'] })
      expect(await read(a.orderId)).toMatchObject({ state: 'booked', boxtal_order_id: a.boxtalOrderId })
      expect(deletes()).toEqual([])
    })

    it('the job settles two holders of one order, the proven one on a fulfilment Medusa cancelled', async () => {
      const a = await aBookedLabel()
      // A's fulfilment cancelled in Medusa by a host's own code: its label is still live at Boxtal.
      await getContainer().resolve(Modules.FULFILLMENT).updateFulfillment(a.fulfillmentId, { canceled_at: new Date() } as never)
      const b = await anUnknownPurchase()
      await holdOnTheShopkeepersWord(b, a)
      expect(await read(b.orderId)).toMatchObject({ state: 'booked', binding_proof: 'operator_unverified' })

      await refreshWaitingLabels(getContainer())

      expect(await read(b.orderId)).toMatchObject({ state: 'unknown', demoted: { reason: 'bound_elsewhere', by_fulfillment_id: a.fulfillmentId } })
      expect(await read(a.orderId)).toMatchObject({ state: 'booked', attention: 'label_on_cancelled_fulfillment', actions: ['cancel'] })
    })

    it('the job settles two holders of one order left by a stopped process', async () => {
      const a = await aBookedLabel()
      const b = await anUnknownPurchase()
      await holdOnTheShopkeepersWord(b, a)
      const before = await read(b.orderId)
      expect(before.actions).not.toContain('cancel')
      expect(before.actions).toContain('resolve')

      await refreshWaitingLabels(getContainer())

      expect(await read(b.orderId)).toMatchObject({ state: 'unknown', demoted: { reason: 'bound_elsewhere', by_fulfillment_id: a.fulfillmentId } })
      expect(await read(a.orderId)).toMatchObject({ state: 'booked', boxtal_order_id: a.boxtalOrderId, attention: null })
    })

    it('holds both cancellations when two fulfilments hold one order on Boxtal\'s word each', async () => {
      const a = await aBookedLabel()
      const b = await aBookedLabel()
      // Setup: B's purchase answer names A's order too (should never happen).
      const fulfillments = getContainer().resolve(Modules.FULFILLMENT)
      const { data: aData } = await fulfillments.retrieveFulfillment(a.fulfillmentId, { select: ['data'] })
      const { data: bData } = await fulfillments.retrieveFulfillment(b.fulfillmentId, { select: ['data'] })
      await fulfillments.updateFulfillment(b.fulfillmentId, { data: { ...bData, boxtal: (aData as unknown as BoxtalFulfillmentData).boxtal, binding: undefined } })

      await refreshWaitingLabels(getContainer())

      for (const [holder, other] of [[a, b], [b, a]]) {
        const view = await read(holder.orderId)
        expect(view).toMatchObject({ state: 'booked', attention: 'binding_conflict', binding_conflict: { boxtal_order_id: a.boxtalOrderId, fulfillment_ids: [other.fulfillmentId] } })
        expect(view.actions).not.toContain('cancel')
        expect(await answer(api.post(boxtalRoutes(holder.orderId).cancel(holder.fulfillmentId), {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'binding_conflict' } })
      }
      expect(deletes()).toEqual([])
    })

    it('takes back an order a shopkeeper entered once Boxtal\'s tracking names another fulfilment', async () => {
      // A's purchase created X at Boxtal and its answer was lost: A is unknown.
      const a = await anUnknownPurchase(true)
      const x = boxtal.standIn().orders().find(order => order.externalId === a.fulfillmentId)!
      // The shopkeeper enters X for B by mistake, before the carrier announced the parcel.
      const b = await anUnknownPurchase()
      await api.post(boxtalRoutes(b.orderId).resolve(b.fulfillmentId), { boxtal_order_id: x.id }, shop.admin)

      // The carrier announces it: Boxtal's tracking names A.
      boxtal.standIn().setTracking(x.id, { status: 'ANNOUNCED' })
      await api.post(boxtalRoutes(b.orderId).fetch(b.fulfillmentId), {}, shop.admin)

      expect(await read(b.orderId)).toMatchObject({ state: 'unknown', demoted: { boxtal_order_id: x.id, reason: 'tracking_names_another', by_fulfillment_id: a.fulfillmentId } })
      // A can now be resolved with X, proven by the tracking.
      const { data } = await api.post(boxtalRoutes(a.orderId).resolve(a.fulfillmentId), { boxtal_order_id: x.id }, shop.admin)
      expect(data.fulfillment).toMatchObject({ state: 'booked', binding_proof: 'tracking_external_id' })
    })
  },
})
