import type { Shop } from '../helpers/order'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { signBoxtalPayload } from 'medusa-plugin-boxtal/boxtal'
import { refreshWaitingLabels } from 'medusa-plugin-boxtal/workflows'
import { createAdminAndLogin } from '../helpers/admin'
import { BOXTAL_TEST_CREDENTIALS, boxtalHooksUrl, useBoxtal } from '../helpers/boxtal'
import { answer, boxtalRoutes, placeBoxtalOrder } from '../helpers/order'
import seed from '../seed'

jest.setTimeout(180_000)

// Boxtal on for this file only, against its own stand-in, with a 4 s request
// time limit: a purchase the stand-in answers after 3 s still books.
const boxtal = useBoxtal({ env: { BOXTAL_REQUEST_TIMEOUT_MS: '4000' } })

const ORDERS = '/shipping/v3.1/shipping-order'
const DOCUMENTS = /^\/shipping\/v3\.1\/shipping-order\/[^/]+\/shipping-document$/
const ONE_ORDER = /^\/shipping\/v3\.1\/shipping-order\/[^/]+$/
const LABEL_LINK = /^\/shipping-label\//

/** Polls until `check` passes; never sleeps a fixed time. */
async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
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
    let hooks: string
    // Every message Medusa's logger prints during the file: none may hold a
    // signed link, a signature or the webhook secret.
    const logged: string[] = []

    beforeAll(async () => {
      const { publishableKey } = await seed({ container: getContainer() })
      const storefront = { headers: { 'x-publishable-api-key': publishableKey } }
      const admin = await createAdminAndLogin(getContainer(), api)
      const { data } = await api.get('/store/regions', storefront)
      shop = { api, storefront, admin, regionId: data.regions[0].id }
      hooks = boxtalHooksUrl(api)
      const logger = getContainer().resolve(ContainerRegistrationKeys.LOGGER) as unknown as Record<string, (...args: unknown[]) => unknown>
      for (const level of ['info', 'warn', 'error', 'debug', 'log']) {
        const original = logger[level]?.bind(logger)
        if (original) {
          logger[level] = (...args: unknown[]) => {
            logged.push(args.map(arg => (arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
            return original(...args)
          }
        }
      }
    })

    afterAll(() => {
      const leaks = logged.filter(line => /Signature=|\/shipping-label\/|x-bxt-signature:/i.test(line) || line.includes(BOXTAL_TEST_CREDENTIALS.webhookSecret))
      expect(leaks).toEqual([])
    })

    const routes = boxtalRoutes
    const posts = () => boxtal.standIn().calls({ method: 'POST', path: ORDERS })

    async function view(orderId: string) {
      const { data } = await api.get(routes(orderId).read, shop.admin)
      return data.order.fulfillments[0]
    }

    /** The fulfilments as Medusa stores them, `data` included: to compare before and after. */
    async function stored(orderId: string) {
      const { data } = await api.get(`/admin/orders/${orderId}?fields=*fulfillments`, shop.admin)
      return data.order.fulfillments as { id: string, data: any, canceled_at: string | null }[]
    }

    /** A paid order shipped through Boxtal: its fulfilment booked, its Boxtal order at the stand-in. */
    async function aBookedLabel() {
      const { order } = await placeBoxtalOrder(shop)
      const { data } = await api.post(routes(order.id).ship, {}, shop.admin)
      expect(data.fulfillment.state).toBe('booked')
      return { orderId: order.id as string, fulfillmentId: data.fulfillment.id as string, boxtalOrderId: data.fulfillment.boxtal_order_id as string }
    }

    /** A purchase whose answer was lost: unknown, with the order created at the stand-in. */
    async function anUnknownPurchase() {
      const { order } = await placeBoxtalOrder(shop)
      boxtal.standIn().script('POST', ORDERS, { kind: 'hang' })
      const { data } = await api.post(routes(order.id).ship, {}, shop.admin)
      expect(data.fulfillment.state).toBe('unknown')
      const created = boxtal.standIn().orders().find(candidate => candidate.externalId === data.fulfillment.id)!
      return { orderId: order.id as string, fulfillmentId: data.fulfillment.id as string, boxtalOrderId: created.id }
    }

    /** Posts raw bytes to the webhook route, signed (or not) as given. */
    async function postRaw(body: string | Buffer, signature?: string) {
      const started = Date.now()
      const response = await fetch(hooks, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(signature ? { 'x-bxt-signature': signature } : {}) },
        body: typeof body === 'string' ? body : new Uint8Array(body),
      })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : undefined, ms: Date.now() - started }
    }

    const signed = (body: string) => signBoxtalPayload(body, BOXTAL_TEST_CREDENTIALS.webhookSecret)

    describe('the webhook route', () => {
      it('records a signed DOCUMENT_CREATED as the label ready, without its link and without asking Boxtal', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()
        expect((await view(orderId)).actions).toEqual(['fetch', 'cancel'])
        boxtal.standIn().clearCalls()

        const delivery = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })

        expect(delivery).toMatchObject({ status: 200, body: { received: true, outcome: 'applied' } })
        expect(delivery.ms).toBeLessThan(2000)
        // Nothing asked from Boxtal and nothing downloaded while it waited.
        expect(boxtal.standIn().calls()).toEqual([])
        const fulfillment = await view(orderId)
        expect(fulfillment).toMatchObject({
          id: fulfillmentId,
          state: 'booked',
          documents: { label_ready: true, label_format: 'PDF_A4', types: ['LABEL'], source: 'event' },
          set_aside: [],
          actions: ['download_label', 'fetch', 'cancel'],
        })
        const [native] = await stored(orderId)
        expect(native!.data.event_ids).toEqual([delivery.eventId])
        expect(native!.data.events).toEqual([expect.objectContaining({ id: delivery.eventId, type: 'DOCUMENT_CREATED', outcome: 'applied' })])
        expect(JSON.stringify(native!.data)).not.toMatch(/https?:\/\/|Signature/)
      })

      it('refuses a wrong signature, a missing one, an oversized body, a malformed event and an unknown fulfilment, and writes nothing', async () => {
        const { orderId, boxtalOrderId } = await aBookedLabel()
        const before = await stored(orderId)

        const wrong = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks, signature: 'wrong' })
        const none = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks, signature: 'none' })
        const oversized = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks, padding: 70 * 1024 })
        const malformedBody = JSON.stringify({ id: 'evt-malformed', type: 'DOCUMENT_CREATED', shippingOrderId: boxtalOrderId })
        const malformed = await postRaw(malformedBody, signed(malformedBody))
        const notJson = await postRaw('not json', signed('not json'))
        const unknownBody = JSON.stringify({ id: 'evt-unknown', type: 'DOCUMENT_CREATED', shippingOrderId: boxtalOrderId, shipmentExternalId: 'ful_01NOSUCHFULFILMENT', payload: { documents: [] } })
        const unknown = await postRaw(unknownBody, signed(unknownBody))
        // The right bytes signed, then one byte changed: the signature is over the exact bytes.
        const event = JSON.stringify({ id: 'evt-tampered', type: 'DOCUMENT_CREATED', shippingOrderId: boxtalOrderId, shipmentExternalId: before[0]!.id, payload: { documents: [{ type: 'LABEL', format: 'PDF_A4' }] } })
        const tampered = await postRaw(`${event} `, signed(event))

        expect([wrong.status, none.status, oversized.status, malformed.status, notJson.status, unknown.status, tampered.status]).toEqual([401, 401, 413, 400, 400, 404, 401])
        expect(wrong.body).toMatchObject({ code: 'invalid_signature' })
        expect(unknown.body).toMatchObject({ code: 'unknown_fulfillment' })
        expect(await stored(orderId)).toEqual(before)
      })

      it('refuses an event naming a fulfilment that is not Boxtal\'s, and writes nothing', async () => {
        const { order } = await placeBoxtalOrder(shop)
        const { data: { shipping_options: [manual] } } = await api.get('/admin/shipping-options?provider_id=manual_manual&limit=1', shop.admin)
        const { data: { stores: [store] } } = await api.get('/admin/stores', shop.admin)
        await api.post(`/admin/orders/${order.id}/fulfillments`, {
          items: order.items.map(item => ({ id: item.id, quantity: 1 })),
          location_id: store.default_location_id,
          shipping_option_id: manual.id,
        }, shop.admin)
        const before = await stored(order.id)

        const body = JSON.stringify({ id: 'evt-manual', type: 'DOCUMENT_CREATED', shippingOrderId: 'STANDIN00000001', shipmentExternalId: before[0]!.id, payload: { documents: [] } })
        const refused = await postRaw(body, signed(body))

        expect(refused).toMatchObject({ status: 404, body: { code: 'not_a_boxtal_fulfillment' } })
        expect(await stored(order.id)).toEqual(before)
      })

      it('changes nothing when the same event is delivered twice', async () => {
        const { orderId, boxtalOrderId } = await aBookedLabel()
        const first = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })
        const afterFirst = await stored(orderId)

        const replay = await boxtal.standIn().replayEvent(first.eventId)

        expect(replay).toMatchObject({ status: 200, body: { received: true, outcome: 'duplicate' } })
        expect(await stored(orderId)).toEqual(afterFirst)
      })

      it('sets aside an event naming another Boxtal order, and one for a cancelled label, and shows them', async () => {
        const first = await aBookedLabel()
        const second = await aBookedLabel()

        // An event that names the first fulfilment with the second's Boxtal order.
        const body = JSON.stringify({ id: 'evt-mismatch', type: 'DOCUMENT_CREATED', shippingOrderId: second.boxtalOrderId, shipmentExternalId: first.fulfillmentId, payload: { documents: [{ type: 'LABEL', format: 'PDF_A4' }] } })
        const mismatch = await postRaw(body, signed(body))

        expect(mismatch).toMatchObject({ status: 200, body: { outcome: 'set_aside' } })
        const shown = await view(first.orderId)
        expect(shown).toMatchObject({
          state: 'booked',
          boxtal_order_id: first.boxtalOrderId,
          documents: null,
          set_aside: [{ reason: 'boxtal_order_mismatch', event_id: 'evt-mismatch', event_type: 'DOCUMENT_CREATED', boxtal_order_id: second.boxtalOrderId }],
        })

        await api.post(routes(second.orderId).cancel(second.fulfillmentId), {}, shop.admin)
        const late = await boxtal.standIn().sendEvent({ shippingOrderId: second.boxtalOrderId, callbackUrl: hooks })
        expect(late).toMatchObject({ status: 200, body: { outcome: 'set_aside' } })
        expect(await view(second.orderId)).toMatchObject({ state: 'cancelled', documents: null, set_aside: [{ reason: 'fulfillment_cancelled', event_id: late.eventId }] })
      })

      it('records an event type it does not know as a no-op', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()

        const delivery = await boxtal.standIn().sendEvent({ type: 'SOMETHING_NEW', shippingOrderId: boxtalOrderId, callbackUrl: hooks, payload: { anything: true } })

        expect(delivery).toMatchObject({ status: 200, body: { received: true, outcome: 'ignored' } })
        const [native] = await stored(orderId)
        expect(native!.data).toMatchObject({ state: 'booked', event_ids: [delivery.eventId], events: [{ id: delivery.eventId, type: 'SOMETHING_NEW', outcome: 'ignored' }] })
        expect(native!.data.documents).toBeUndefined()
        expect((await view(orderId)).id).toBe(fulfillmentId)
      })

      it('does not lose an event that arrives before the purchase call has returned', async () => {
        const { order } = await placeBoxtalOrder(shop)
        // Boxtal creates the order at once and answers 3 s later.
        boxtal.standIn().script('POST', ORDERS, { kind: 'delay', ms: 3000 })
        const shipping = answer(api.post(routes(order.id).ship, {}, shop.admin))
        const created = await eventually(async () => boxtal.standIn().orders()[0], value => !!value)
        expect((await view(order.id)).state).toBe('submitting')

        // Boxtal's event while the purchase holds the order: a quick
        // retryable refusal, then Boxtal's redeliveries.
        const first = await boxtal.standIn().sendEvent({ shippingOrderId: created!.id, callbackUrl: hooks, retryDelaysMs: [1000, 1000, 1000, 1000, 1000] })
        expect(first).toMatchObject({ status: 503, body: { code: 'busy' } })
        expect(first.ms).toBeLessThan(2000)
        expect((await view(order.id)).documents).toBeNull()

        expect((await shipping).data.fulfillment.state).toBe('booked')
        const applied = await eventually(() => view(order.id), fulfillment => !!fulfillment.documents?.label_ready)
        expect(applied).toMatchObject({ state: 'booked', boxtal_order_id: created!.id, documents: { label_ready: true, source: 'event' } })
        const deliveries = boxtal.standIn().deliveries().filter(delivery => delivery.eventId === first.eventId)
        expect(deliveries[deliveries.length - 1]).toMatchObject({ status: 200, body: { outcome: 'applied' } })
        expect(posts()).toHaveLength(1)
      })

      it('takes a signed event for an unknown purchase as its order id, reads it back after answering, and books it', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await anUnknownPurchase()
        boxtal.standIn().script('GET', `${ORDERS}/${boxtalOrderId}`, { kind: 'delay', ms: 3000 })

        // Boxtal is slow to answer the read-back: the webhook does not wait for it.
        const delivery = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })

        expect(delivery).toMatchObject({ status: 200, body: { received: true, outcome: 'pending_refresh' } })
        expect(delivery.ms).toBeLessThan(2000)
        // The binding is written first, the documents read after it: wait for the read-back's end.
        const resolved = await eventually(() => view(orderId), fulfillment => fulfillment.state === 'booked' && fulfillment.refresh?.pending === false)
        expect(resolved).toMatchObject({ id: fulfillmentId, boxtal_order_id: boxtalOrderId, documents: { label_ready: true, source: 'refresh' }, refresh: { pending: false } })
        const [native] = await stored(orderId)
        expect(native!.data.resolution).toMatchObject({ by: 'refresh', boxtal_order_id: boxtalOrderId, state: 'booked', checks: expect.arrayContaining(['exists_at_boxtal', 'bound_to_no_other_fulfillment', 'named_by_signed_event']) })
        // Removed: written as null, since the Fulfillment Module merges data.
        expect(native!.data.boxtal_order_id_hint).toBeNull()
        expect(posts()).toHaveLength(1)
      })
    })

    describe('the label download', () => {
      it('is refused without an admin session', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()
        await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })

        for (const request of [api.get(routes(orderId).label(fulfillmentId)), api.post(routes(orderId).fetch(fulfillmentId), {})])
          expect((await answer(request)).status).toBe(401)
        expect(boxtal.standIn().calls({ path: DOCUMENTS })).toEqual([])
      })

      it('streams the PDF from a link asked from Boxtal each time, never cacheable, without credentials to the document host', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()
        await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })
        boxtal.standIn().clearCalls()

        for (let i = 0; i < 2; i++) {
          const response = await api.get(routes(orderId).label(fulfillmentId), { ...shop.admin, responseType: 'arraybuffer' } as never) as unknown as { status: number, headers: Record<string, string>, data: ArrayBuffer }
          expect(response.status).toBe(200)
          expect(response.headers['content-type']).toBe('application/pdf')
          expect(response.headers['content-disposition']).toBe(`attachment; filename="boxtal-label-${fulfillmentId}.pdf"`)
          expect(response.headers['cache-control']).toBe('private, no-store')
          expect(Buffer.from(response.data).subarray(0, 5).toString('latin1')).toBe('%PDF-')
        }
        expect(boxtal.standIn().calls({ path: DOCUMENTS })).toHaveLength(2)
        const fetched = boxtal.standIn().calls({ path: LABEL_LINK })
        expect(fetched.map(call => [call.status, call.authorization])).toEqual([[200, false], [200, false]])
      })

      it('answers why there is no PDF: no label yet, no booked label, another order', async () => {
        const { orderId, fulfillmentId } = await aBookedLabel()
        const other = await placeBoxtalOrder(shop)

        expect(await answer(api.get(routes(orderId).label(fulfillmentId), shop.admin))).toMatchObject({ status: 404, data: { code: 'label_not_ready' } })
        expect(await answer(api.get(routes(other.order.id).label(fulfillmentId), shop.admin))).toMatchObject({ status: 404, data: { code: 'fulfillment_not_in_order' } })
        const unknown = await anUnknownPurchase()
        expect(await answer(api.get(routes(unknown.orderId).label(unknown.fulfillmentId), shop.admin))).toMatchObject({ status: 409, data: { code: 'label_not_available' } })
      })

      it('follows only approved hosts and refuses what is not a PDF, naming what failed without the link', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()
        await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })
        const link = `/shipping-label/${boxtalOrderId}_bordereau_1.pdf`

        boxtal.standIn().script('GET', link, { kind: 'redirect', location: 'https://not-boxtal.example/label.pdf?Signature=leaked' })
        const redirected = await answer(api.get(routes(orderId).label(fulfillmentId), shop.admin))
        boxtal.standIn().script('GET', link, { kind: 'redirect', location: 'https://document.boxtal.build:70000/label.pdf?Signature=leaked' })
        const malformed = await answer(api.get(routes(orderId).label(fulfillmentId), shop.admin))
        boxtal.standIn().script('GET', link, { kind: 'raw', contentType: 'text/html', body: '<html>Sign in</html>' })
        const notPdf = await answer(api.get(routes(orderId).label(fulfillmentId), shop.admin))
        boxtal.standIn().script('GET', link, { kind: 'oversized', bytes: 11 * 1024 * 1024 })
        const oversized = await answer(api.get(routes(orderId).label(fulfillmentId), shop.admin))

        expect(redirected).toMatchObject({ status: 502, data: { code: 'label_fetch_host_not_allowed' } })
        expect(malformed).toMatchObject({ status: 502, data: { code: 'label_fetch_invalid_link' } })
        expect(notPdf).toMatchObject({ status: 502, data: { code: 'label_fetch_not_pdf' } })
        expect(oversized).toMatchObject({ status: 502, data: { code: 'label_fetch_too_large' } })
        for (const refused of [redirected, malformed, notPdf, oversized])
          expect(JSON.stringify(refused.data)).not.toMatch(/Signature|shipping-label|leaked/)
      })

      it('keeps the signed link out of the order data the admin and the storefront read', async () => {
        const { orderId, boxtalOrderId } = await aBookedLabel()
        await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })
        await api.get(routes(orderId).read, shop.admin)

        const { data: adminOrder } = await api.get(`/admin/orders/${orderId}?fields=*fulfillments,*fulfillments.labels`, shop.admin)
        const storeOrder = await answer(api.get(`/store/orders/${orderId}?fields=*fulfillments`, shop.storefront))
        for (const body of [adminOrder, storeOrder.data])
          expect(JSON.stringify(body)).not.toMatch(/Signature=|shipping-label|Expires=/)
      })
    })

    describe('"fetch again" and the scheduled job', () => {
      it('"fetch again" reads the order and its documents back when the event was lost, and never buys', async () => {
        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()
        boxtal.standIn().readyDocuments(boxtalOrderId)
        const before = posts().length

        const { data } = await api.post(routes(orderId).fetch(fulfillmentId), {}, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'booked', documents: { label_ready: true, source: 'refresh' }, actions: ['download_label', 'fetch', 'cancel'] })
        expect(boxtal.standIn().calls({ path: ONE_ORDER }).map(call => call.method)).toEqual(['GET'])
        expect(boxtal.standIn().calls({ path: DOCUMENTS })).toHaveLength(1)
        expect(posts()).toHaveLength(before)
      })

      it('"fetch again" resolves a purchase whose answer could not be saved from the order id the answer held, with the resolve checks', async () => {
        const { order } = await placeBoxtalOrder(shop)
        boxtal.standIn().script('POST', ORDERS, { kind: 'unsavable' })
        const { data: shipped } = await api.post(routes(order.id).ship, {}, shop.admin)
        expect(shipped.fulfillment).toMatchObject({ state: 'unknown', actions: ['fetch', 'resolve'] })
        const created = boxtal.standIn().orders()[0]!

        const { data } = await api.post(routes(order.id).fetch(shipped.fulfillment.id), {}, shop.admin)

        expect(data.fulfillment).toMatchObject({ state: 'booked', boxtal_order_id: created.id, boxtal_order_id_hint: null, documents: { label_ready: false } })
        const [native] = await stored(order.id)
        expect(native!.data.resolution).toMatchObject({ by: 'refresh', checks: expect.arrayContaining(['exists_at_boxtal', 'named_by_purchase_answer']) })
        expect(posts()).toHaveLength(1)
      })

      it('"fetch again" answers nothing to fetch for a prepared fulfilment, and Boxtal\'s failure with a retry scheduled', async () => {
        const { order, homeOptionId } = await placeBoxtalOrder(shop)
        const { data: { stores: [store] } } = await api.get('/admin/stores', shop.admin)
        await api.post(`/admin/orders/${order.id}/fulfillments`, { items: order.items.map(item => ({ id: item.id, quantity: 1 })), location_id: store.default_location_id, shipping_option_id: homeOptionId }, shop.admin)
        const prepared = await view(order.id)
        expect(await answer(api.post(routes(order.id).fetch(prepared.id), {}, shop.admin))).toMatchObject({ status: 409, data: { code: 'nothing_to_fetch' } })

        const { orderId, fulfillmentId, boxtalOrderId } = await aBookedLabel()
        boxtal.standIn().script('GET', `${ORDERS}/${boxtalOrderId}`, { kind: 'status', status: 503 })
        const failed = await answer(api.post(routes(orderId).fetch(fulfillmentId), {}, shop.admin))
        expect(failed).toMatchObject({ status: 502, data: { code: 'boxtal_unreachable' } })
        expect(await view(orderId)).toMatchObject({ refresh: { attempts: 1, last_error: 'boxtal_error', next_attempt_at: expect.any(String) } })
        expect(posts()).toHaveLength(1)
      })

      it('the job reads back the fulfilments still waiting, backs off, and never sends a purchase', async () => {
        const ready = await aBookedLabel()
        const notYet = await aBookedLabel()
        const done = await aBookedLabel()
        await boxtal.standIn().sendEvent({ shippingOrderId: done.boxtalOrderId, callbackUrl: hooks })
        boxtal.standIn().readyDocuments(ready.boxtalOrderId)
        const purchases = posts().length
        const container = getContainer()

        const first = await refreshWaitingLabels(container)

        expect(first).toMatchObject({ due: 2, done: 1, waiting: 1, failed: 0, rate_limited: false })
        expect(first.scanned).toBeGreaterThanOrEqual(3)
        expect((await view(ready.orderId)).documents).toMatchObject({ label_ready: true, source: 'refresh' })
        const waiting = await view(notYet.orderId)
        expect(waiting).toMatchObject({ documents: { label_ready: false }, refresh: { pending: false, attempts: 1 } })
        // The label already known ready was not read again.
        expect(boxtal.standIn().calls({ path: `${ORDERS}/${done.boxtalOrderId}/shipping-document` })).toEqual([])

        // Not due yet: nothing is read.
        const calls = boxtal.standIn().calls().length
        expect(await refreshWaitingLabels(container)).toMatchObject({ due: 0 })
        expect(boxtal.standIn().calls()).toHaveLength(calls)

        // Due again later, and Boxtal asks to slow down: the run stops there.
        boxtal.standIn().script('GET', `${ORDERS}/${notYet.boxtalOrderId}`, { kind: 'status', status: 429 })
        const later = new Date(Date.parse(waiting.refresh.next_attempt_at) + 1000)
        expect(await refreshWaitingLabels(container, { now: later })).toMatchObject({ due: 1, failed: 1, rate_limited: true })
        expect(await view(notYet.orderId)).toMatchObject({ refresh: { attempts: 2, last_error: 'rate_limited' } })

        expect(posts()).toHaveLength(purchases)
      })

      it('the job resolves an unknown purchase a signed event named when the read-back after the event failed', async () => {
        const { orderId, boxtalOrderId } = await anUnknownPurchase()
        boxtal.standIn().script('GET', `${ORDERS}/${boxtalOrderId}`, { kind: 'status', status: 503 })

        const delivery = await boxtal.standIn().sendEvent({ shippingOrderId: boxtalOrderId, callbackUrl: hooks })
        expect(delivery.body).toMatchObject({ outcome: 'pending_refresh' })
        const pending = await eventually(() => view(orderId), fulfillment => fulfillment.refresh?.attempts === 1)
        expect(pending).toMatchObject({ state: 'unknown', boxtal_order_id_hint: boxtalOrderId, refresh: { pending: true, last_error: 'boxtal_error' }, actions: ['fetch', 'resolve'] })

        const summary = await refreshWaitingLabels(getContainer(), { now: new Date(Date.parse(pending.refresh.next_attempt_at) + 1000) })

        expect(summary).toMatchObject({ due: 1, done: 1 })
        expect(await view(orderId)).toMatchObject({ state: 'booked', boxtal_order_id: boxtalOrderId, documents: { label_ready: true }, refresh: { pending: false } })
        expect(posts()).toHaveLength(1)
      })
    })
  },
})
