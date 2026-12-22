import type { Shop } from '../helpers/order'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { version as medusaVersion } from '@medusajs/medusa/package.json'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { labelDownloadPath } from 'medusa-plugin-boxtal/boxtal'
import { refreshWaitingLabels } from 'medusa-plugin-boxtal/workflows'
import { createAdminAndLogin } from '../helpers/admin'
import { boxtalHooksUrl, useBoxtal } from '../helpers/boxtal'
import { answer, boxtalRoutes, placeBoxtalOrder } from '../helpers/order'
import seed from '../seed'

jest.setTimeout(240_000)

// Boxtal on for this file only, against its own stand-in, with a 4 s request
// time limit: a purchase the stand-in answers after 3 s still books.
const boxtal = useBoxtal({ env: { BOXTAL_REQUEST_TIMEOUT_MS: '4000' } })

const ORDERS = '/shipping/v3.1/shipping-order'

/** Whether Medusa's shipment workflow takes Medusa's own lock on the order, as its delivery does: since 2.25. */
const SHIPMENT_TAKES_ORDER_LOCK = Number(medusaVersion.split('.')[1]) >= 25

/** Polls until `check` passes; never sleeps a fixed time. */
async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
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

/** The tracking as stored, without what differs from one parcel to another or from one source to another. */
function trackingFacts(tracking: Record<string, unknown> | null | undefined) {
  const { updated_at: _at, source: _source, tracking_number: _number, tracking_url: _url, package_id: _package, changed_at: _changed, facts: _facts, ...facts } = (tracking ?? {}) as Record<string, unknown>
  return facts
}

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

    const routes = boxtalRoutes
    const posts = () => boxtal.standIn().calls({ method: 'POST', path: ORDERS })

    async function view(orderId: string) {
      const { data } = await api.get(routes(orderId).read, shop.admin)
      return data.order.fulfillments[0]
    }

    /** Medusa's own view of the order: its fulfilment status, the fulfilment's dates and labels, the shipped and delivered quantities. */
    async function native(orderId: string) {
      const { data: { order } } = await api.get(`/admin/orders/${orderId}?fields=fulfillment_status,*fulfillments,*fulfillments.labels,*items,*items.detail`, shop.admin)
      const [fulfillment] = order.fulfillments
      const [item] = order.items
      return {
        fulfillment_status: order.fulfillment_status as string,
        shipped_at: fulfillment.shipped_at as string | null,
        delivered_at: fulfillment.delivered_at as string | null,
        labels: (fulfillment.labels ?? []).map(({ id, tracking_number, tracking_url, label_url }: Record<string, string>) => ({ id, tracking_number, tracking_url, label_url })),
        shipped_quantity: Number(item.detail.shipped_quantity),
        delivered_quantity: Number(item.detail.delivered_quantity),
        data: fulfillment.data,
      }
    }

    // Medusa's shipment and delivery workflows write the fulfilment's date
    // before the order's quantities: wait for both.
    const isShipped = (state: Awaited<ReturnType<typeof native>>) => !!state.shipped_at && state.shipped_quantity === 1
    const isDelivered = (state: Awaited<ReturnType<typeof native>>) => !!state.delivered_at && state.delivered_quantity === 1

    /** A paid order shipped through Boxtal: its fulfilment booked, its Boxtal order at the stand-in. */
    async function aBookedLabel() {
      const { order } = await placeBoxtalOrder(shop)
      const { data } = await api.post(routes(order.id).ship, {}, shop.admin)
      expect(data.fulfillment.state).toBe('booked')
      return { orderId: order.id as string, fulfillmentId: data.fulfillment.id as string, boxtalOrderId: data.fulfillment.boxtal_order_id as string }
    }

    const documentEvent = (boxtalOrderId: string) => boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })
    const trackingEvent = (boxtalOrderId: string, status: string, at?: string, extra: { hold?: boolean, message?: string } = {}) =>
      boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, type: 'TRACKING_CHANGED', status, callbackUrl: hooks, ...(at ? { at } : {}), ...extra })

    /** The native label the plugin should write for this parcel. */
    function expectedLabel(parcel: { orderId: string, fulfillmentId: string, boxtalOrderId: string }) {
      const tracking = boxtal.standIn().orders().find(order => order.id === parcel.boxtalOrderId)!.tracking!
      return { tracking_number: tracking.trackingNumber, tracking_url: tracking.packageTrackingUrl, label_url: labelDownloadPath(parcel.orderId, parcel.fulfillmentId) }
    }

    /**
     * Setup only: moves the purchase's answer `days` back, as if the label
     * had been bought then (the read-back's give-up clock starts there).
     */
    async function bookedDaysAgo(fulfillmentId: string, days: number) {
      const fulfillments = getContainer().resolve(Modules.FULFILLMENT)
      const { data } = await fulfillments.retrieveFulfillment(fulfillmentId, { select: ['id', 'data'] })
      const at = new Date(Date.now() - days * 86_400_000).toISOString()
      const attempts = (data!.attempts as Record<string, unknown>[]).map(attempt => ({ ...attempt, submitted_at: at, answered_at: at }))
      await fulfillments.updateFulfillment(fulfillmentId, { data: { ...data, attempts } })
    }

    /** Setup only: the fulfilment last written `days` ago, as nothing in Medusa's API can make it. */
    async function untouchedFor(fulfillmentId: string, days: number) {
      const pg = getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION)
      await pg.raw('update fulfillment set updated_at = ? where id = ?', [new Date(Date.now() - days * 86_400_000), fulfillmentId])
    }

    /**
     * A parcel delivered whose tracking event carried no tracking number:
     * Boxtal's label ready, Medusa's label not written (it needs the number).
     */
    async function deliveredWithoutNumber() {
      const parcel = await aBookedLabel()
      await documentEvent(parcel.boxtalOrderId)
      const order = boxtal.standIn().orders().find(candidate => candidate.id === parcel.boxtalOrderId)!
      const delivered = await boxtal.standIn().sendEvent({
        shippingOrderId: parcel.boxtalOrderId,
        type: 'TRACKING_CHANGED',
        callbackUrl: hooks,
        payload: { trackings: [{ status: 'DELIVERED', packageId: `${order.id}-1`, packageExternalId: order.externalId, trackingDateTime: '2026-12-19 11:00:00', isFinal: true }] },
      })
      expect(delivered).toMatchObject({ status: 200 })
      await eventually(() => native(parcel.orderId), isDelivered)
      expect((await native(parcel.orderId)).labels).toEqual([])
      return parcel
    }

    describe('the native label', () => {
      it('is written once the document is ready and the tracking number and link are known, whichever comes last', async () => {
        const documentFirst = await aBookedLabel()
        const trackingFirst = await aBookedLabel()

        // Document, then tracking.
        await documentEvent(documentFirst.boxtalOrderId)
        expect((await native(documentFirst.orderId)).labels).toEqual([])
        const announced = await trackingEvent(documentFirst.boxtalOrderId, 'ANNOUNCED')
        expect(announced).toMatchObject({ status: 200, body: { received: true, outcome: 'applied' } })
        expect(announced.ms).toBeLessThan(2000)
        const first = await eventually(() => native(documentFirst.orderId), state => state.labels.length > 0)

        // Tracking, then document.
        await trackingEvent(trackingFirst.boxtalOrderId, 'ANNOUNCED')
        expect((await view(trackingFirst.orderId)).tracking).toMatchObject({ status: 'ANNOUNCED', phase: 'announced', tracking_number: expect.any(String) })
        expect((await native(trackingFirst.orderId)).labels).toEqual([])
        await documentEvent(trackingFirst.boxtalOrderId)
        const second = await eventually(() => native(trackingFirst.orderId), state => state.labels.length > 0)

        for (const [parcel, state] of [[documentFirst, first], [trackingFirst, second]] as const) {
          expect(state.labels).toEqual([{ id: expect.any(String), ...expectedLabel(parcel) }])
          // "Announced" changes nothing else.
          expect(state).toMatchObject({ fulfillment_status: 'fulfilled', shipped_at: null, delivered_at: null, shipped_quantity: 0 })
          expect((await view(parcel.orderId)).native).toEqual({ label: expectedLabel(parcel), pending: [], last_error: null })
        }

        // A replay and a new status with the same numbers add no second label.
        const before = await native(documentFirst.orderId)
        await documentEvent(documentFirst.boxtalOrderId)
        await trackingEvent(documentFirst.boxtalOrderId, 'ANNOUNCED')
        await boxtal.standIn().replayEvent(announced.eventId)
        expect((await native(documentFirst.orderId)).labels).toEqual(before.labels)
      })

      it('never carries a signed link or the purchase state to the Store API', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)
        await trackingEvent(parcel.boxtalOrderId, 'SHIPPED')
        await eventually(() => native(parcel.orderId), isShipped)

        const asked = ['*fulfillments', 'fulfillments.data', '*fulfillments.labels', 'fulfillments.labels.label_url']
        for (const fields of asked) {
          const store = await answer(api.get(`/store/orders/${parcel.orderId}?fields=${fields}`, shop.storefront))
          const body = JSON.stringify(store.data)
          expect(body).not.toMatch(/Signature=|shipping-label|Expires=/)
          expect(body).not.toMatch(/"attempts"|"fingerprint"|"event_ids"|"boxtal_order_id_hint"|"state":"booked"/)
        }
        // What the storefront gets: the fulfilment's dates, its data withheld.
        // Medusa 2.23.2 allows a store client `fulfillments` but not their
        // `labels`: the native label does not reach the storefront at all.
        const { data: { order } } = await api.get(`/store/orders/${parcel.orderId}?fields=*fulfillments,*fulfillments.labels`, shop.storefront)
        expect(order.fulfillments[0]).toMatchObject({ data: null, shipped_at: expect.any(String) })
        expect(order.fulfillments[0].labels).toBeUndefined()
        // The admin still reads it all.
        expect((await native(parcel.orderId)).data).toMatchObject({ state: 'booked', tracking: { status: 'SHIPPED' } })
      })

      it('withholds the purchase state from every Store API answer that carries the order', async () => {
        const { order, cartId } = await placeBoxtalOrder(shop)
        const { data: shipped } = await api.post(routes(order.id).ship, {}, shop.admin)
        expect(shipped.fulfillment.state).toBe('booked')
        const leaks = (body: unknown) => JSON.stringify(body).match(/"attempts"|"fingerprint"|"state":"booked"|"shipping_order_id"/g)

        // Completing the cart again answers its order.
        const completed = await answer(api.post(`/store/carts/${cartId}/complete?fields=*fulfillments`, {}, shop.storefront))
        expect(completed).toMatchObject({ status: 200, data: { type: 'order', order: { id: order.id, fulfillments: [{ id: shipped.fulfillment.id, data: null }] } } })
        expect(leaks(completed.data)).toBeNull()

        // A customer asking for the order's transfer is answered the order.
        const email = `transfer-${Date.now()}@example.com`
        const password = 'a-test-password-only'
        const { data: { token: registration } } = await api.post('/auth/customer/emailpass/register', { email, password })
        await api.post('/store/customers', { email, first_name: 'Other', last_name: 'Customer' }, { headers: { ...shop.storefront.headers, authorization: `Bearer ${registration}` } })
        const { data: { token } } = await api.post('/auth/customer/emailpass', { email, password })
        const customer = { headers: { ...shop.storefront.headers, authorization: `Bearer ${token}` } }
        const transfer = await answer(api.post(`/store/orders/${order.id}/transfer/request?fields=*fulfillments`, {}, customer))
        expect(transfer).toMatchObject({ status: 200, data: { order: { id: order.id, fulfillments: [{ id: shipped.fulfillment.id, data: null }] } } })
        expect(leaks(transfer.data)).toBeNull()

        // The admin still reads it.
        expect((await native(order.id)).data).toMatchObject({ state: 'booked' })
      })
    })

    describe('the shipment and the delivery', () => {
      it('ships once at the first real scan, keeps the labels, and moves on to delivered', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)
        await trackingEvent(parcel.boxtalOrderId, 'ANNOUNCED', '2026-12-18 08:00:00')
        const labelled = await eventually(() => native(parcel.orderId), state => state.labels.length === 1)

        const shipped = await trackingEvent(parcel.boxtalOrderId, 'SHIPPED', '2026-12-18 09:00:00')
        expect(shipped.ms).toBeLessThan(2000)
        const afterScan = await eventually(() => native(parcel.orderId), isShipped)
        expect(afterScan).toMatchObject({ fulfillment_status: 'shipped', delivered_at: null, shipped_quantity: 1, delivered_quantity: 0 })
        expect(afterScan.labels).toEqual(labelled.labels)

        // Later progress and a replayed scan: no second shipment.
        await trackingEvent(parcel.boxtalOrderId, 'IN_TRANSIT', '2026-12-18 15:00:00')
        await boxtal.standIn().replayEvent(shipped.eventId)
        await trackingEvent(parcel.boxtalOrderId, 'OUT_FOR_DELIVERY', '2026-12-19 08:00:00')
        expect(await view(parcel.orderId)).toMatchObject({ tracking: { status: 'OUT_FOR_DELIVERY', phase: 'out_for_delivery' }, native: { pending: [] } })
        expect(await native(parcel.orderId)).toMatchObject({ shipped_at: afterScan.shipped_at, shipped_quantity: 1, labels: labelled.labels })

        await trackingEvent(parcel.boxtalOrderId, 'DELIVERED', '2026-12-19 11:00:00')
        const delivered = await eventually(() => native(parcel.orderId), isDelivered)
        expect(delivered).toMatchObject({ fulfillment_status: 'delivered', shipped_at: afterScan.shipped_at, shipped_quantity: 1, delivered_quantity: 1, labels: labelled.labels })
        expect(await view(parcel.orderId)).toMatchObject({ tracking: { status: 'DELIVERED', phase: 'delivered', is_final: true }, actions: ['download_label'] })
      })

      it('creates the missed shipment first when "delivered" is the first status heard', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)

        await trackingEvent(parcel.boxtalOrderId, 'DELIVERED')

        const delivered = await eventually(() => native(parcel.orderId), isDelivered)
        expect(delivered).toMatchObject({ fulfillment_status: 'delivered', shipped_at: expect.any(String), shipped_quantity: 1, delivered_quantity: 1 })
        expect(delivered.labels).toEqual([{ id: expect.any(String), ...expectedLabel(parcel) }])
      })

      it('shows a parcel waiting at the pickup point as awaiting collection, shipped and not delivered', async () => {
        const parcel = await aBookedLabel()

        await trackingEvent(parcel.boxtalOrderId, 'REACHED_DELIVERY_PICKUP_POINT')

        const shipped = await eventually(() => native(parcel.orderId), isShipped)
        expect(shipped).toMatchObject({ fulfillment_status: 'shipped', delivered_at: null, delivered_quantity: 0 })
        expect(await view(parcel.orderId)).toMatchObject({ tracking: { phase: 'awaiting_collection' }, native: { pending: [] } })
      })

      it('never moves backwards on replayed and out-of-order events', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)
        // Two older statuses, signed now and delivered after the delivery.
        const lateScan = await trackingEvent(parcel.boxtalOrderId, 'SHIPPED', '2026-12-18 09:00:00', { hold: true })
        const lateTransit = await trackingEvent(parcel.boxtalOrderId, 'IN_TRANSIT', '2026-12-18 15:00:00', { hold: true })
        const delivered = await trackingEvent(parcel.boxtalOrderId, 'DELIVERED', '2026-12-19 11:00:00')
        const done = await eventually(() => native(parcel.orderId), isDelivered)
        const shown = await view(parcel.orderId)

        for (const late of [lateTransit, lateScan])
          expect(await boxtal.standIn().replayEvent(late.eventId)).toMatchObject({ status: 200, body: { outcome: 'applied' } })
        expect(await boxtal.standIn().replayEvent(delivered.eventId)).toMatchObject({ status: 200, body: { outcome: 'duplicate' } })

        const after = await native(parcel.orderId)
        expect(after).toMatchObject({ fulfillment_status: 'delivered', shipped_at: done.shipped_at, delivered_at: done.delivered_at, shipped_quantity: 1, delivered_quantity: 1, labels: done.labels })
        expect((await view(parcel.orderId)).tracking).toMatchObject({ status: 'DELIVERED', phase: 'delivered', status_at: shown.tracking.status_at })
        // The earliest scan is known, whatever the arrival order.
        expect(after.data.tracking.scanned_at).toBe('2026-12-18 09:00:00')
      })

      it('flags exception and failed attempt until later progress, keeps returned, and records an unknown status as a no-op', async () => {
        const parcel = await aBookedLabel()
        await trackingEvent(parcel.boxtalOrderId, 'IN_TRANSIT', '2026-12-18 09:00:00')
        await trackingEvent(parcel.boxtalOrderId, 'EXCEPTION', '2026-12-18 12:00:00', { message: 'Adresse incomplète' })
        expect((await view(parcel.orderId)).tracking).toMatchObject({ phase: 'in_transit', warning: { status: 'EXCEPTION', at: '2026-12-18 12:00:00', message: 'Adresse incomplète' } })

        await trackingEvent(parcel.boxtalOrderId, 'OUT_FOR_DELIVERY', '2026-12-19 08:00:00')
        expect((await view(parcel.orderId)).tracking).toMatchObject({ phase: 'out_for_delivery', warning: null })
        await trackingEvent(parcel.boxtalOrderId, 'FAILED_ATTEMPT', '2026-12-19 12:00:00')
        expect((await view(parcel.orderId)).tracking).toMatchObject({ phase: 'out_for_delivery', warning: { status: 'FAILED_ATTEMPT' } })

        const before = await native(parcel.orderId)
        const unknown = await boxtal.standIn().sendEvent({
          shippingOrderId: parcel.boxtalOrderId,
          type: 'TRACKING_CHANGED',
          callbackUrl: hooks,
          payload: { trackings: [{ status: 'LOST_IN_SPACE', trackingDateTime: '2026-12-19 13:00:00', packageExternalId: parcel.fulfillmentId }] },
        })
        expect(unknown).toMatchObject({ status: 200, body: { outcome: 'applied' } })
        const afterUnknown = await native(parcel.orderId)
        expect(afterUnknown.data.tracking.unknown_statuses).toEqual([{ status: 'LOST_IN_SPACE', at: '2026-12-19 13:00:00' }])
        expect(trackingFacts({ ...afterUnknown.data.tracking, unknown_statuses: undefined })).toEqual(trackingFacts({ ...before.data.tracking, unknown_statuses: undefined }))

        await trackingEvent(parcel.boxtalOrderId, 'RETURNED', '2026-12-20 12:00:00')
        await trackingEvent(parcel.boxtalOrderId, 'DELIVERED', '2026-12-22 12:00:00')
        expect((await view(parcel.orderId)).tracking).toMatchObject({ warning: { status: 'RETURNED' } })
        const returned = await native(parcel.orderId)
        // Shipped, never marked delivered by itself: the delivery may be the return reaching the sender.
        expect(returned).toMatchObject({ fulfillment_status: 'shipped', shipped_at: expect.any(String), delivered_at: null })
      })

      it('ships and delivers on statuses Boxtal sends without any time, taking the reception time', async () => {
        const parcel = await aBookedLabel()
        const undated = (status: string) => {
          const tracking = boxtal.standIn().orders().find(order => order.id === parcel.boxtalOrderId)!.tracking
          return boxtal.standIn().sendEvent({
            shippingOrderId: parcel.boxtalOrderId,
            type: 'TRACKING_CHANGED',
            callbackUrl: hooks,
            undated: true,
            // No `trackingDateTime`, no event `timestamp`.
            payload: { trackings: [{ status, packageExternalId: parcel.fulfillmentId, trackingNumber: tracking?.trackingNumber ?? 'TRK-UNDATED-1', packageTrackingUrl: tracking?.packageTrackingUrl ?? 'https://tracking.example/TRK-UNDATED-1' }] },
          })
        }

        expect(await undated('SHIPPED')).toMatchObject({ status: 200, body: { outcome: 'applied' } })
        const shipped = await eventually(() => native(parcel.orderId), isShipped)
        expect(shipped).toMatchObject({ fulfillment_status: 'shipped', delivered_at: null })
        expect(shipped.data.tracking).toMatchObject({ status: 'SHIPPED', phase: 'in_transit', scanned_at: expect.any(String) })

        expect(await undated('DELIVERED')).toMatchObject({ status: 200, body: { outcome: 'applied' } })
        const delivered = await eventually(() => native(parcel.orderId), isDelivered)
        expect(delivered).toMatchObject({ fulfillment_status: 'delivered', shipped_at: shipped.shipped_at })
        expect(delivered.data.tracking).toMatchObject({ status: 'DELIVERED', phase: 'delivered', delivered_at: expect.any(String) })
      })

      it('marks a delivered parcel the carrier then reports returned, whichever order the two statuses come in', async () => {
        const inOrder = await aBookedLabel()
        const lateReturn = await aBookedLabel()

        // Delivered, then returned.
        await trackingEvent(inOrder.boxtalOrderId, 'DELIVERED', '2026-12-19 11:00:00')
        await eventually(() => native(inOrder.orderId), isDelivered)
        await trackingEvent(inOrder.boxtalOrderId, 'RETURNED', '2026-12-20 12:00:00')

        // Returned earlier at the carrier, heard only after the delivery
        // (and absent from what Boxtal answered until then).
        await trackingEvent(lateReturn.boxtalOrderId, 'DELIVERED', '2026-12-19 11:00:00')
        await eventually(() => native(lateReturn.orderId), isDelivered)
        const { trackingNumber, packageTrackingUrl } = boxtal.standIn().orders().find(order => order.id === lateReturn.boxtalOrderId)!.tracking!
        const lateEvent = await boxtal.standIn().sendEvent({
          shippingOrderId: lateReturn.boxtalOrderId,
          type: 'TRACKING_CHANGED',
          callbackUrl: hooks,
          payload: { trackings: [{ status: 'RETURNED', trackingDateTime: '2026-12-19 10:00:00', packageExternalId: lateReturn.fulfillmentId, trackingNumber, packageTrackingUrl }] },
        })
        expect(lateEvent).toMatchObject({ status: 200, body: { outcome: 'applied' } })

        for (const parcel of [inOrder, lateReturn]) {
          // Medusa's delivery stays (nothing undoes it); the warning says the parcel went back.
          expect(await native(parcel.orderId)).toMatchObject({ fulfillment_status: 'delivered', delivered_quantity: 1 })
          expect(await view(parcel.orderId)).toMatchObject({ attention: 'returned_after_delivery', tracking: { warning: { status: 'RETURNED' } } })
        }
      })

      it('catches up a native update that failed halfway, from the scheduled job', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)
        await trackingEvent(parcel.boxtalOrderId, 'ANNOUNCED')
        await eventually(() => native(parcel.orderId), state => state.labels.length === 1)
        // Setup: another Medusa action holds Medusa's own lock on the order,
        // so the native delivery cannot run when the event comes.
        const locking = getContainer().resolve(Modules.LOCKING)
        await locking.acquire(parcel.orderId, { expire: 60 })
        let failed
        try {
          const delivery = await trackingEvent(parcel.boxtalOrderId, 'DELIVERED')
          expect(delivery).toMatchObject({ status: 200, body: { outcome: 'applied' } })
          expect(delivery.ms).toBeLessThan(2000)
          failed = await eventually(() => view(parcel.orderId), fulfillment => !!fulfillment.native.last_error, 30_000)
        }
        finally {
          await locking.release(parcel.orderId)
        }
        // Before Medusa 2.25 only the delivery takes that lock, so the shipment
        // was made; since then both take it, and both are still due.
        if (SHIPMENT_TAKES_ORDER_LOCK) {
          expect(failed.native).toMatchObject({ pending: ['shipment', 'delivery'], last_error: expect.stringMatching(/^shipment_failed/) })
          expect(await native(parcel.orderId)).toMatchObject({ fulfillment_status: 'fulfilled', shipped_at: null, delivered_at: null })
        }
        else {
          expect(failed.native).toMatchObject({ pending: ['delivery'], last_error: expect.stringMatching(/^delivery_failed/) })
          expect(await native(parcel.orderId)).toMatchObject({ fulfillment_status: 'shipped', delivered_at: null })
        }

        const summary = await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 6 * 60 * 60_000) })

        expect(summary).toMatchObject({ native_synced: 1, native_failed: 0 })
        expect(await native(parcel.orderId)).toMatchObject({ fulfillment_status: 'delivered', shipped_quantity: 1, delivered_quantity: 1 })
        expect(await view(parcel.orderId)).toMatchObject({ native: { pending: [], last_error: null } })
        expect(posts()).toHaveLength(1)
      })
    })

    describe('the read-back', () => {
      it('"fetch again" and the scheduled job reach the same end state as the events, without buying', async () => {
        const byEvents = await aBookedLabel()
        const byFetch = await aBookedLabel()
        const byJob = await aBookedLabel()
        const statuses = [['ANNOUNCED', '2026-12-18 08:00:00'], ['SHIPPED', '2026-12-18 09:00:00'], ['DELIVERED', '2026-12-19 11:00:00']] as const

        await documentEvent(byEvents.boxtalOrderId)
        for (const [status, at] of statuses)
          await trackingEvent(byEvents.boxtalOrderId, status, at)
        // The same facts at Boxtal, with every event lost.
        for (const parcel of [byFetch, byJob]) {
          boxtal.standIn().readyDocuments(parcel.boxtalOrderId)
          for (const [status, at] of statuses)
            boxtal.standIn().setTracking(parcel.boxtalOrderId, { status, at })
        }
        const purchases = posts().length

        const { data: fetched } = await api.post(routes(byFetch.orderId).fetch(byFetch.fulfillmentId), {}, shop.admin)
        expect(fetched.fulfillment).toMatchObject({ tracking: { status: 'DELIVERED', source: 'refresh' }, delivered_at: expect.any(String) })
        const summary = await refreshWaitingLabels(getContainer())
        expect(summary).toMatchObject({ due: 1, done: 1, native_synced: 1 })

        const expected = await eventually(() => native(byEvents.orderId), isDelivered)
        for (const parcel of [byFetch, byJob]) {
          const state = await native(parcel.orderId)
          expect(state).toMatchObject({ fulfillment_status: 'delivered', shipped_quantity: 1, delivered_quantity: 1 })
          expect(state.labels).toEqual([{ id: expect.any(String), ...expectedLabel(parcel) }])
          expect(trackingFacts(state.data.tracking)).toEqual(trackingFacts(expected.data.tracking))
          expect(state.data.documents).toMatchObject({ label_ready: true, source: 'refresh' })
        }
        expect(boxtal.standIn().calls({ path: new RegExp(`/${byFetch.boxtalOrderId}/tracking$`) })).toHaveLength(1)
        expect(posts()).toHaveLength(purchases)
      })

      it('keeps reading back a parcel delivered before Boxtal\'s label was heard, until the label is written', async () => {
        const parcel = await aBookedLabel()
        // The document event is lost: only the tracking comes.
        await trackingEvent(parcel.boxtalOrderId, 'DELIVERED', '2026-12-19 11:00:00')
        await eventually(() => native(parcel.orderId), isDelivered)
        expect((await native(parcel.orderId)).labels).toEqual([])
        expect((await view(parcel.orderId)).actions).toEqual(['fetch'])

        boxtal.standIn().readyDocuments(parcel.boxtalOrderId)
        const summary = await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 7 * 86_400_000) })

        expect(summary).toMatchObject({ due: 1, done: 1, native_synced: 1 })
        expect((await native(parcel.orderId)).labels).toEqual([{ id: expect.any(String), ...expectedLabel(parcel) }])
        expect(await view(parcel.orderId)).toMatchObject({ documents: { label_ready: true }, actions: ['download_label'], native: { pending: [] } })
        expect(posts()).toHaveLength(1)
      })

      it('stops reading back a label that never comes after 30 days, says why, keeps "fetch again", and starts over from it', async () => {
        const parcel = await aBookedLabel()
        const later = Date.now() + 31 * 86_400_000

        const summary = await refreshWaitingLabels(getContainer(), { now: new Date(later) })
        expect(summary).toMatchObject({ due: 1, waiting: 1 })
        const stopped = await view(parcel.orderId)
        expect(stopped).toMatchObject({ attention: 'read_back_stopped', refresh: { stopped: { reason: 'label_not_ready', at: expect.any(String) }, next_attempt_at: null } })
        expect(stopped.actions).toContain('fetch')

        // Stopped: the job no longer reads it, but still sees it.
        boxtal.standIn().clearCalls()
        expect(await refreshWaitingLabels(getContainer(), { now: new Date(later + 86_400_000) })).toMatchObject({ scanned: 1, due: 0 })
        expect(boxtal.standIn().calls()).toEqual([])

        // "Fetch again" reads it and starts over.
        boxtal.standIn().readyDocuments(parcel.boxtalOrderId)
        const { data } = await api.post(routes(parcel.orderId).fetch(parcel.fulfillmentId), {}, shop.admin)
        expect(data.fulfillment).toMatchObject({ attention: null, documents: { label_ready: true }, refresh: { stopped: null } })
      })

      it('keeps reading back a delivered parcel whose tracking number never came, until Medusa\'s label is written', async () => {
        const parcel = await deliveredWithoutNumber()
        // The label is owed: "fetch again" stays beside the download.
        expect(await view(parcel.orderId)).toMatchObject({ documents: { label_ready: true }, tracking: { status: 'DELIVERED' }, actions: ['download_label', 'fetch'] })

        // Boxtal gives the number later (its event lost): the job reads it back.
        boxtal.standIn().setTracking(parcel.boxtalOrderId, { status: 'DELIVERED', at: '2026-12-19 11:00:00' })
        const summary = await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 7 * 86_400_000) })

        expect(summary).toMatchObject({ due: 1, done: 1, native_synced: 1 })
        expect((await native(parcel.orderId)).labels).toEqual([{ id: expect.any(String), ...expectedLabel(parcel) }])
        expect(await view(parcel.orderId)).toMatchObject({ tracking: { status: 'DELIVERED', tracking_number: expect.any(String) }, actions: ['download_label'], native: { pending: [] } })
        expect(posts()).toHaveLength(1)
      })

      it('stops waiting for a tracking number after 30 days, and says so', async () => {
        const parcel = await deliveredWithoutNumber()

        const summary = await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 31 * 86_400_000) })

        expect(summary).toMatchObject({ due: 1, failed: 0 })
        expect(await view(parcel.orderId)).toMatchObject({ attention: 'read_back_stopped', refresh: { stopped: { reason: 'tracking_number_missing' } }, actions: ['download_label', 'fetch'] })
      })

      it('"fetch again" restarts the 30 days: the job does not stop it again before 30 days from the restart', async () => {
        const parcel = await aBookedLabel()
        await bookedDaysAgo(parcel.fulfillmentId, 40)
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 86_400_000) })
        expect(await view(parcel.orderId)).toMatchObject({ refresh: { stopped: { reason: 'label_not_ready' } } })

        // Still no label at Boxtal: the fetch reads, clears the stop and restarts the clock.
        const { data } = await api.post(routes(parcel.orderId).fetch(parcel.fulfillmentId), {}, shop.admin)
        expect(data.fulfillment).toMatchObject({ attention: null, refresh: { stopped: null } })

        // Two days on: the booking is 42 days old, the restart 2 days.
        expect(await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 2 * 86_400_000) })).toMatchObject({ due: 1, waiting: 1 })
        expect(await view(parcel.orderId)).toMatchObject({ attention: null, refresh: { stopped: null, next_attempt_at: expect.any(String) } })

        // Thirty-one days after the restart, it stops again.
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 31 * 86_400_000) })
        expect(await view(parcel.orderId)).toMatchObject({ refresh: { stopped: { reason: 'label_not_ready' } } })
      })

      it('stops a read-back that has failed for 30 days, says so, and "fetch again" starts over', async () => {
        const parcel = await aBookedLabel()
        const documents = new RegExp(`/${parcel.boxtalOrderId}/shipping-document$`)
        const failNext = (count: number) => {
          for (let i = 0; i < count; i += 1)
            boxtal.standIn().script('GET', documents, { kind: 'status', status: 503 })
        }
        failNext(1)
        expect(await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 86_400_000) })).toMatchObject({ due: 1, failed: 1 })
        const first = await view(parcel.orderId)
        expect(first).toMatchObject({ attention: null, refresh: { stopped: null, last_error: expect.any(String) } })

        // Still failing 31 days later: stopped, with its own reason.
        failNext(1)
        expect(await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 32 * 86_400_000) })).toMatchObject({ due: 1, failed: 1 })
        expect(await view(parcel.orderId)).toMatchObject({ attention: 'read_back_stopped', refresh: { stopped: { reason: 'read_failing' } } })
        boxtal.standIn().clearCalls()
        expect(await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 40 * 86_400_000) })).toMatchObject({ due: 0 })
        expect(boxtal.standIn().calls()).toEqual([])

        // "Fetch again" reads it, Boxtal answers: the stop is gone.
        boxtal.standIn().readyDocuments(parcel.boxtalOrderId)
        const { data } = await api.post(routes(parcel.orderId).fetch(parcel.fulfillmentId), {}, shop.admin)
        expect(data.fulfillment).toMatchObject({ attention: null, documents: { label_ready: true }, refresh: { stopped: null } })
      })

      it('a run of failures broken by an answer starts its 30 days again', async () => {
        const parcel = await aBookedLabel()
        const documents = new RegExp(`/${parcel.boxtalOrderId}/shipping-document$`)
        boxtal.standIn().script('GET', documents, { kind: 'status', status: 503 })
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 86_400_000) })
        // An answer (no label yet) at day 20, then a failure at day 32: not 30 days of failures.
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 20 * 86_400_000) })
        boxtal.standIn().script('GET', documents, { kind: 'status', status: 503 })
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 32 * 86_400_000) })
        const view32 = await view(parcel.orderId)
        expect(view32.refresh.stopped?.reason).not.toBe('read_failing')
      })

      it('picks up an outstanding fulfilment untouched for longer than the window, and a finished one only in the full scan after a start', async () => {
        const open = await aBookedLabel()
        boxtal.standIn().readyDocuments(open.boxtalOrderId)
        await untouchedFor(open.fulfillmentId, 40)
        const finished = await deliveredWithoutNumber()
        boxtal.standIn().setTracking(finished.boxtalOrderId, { status: 'DELIVERED', at: '2026-12-19 11:00:00' })
        await untouchedFor(finished.fulfillmentId, 40)
        const later = new Date(Date.now() + 7 * 86_400_000)

        // A normal run: the open one, whatever its age; not the delivered one out of the window.
        expect(await refreshWaitingLabels(getContainer(), { now: later })).toMatchObject({ scope: 'open_and_recent', scanned: 1, due: 1, done: 1 })
        expect(await view(open.orderId)).toMatchObject({ documents: { label_ready: true } })
        expect((await native(finished.orderId)).labels).toEqual([])

        // The first run after a start scans everything: the delivered one's label is written.
        expect(await refreshWaitingLabels(getContainer(), { now: later, scanAll: true })).toMatchObject({ scope: 'all', due: 1, native_synced: 1 })
        expect((await native(finished.orderId)).labels).toEqual([{ id: expect.any(String), ...expectedLabel(finished) }])
      })

      it('a full scan that cannot handle every outstanding old record says how many it left behind, and the next one finishes them', async () => {
        // More outstanding records outside the 30-day window than one run does (two per run here).
        const parcels = []
        for (let n = 0; n < 3; n += 1) {
          const parcel = await deliveredWithoutNumber()
          boxtal.standIn().setTracking(parcel.boxtalOrderId, { status: 'DELIVERED', at: '2026-12-19 11:00:00' })
          await untouchedFor(parcel.fulfillmentId, 40)
          parcels.push(parcel)
        }
        const later = new Date(Date.now() + 7 * 86_400_000)

        const first = await refreshWaitingLabels(getContainer(), { now: later, scanAll: true, maxPerRun: 2 })
        expect(first).toMatchObject({ scope: 'all', due: 2, native_synced: 2, left_behind: 1 })
        // A normal run would never see the third one again: only the full scan does.
        expect(await refreshWaitingLabels(getContainer(), { now: later, maxPerRun: 2 })).toMatchObject({ due: 0 })

        const second = await refreshWaitingLabels(getContainer(), { now: later, scanAll: true, maxPerRun: 2 })
        expect(second).toMatchObject({ scope: 'all', due: 1, native_synced: 1, left_behind: 0 })
        for (const parcel of parcels)
          expect((await native(parcel.orderId)).labels).toEqual([{ id: expect.any(String), ...expectedLabel(parcel) }])
      })

      it('stops reading back a tracking that has not moved for 30 days, and says so', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)
        await trackingEvent(parcel.boxtalOrderId, 'IN_TRANSIT', '2026-12-18 09:00:00')

        await refreshWaitingLabels(getContainer(), { now: new Date(Date.now() + 31 * 86_400_000) })

        expect(await view(parcel.orderId)).toMatchObject({ attention: 'read_back_stopped', refresh: { stopped: { reason: 'tracking_stalled' } }, actions: ['download_label', 'fetch'] })
      })

      it('reads a booked parcel\'s tracking back every few hours while it is not final, and stops once delivered', async () => {
        const parcel = await aBookedLabel()
        await documentEvent(parcel.boxtalOrderId)
        const tracking = new RegExp(`/${parcel.boxtalOrderId}/tracking$`)
        // The label event schedules the next tracking read-back hours ahead.
        const scheduled = (await view(parcel.orderId)).refresh.next_attempt_at
        expect(Date.parse(scheduled) - Date.now()).toBeGreaterThan(2 * 60 * 60_000)
        expect(await refreshWaitingLabels(getContainer())).toMatchObject({ due: 0 })

        // Due: one tracking request only (no order, no documents), Boxtal's 200 with an empty list while there is none.
        boxtal.standIn().clearCalls()
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.parse(scheduled) + 1000) })
        expect(boxtal.standIn().calls().map(call => `${call.method} ${call.status}`)).toEqual(['GET 200'])
        const next = (await view(parcel.orderId)).refresh.next_attempt_at
        expect(Date.parse(next)).toBeGreaterThan(Date.parse(scheduled))

        boxtal.standIn().setTracking(parcel.boxtalOrderId, { status: 'DELIVERED' })
        await refreshWaitingLabels(getContainer(), { now: new Date(Date.parse(next) + 1000) })
        await eventually(() => native(parcel.orderId), isDelivered)
        boxtal.standIn().clearCalls()
        expect(await refreshWaitingLabels(getContainer(), { now: new Date(Date.parse(next) + 48 * 60 * 60_000) })).toMatchObject({ due: 0 })
        expect(boxtal.standIn().calls({ path: tracking })).toEqual([])
      })
    })

    describe('Medusa\'s own shipment and delivery actions', () => {
      it('are refused on a Boxtal fulfilment whose purchase is submitting or unknown', async () => {
        // Unknown: Boxtal never answered.
        const { order } = await placeBoxtalOrder(shop)
        boxtal.standIn().script('POST', ORDERS, { kind: 'hang' })
        const { data: hung } = await api.post(routes(order.id).ship, {}, shop.admin)
        expect(hung.fulfillment.state).toBe('unknown')
        const items = order.items.map(item => ({ id: item.id, quantity: 1 }))
        const nativeRoutes = (orderId: string, fulfillmentId: string) => ({
          ship: `/admin/orders/${orderId}/fulfillments/${fulfillmentId}/shipments`,
          deliver: `/admin/orders/${orderId}/fulfillments/${fulfillmentId}/mark-as-delivered`,
        })
        const unknownRoutes = nativeRoutes(order.id, hung.fulfillment.id)
        expect(await answer(api.post(unknownRoutes.ship, { items }, shop.admin))).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown', message: expect.stringContaining('cannot be marked as shipped') } })
        expect(await answer(api.post(unknownRoutes.deliver, {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'purchase_outcome_unknown', message: expect.stringContaining('cannot be marked delivered') } })

        // Submitting, left by a process that stopped (a purchase still running
        // holds the order's lock: Medusa's routes wait for it, see the purchase spec).
        const slow = await placeBoxtalOrder(shop)
        const { data: booked } = await api.post(routes(slow.order.id).ship, {}, shop.admin)
        const fulfillments = getContainer().resolve(Modules.FULFILLMENT)
        await fulfillments.updateFulfillment(booked.fulfillment.id, {
          data: { ...(await native(slow.order.id)).data, state: 'submitting', attempts: [{ number: 2, fingerprint: 'sha256:0', external_id: booked.fulfillment.id, submitted_at: new Date().toISOString() }] },
        })
        const slowRoutes = nativeRoutes(slow.order.id, booked.fulfillment.id)
        expect(await answer(api.post(slowRoutes.ship, { items: slow.order.items.map(item => ({ id: item.id, quantity: 1 })) }, shop.admin))).toMatchObject({ status: 409, data: { code: 'purchase_in_progress' } })
        expect(await answer(api.post(slowRoutes.deliver, {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'purchase_in_progress' } })

        for (const orderId of [order.id, slow.order.id])
          expect(await native(orderId)).toMatchObject({ shipped_at: null, delivered_at: null })
      })

      it('still work on a manual fulfilment, and a hand-made shipment of a booked label converges with later events', async () => {
        // Manual provider: untouched.
        const { order } = await placeBoxtalOrder(shop)
        const { data: { shipping_options: [manual] } } = await api.get('/admin/shipping-options?provider_id=manual_manual&limit=1', shop.admin)
        const { data: { stores: [store] } } = await api.get('/admin/stores', shop.admin)
        const items = order.items.map(item => ({ id: item.id, quantity: 1 }))
        const { data: { order: fulfilled } } = await api.post(`/admin/orders/${order.id}/fulfillments?fields=*fulfillments`, { items, location_id: store.default_location_id, shipping_option_id: manual.id }, shop.admin)
        const manualId = fulfilled.fulfillments[0].id
        expect((await answer(api.post(`/admin/orders/${order.id}/fulfillments/${manualId}/shipments`, { items, labels: [{ tracking_number: 'HAND1', tracking_url: 'https://carrier.example/HAND1', label_url: 'https://carrier.example/HAND1.pdf' }] }, shop.admin))).status).toBe(200)
        expect((await answer(api.post(`/admin/orders/${order.id}/fulfillments/${manualId}/mark-as-delivered`, {}, shop.admin))).status).toBe(200)
        expect(await native(order.id)).toMatchObject({ fulfillment_status: 'delivered', delivered_quantity: 1 })

        // A prepared Boxtal fulfilment shipped by hand: shipped another way, no label is bought for it any more.
        const prepared = await placeBoxtalOrder(shop)
        const preparedItems = prepared.order.items.map(item => ({ id: item.id, quantity: 1 }))
        const { data: { order: withPrepared } } = await api.post(`/admin/orders/${prepared.order.id}/fulfillments?fields=*fulfillments`, { items: preparedItems, location_id: store.default_location_id, shipping_option_id: prepared.homeOptionId }, shop.admin)
        const preparedId = withPrepared.fulfillments[0].id
        expect((await answer(api.post(`/admin/orders/${prepared.order.id}/fulfillments/${preparedId}/shipments`, { items: preparedItems }, shop.admin))).status).toBe(200)
        expect(await view(prepared.order.id)).toMatchObject({ state: 'prepared', shipped_at: expect.any(String), actions: [] })
        expect(await answer(api.post(routes(prepared.order.id).purchase(preparedId), {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'fulfillment_shipped' } })

        // A booked Boxtal label shipped by hand, with a label of the shopkeeper's.
        const parcel = await aBookedLabel()
        const handLabel = { tracking_number: 'HAND2', tracking_url: 'https://carrier.example/HAND2', label_url: 'https://carrier.example/HAND2.pdf' }
        const parcelItems = (await api.get(`/admin/orders/${parcel.orderId}?fields=*items`, shop.admin)).data.order.items.map((item: { id: string }) => ({ id: item.id, quantity: 1 }))
        expect((await answer(api.post(`/admin/orders/${parcel.orderId}/fulfillments/${parcel.fulfillmentId}/shipments`, { items: parcelItems, labels: [handLabel] }, shop.admin))).status).toBe(200)
        const byHand = await native(parcel.orderId)
        expect(byHand).toMatchObject({ fulfillment_status: 'shipped', shipped_quantity: 1 })

        await documentEvent(parcel.boxtalOrderId)
        await trackingEvent(parcel.boxtalOrderId, 'SHIPPED')
        await trackingEvent(parcel.boxtalOrderId, 'DELIVERED')
        const done = await eventually(() => native(parcel.orderId), state => isDelivered(state) && state.labels.length === 2)
        // The shopkeeper's shipment stands (no second one), the shopkeeper's label is kept beside the plugin's.
        expect(done).toMatchObject({ fulfillment_status: 'delivered', shipped_at: byHand.shipped_at, shipped_quantity: 1, delivered_quantity: 1 })
        expect(done.labels).toEqual(expect.arrayContaining([expect.objectContaining(handLabel), { id: expect.any(String), ...expectedLabel(parcel) }]))
        // A shipped label can no longer be cancelled; it can still be downloaded.
        expect((await view(parcel.orderId)).actions).toEqual(['download_label'])
      })
    })
  },
})
