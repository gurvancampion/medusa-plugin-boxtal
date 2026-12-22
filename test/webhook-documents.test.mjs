// The webhook signature and event reading, the document mapping and fetch,
// the read-back schedule, and the stand-in's documents and events: on the
// built output (`pnpm build` first). Loopback only.
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { after, before, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const {
  afterRefresh,
  BoxtalClient,
  BoxtalDocumentError,
  checkDocumentLink,
  fetchDocumentPdf,
  labelDownloadPath,
  mergeDocuments,
  parseBoxtalEvent,
  pickLabel,
  readerOf,
  readShippingDocuments,
  refreshDelayMs,
  requestRefresh,
  signatureDigest,
  signBoxtalPayload,
  verifyBoxtalSignature,
} = require('../.medusa/server/src/boxtal/index.js')
const { default: BoxtalModuleService } = require('../.medusa/server/src/modules/boxtal/service.js')
const { startBoxtalStandIn } = require('../.medusa/server/src/stand-in/index.js')

const SECRET = 'made-up-webhook-secret'
const BODY = Buffer.from('{"id":"evt-1","type":"DOCUMENT_CREATED","shippingOrderId":"SO1","shipmentExternalId":"ful_1"}')

describe('the webhook signature', () => {
  const digest = createHmac('sha256', SECRET).update(BODY).digest()

  it('accepts the HMAC-SHA256 of the exact bytes as hex, either case, or base64, with or without sha256=', () => {
    for (const header of [
      digest.toString('hex'),
      digest.toString('hex').toUpperCase(),
      digest.toString('base64'),
      digest.toString('base64url'),
      `sha256=${digest.toString('hex')}`,
    ])
      assert.equal(verifyBoxtalSignature(BODY, header, SECRET), true, header)
    assert.equal(signBoxtalPayload(BODY, SECRET), digest.toString('hex'))
  })

  it('refuses another secret, other bytes, a truncated or missing header', () => {
    assert.equal(verifyBoxtalSignature(BODY, signBoxtalPayload(BODY, 'another'), SECRET), false)
    assert.equal(verifyBoxtalSignature(Buffer.concat([
      BODY,
      Buffer.from(' '),
    ]), digest.toString('hex'), SECRET), false)
    assert.equal(verifyBoxtalSignature(BODY, digest.toString('hex').slice(0, 63), SECRET), false)
    assert.equal(verifyBoxtalSignature(BODY, undefined, SECRET), false)
    assert.equal(verifyBoxtalSignature(BODY, ['a', 'b'], SECRET), false)
    assert.equal(verifyBoxtalSignature(BODY, digest.toString('hex'), ''), false)
    assert.equal(signatureDigest('not a digest'), undefined)
  })
})

describe('reading an event', () => {
  it('reads Boxtal\'s documented shape, payload.documents, and the older top-level documents', () => {
    const documented = parseBoxtalEvent(Buffer.from(JSON.stringify({
      status: 200,
      timestamp: '2026-12-18T10:00:00Z',
      id: 'evt-1',
      type: 'DOCUMENT_CREATED',
      shippingOrderId: 'SO1',
      shipmentExternalId: 'ful_1',
      payload: {
        documents: [
          { url: 'https://document.boxtal.com/x.pdf?Signature=s', type: 'LABEL', format: 'PDF_A4' },
        ],
      },
    })))
    assert.deepEqual(documented.documents, [
      { url: 'https://document.boxtal.com/x.pdf?Signature=s', type: 'LABEL', format: 'PDF_A4' },
    ])
    assert.equal(documented.timestamp, '2026-12-18T10:00:00Z')
    const older = parseBoxtalEvent(Buffer.from(JSON.stringify({
      id: 'e',
      type: 'DOCUMENT_CREATED',
      shippingOrderId: 'S',
      shipmentExternalId: 'f',
      documents: [
        { type: 'LABEL' },
      ],
    })))
    assert.deepEqual(older.documents, [
      { type: 'LABEL' },
    ])
    const unknownType = parseBoxtalEvent(Buffer.from(JSON.stringify({
      id: 'e',
      type: 'SOMETHING_NEW',
      shippingOrderId: 'S',
      shipmentExternalId: 'f',
    })))
    assert.equal(unknownType.type, 'SOMETHING_NEW')
  })

  it('refuses a body that is not an event, naming the field', () => {
    assert.throws(() => parseBoxtalEvent(Buffer.from('not json')), /not JSON/)
    assert.throws(() => parseBoxtalEvent(Buffer.from('[]')), /not a JSON object/)
    assert.throws(() => parseBoxtalEvent(Buffer.from('{"id":"e","type":"DOCUMENT_CREATED","shippingOrderId":"S"}')), /shipmentExternalId/)
    assert.throws(() => parseBoxtalEvent(Buffer.from('{"id":"e","type":"lower","shippingOrderId":"S","shipmentExternalId":"f"}')), /type/)
    assert.throws(() => parseBoxtalEvent(Buffer.from('{"id":"e","type":"DOCUMENT_CREATED","shippingOrderId":"S","shipmentExternalId":"f","payload":{"documents":{}}}')), /documents is not a list/)
  })
})

describe('the documents', () => {
  const label = { url: 'https://document.boxtal.com/l.pdf', type: 'LABEL', format: 'PDF_10x15' }
  const a4 = { url: 'https://document.boxtal.com/a.pdf', type: 'LABEL', format: 'PDF_A4' }
  const voucher = { url: 'https://document.boxtal.com/v.pdf', type: 'VOUCHER', format: 'PDF_A4' }

  it('reads the list from content (the example) or documents (the schema), and picks the label in the preferred format', () => {
    assert.deepEqual(readShippingDocuments({
      status: 200,
      content: [voucher, label],
    }), [voucher, label])
    assert.deepEqual(readShippingDocuments({
      status: 200,
      documents: [label],
    }), [label])
    assert.deepEqual(readShippingDocuments({
      status: 200,
      content: [
        { type: 'LABEL' },
      ],
    }), [])
    assert.deepEqual(readShippingDocuments(undefined), [])
    assert.equal(pickLabel([voucher, label, a4], 'PDF_A4'), a4)
    assert.equal(pickLabel([voucher, label]), label)
    assert.equal(pickLabel([voucher]), undefined)
  })

  it('records what Boxtal said without the links, and never makes a ready label unready', () => {
    const first = mergeDocuments(undefined, [voucher], 'refresh', '2026-12-18T10:00:00.000Z')
    assert.deepEqual(first, {
      label_ready: false,
      types: ['VOUCHER'],
      updated_at: '2026-12-18T10:00:00.000Z',
      source: 'refresh',
    })
    const ready = mergeDocuments(first, [label], 'event', '2026-12-18T11:00:00.000Z')
    assert.deepEqual(ready, {
      label_ready: true,
      label_format: 'PDF_10x15',
      types: ['VOUCHER', 'LABEL'],
      ready_at: '2026-12-18T11:00:00.000Z',
      updated_at: '2026-12-18T11:00:00.000Z',
      source: 'event',
    })
    const replayed = mergeDocuments(ready, [], 'refresh', '2026-12-18T12:00:00.000Z')
    assert.equal(replayed.label_ready, true)
    assert.equal(replayed.ready_at, '2026-12-18T11:00:00.000Z')
    assert.ok(!JSON.stringify(replayed).includes('https://'))
  })

  it('names a stable admin download path', () => {
    assert.equal(labelDownloadPath('order_1', 'ful_1'), '/admin/boxtal/orders/order_1/fulfillments/ful_1/label')
  })
})

describe('the read-back schedule', () => {
  it('backs off from five minutes to six hours, and clears once done', () => {
    assert.equal(refreshDelayMs(1), 5 * 60_000)
    assert.equal(refreshDelayMs(2), 10 * 60_000)
    assert.equal(refreshDelayMs(20), 6 * 60 * 60_000)
    const now = new Date('2026-12-18T10:00:00.000Z')
    const requested = requestRefresh(undefined, 'event_on_unresolved_purchase', now.toISOString())
    assert.deepEqual(requested, {
      pending: true,
      reasons: ['event_on_unresolved_purchase'],
      requested_at: now.toISOString(),
      attempts: 0,
      next_attempt_at: now.toISOString(),
    })
    const failed = afterRefresh(requested, { done: false, error: 'rate_limited' }, now)
    assert.equal(failed.pending, true)
    assert.equal(failed.attempts, 1)
    assert.equal(failed.next_attempt_at, '2026-12-18T10:05:00.000Z')
    assert.equal(failed.last_error, 'rate_limited')
    assert.deepEqual(afterRefresh(failed, { done: true }, now), {
      pending: false,
      attempts: 0,
      last_attempt_at: now.toISOString(),
    })
    assert.equal(afterRefresh(undefined, { done: false }, now).pending, false)
  })
})

describe('the document fetch', () => {
  const CREDENTIALS = { accessKey: 'made-up-access-key', secretKey: 'made-up-secret-key' }
  let standIn
  let client
  const approved = {
    allowedHosts: ['document.boxtal.com'],
    timeoutMs: 2000,
  }
  /** The policy of an API that is the stand-in: set once it listens. */
  let loopback

  before(async () => {
    standIn = await startBoxtalStandIn({
      ...CREDENTIALS,
      webhook: { secret: SECRET },
    })
    client = new BoxtalClient({ apiUrl: standIn.url, ...CREDENTIALS })
    loopback = { ...approved, onlyOrigin: standIn.url }
  })
  beforeEach(() => standIn.reset())
  after(() => standIn.close())

  async function anOrderWithALabel() {
    const { content } = await client.createShippingOrder({
      shippingOfferCode: 'MONR-DomicileFrance',
      labelType: 'PDF_A4',
      shipment: { externalId: 'ful_1' },
    })
    standIn.readyDocuments(content.id)
    const [document] = readShippingDocuments(await client.getShippingDocuments(content.id))
    return { id: content.id, document }
  }

  it('accepts only HTTPS to an approved host, or the stand-in\'s own origin alone when the API is the stand-in', () => {
    assert.equal(checkDocumentLink('https://document.boxtal.com/x.pdf', approved).host, 'document.boxtal.com')
    assert.equal(checkDocumentLink(`${standIn.url}/x.pdf`, loopback).origin, standIn.url)
    assert.equal(checkDocumentLink('https://a.example.com/x.pdf', {
      ...approved,
      allowedHosts: ['*.example.com'],
    }).host, 'a.example.com')
    for (const [link, policy] of [
      ['http://document.boxtal.com/x.pdf', approved],
      ['https://evil.example/x.pdf', approved],
      ['https://document.boxtal.com/x.pdf', loopback],
      ['http://127.0.0.1:1/x.pdf', loopback],
      [
        standIn.url.replace('127.0.0.1', 'localhost'),
        loopback,
      ],
      [
        'https://example.com/x.pdf',
        {
          ...approved,
          allowedHosts: ['*.example.com'],
        },
      ],
      [
        'http://127.0.0.1:1/x.pdf',
        approved,
      ],
      ['file:///etc/passwd', loopback],
    ]) {
      assert.throws(() => checkDocumentLink(link, policy), error => error instanceof BoxtalDocumentError && error.reason === 'host_not_allowed', link)
    }
    assert.throws(() => checkDocumentLink('https://user:pass@document.boxtal.com/x.pdf', approved), error => error.reason === 'invalid_link')
    assert.throws(() => checkDocumentLink(`${standIn.url.replace('http://', 'http://user:pass@')}/x.pdf`, loopback), error => error.reason === 'invalid_link')
  })

  it('never leaves the stand-in, whatever the documents or a redirect name, when the API is the stand-in', async () => {
    // The module's own policy, as the label download uses it; `fetch` is a stub, so no host is resolved.
    const module = new BoxtalModuleService({}, { ...CREDENTIALS, webhookSecret: SECRET, apiUrl: 'http://127.0.0.1:4010' })
    for (const elsewhere of [
      'https://document.boxtal.com/label.pdf',
      'https://document.boxtal.build/label.pdf',
      'http://127.0.0.1:4011/label.pdf',
      'http://localhost:4010/label.pdf',
    ]) {
      const asked = []
      const fakeFetch = async (url) => {
        asked.push(String(url))
        return url.host === '127.0.0.1:4010'
          ? new Response(null, {
              status: 302,
              headers: { location: elsewhere },
            })
          : new Response('%PDF-1.4')
      }
      const policy = {
        ...module.documentPolicy(),
        fetch: fakeFetch,
      }
      await assert.rejects(fetchDocumentPdf('http://127.0.0.1:4010/label.pdf', policy), error => error.reason === 'host_not_allowed', elsewhere)
      await assert.rejects(fetchDocumentPdf(elsewhere, policy), error => error.reason === 'host_not_allowed', elsewhere)
      assert.deepEqual(asked, ['http://127.0.0.1:4010/label.pdf'])
    }
  })

  it('follows a redirect between Boxtal\'s approved hosts only, never to loopback, when the API is Boxtal\'s', async () => {
    const module = new BoxtalModuleService({}, { ...CREDENTIALS, webhookSecret: SECRET, apiUrl: 'https://api.boxtal.build' })
    const from = location => async url => url.host === 'document.boxtal.build'
      ? new Response(null, {
          status: 302,
          headers: { location },
        })
      : new Response('%PDF-1.4')
    const get = location => fetchDocumentPdf('https://document.boxtal.build/label.pdf', {
      ...module.documentPolicy(),
      fetch: from(location),
    })

    assert.equal((await get('https://document.boxtal.com/label.pdf')).toString(), '%PDF-1.4')
    for (const location of ['https://evil.example/label.pdf', 'http://127.0.0.1:4010/label.pdf'])
      await assert.rejects(get(location), error => error.reason === 'host_not_allowed', location)
  })

  it('has no documents before they are ready, then a signed link that serves a PDF without credentials', async () => {
    const { content } = await client.createShippingOrder({
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: { externalId: 'ful_1' },
    })
    assert.deepEqual(readShippingDocuments(await client.getShippingDocuments(content.id)), [])
    standIn.readyDocuments(content.id)
    const beforeSeconds = Math.floor(Date.now() / 1000)
    const [document] = readShippingDocuments(await client.getShippingDocuments(content.id))
    assert.match(document.url, /\/shipping-label\/STANDIN\d+_bordereau_1\.pdf\?Expires=\d+&Signature=[\w-]+&Key-Pair-Id=STANDIN$/)
    const expires1 = Number(new URL(document.url).searchParams.get('Expires'))
    const ttl = expires1 - beforeSeconds
    assert.ok(ttl >= 31 * 86_400 - 2 && ttl <= 31 * 86_400 + 2, `expected 31-day TTL, got ${ttl}`)

    await new Promise(resolve => setTimeout(resolve, 1100))
    const [renewed] = readShippingDocuments(await client.getShippingDocuments(content.id))
    const expires2 = Number(new URL(renewed.url).searchParams.get('Expires'))
    assert.ok(expires2 > expires1, `expected renewed Expires (${expires2}) > first (${expires1})`)
    assert.notEqual(new URL(renewed.url).searchParams.get('Signature'), new URL(document.url).searchParams.get('Signature'))

    const pdf = await fetchDocumentPdf(document.url, loopback)
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-')
    assert.match(pdf.toString('latin1'), /%%EOF\n$/)
    const [fetched] = standIn.calls({ path: /^\/shipping-label\// })
    assert.equal(fetched.authorization, false)
    assert.deepEqual(fetched.query.Signature, ['<redacted>'])

    const tampered = new URL(document.url)
    tampered.searchParams.set('Signature', 'forged')
    await assert.rejects(fetchDocumentPdf(tampered.toString(), loopback), error => error.reason === 'http_status' && error.status === 403)
  })

  it('refuses a redirect to a host that is not approved, too many redirects, a body that is not a PDF, and an oversized one', async () => {
    const { document } = await anOrderWithALabel()
    const path = new URL(document.url).pathname

    standIn.script('GET', path, { kind: 'redirect', location: 'https://evil.example/label.pdf' })
    await assert.rejects(fetchDocumentPdf(document.url, loopback), error => error.reason === 'host_not_allowed' && !error.message.includes('Signature'))

    for (let i = 0; i < 4; i++)
      standIn.script('GET', path, { kind: 'redirect', location: document.url })
    await assert.rejects(fetchDocumentPdf(document.url, loopback), error => error.reason === 'too_many_redirects')
    standIn.reset()

    const again = await anOrderWithALabel()
    const againPath = new URL(again.document.url).pathname
    standIn.script('GET', againPath, { kind: 'redirect', location: again.document.url })
    assert.equal((await fetchDocumentPdf(again.document.url, loopback)).subarray(0, 5).toString(), '%PDF-')

    standIn.script('GET', againPath, { kind: 'raw', contentType: 'text/html', body: '<html>login</html>' })
    await assert.rejects(fetchDocumentPdf(again.document.url, loopback), error => error.reason === 'not_pdf')

    standIn.script('GET', againPath, { kind: 'oversized', bytes: 2048 })
    await assert.rejects(fetchDocumentPdf(again.document.url, { ...loopback, maxBytes: 1024 }), error => error.reason === 'too_large')
  })

  it('refuses a redirect to a location that is not a URL without letting the signed location out in any error field', async () => {
    const SIGNED = 'Signature=SECRET-SIGNATURE&Key-Pair-Id=KEY'
    const policy = {
      allowedHosts: ['document.boxtal.com'],
      timeoutMs: 1000,
    }
    for (const location of [
      `https://document.boxtal.com:70000/label.pdf?${SIGNED}`,
      `http://[::1/label.pdf?${SIGNED}`,
      `https://exa mple.com/label.pdf?${SIGNED}`,
    ]) {
      const fakeFetch = async () => new Response(null, {
        status: 302,
        headers: { location },
      })
      let caught
      try {
        await fetchDocumentPdf(`https://document.boxtal.com/label.pdf?${SIGNED}`, { ...policy, fetch: fakeFetch })
      }
      catch (error) {
        caught = error
      }
      assert.equal(caught?.name, 'BoxtalDocumentError', location)
      assert.equal(caught.reason, 'invalid_link')
      // Nothing of the error, its cause or its own fields carries the signature.
      const everything = JSON.stringify({
        message: caught.message,
        stack: caught.stack,
        cause: String(caught.cause ?? ''),
        fields: { ...caught },
      })
      assert.ok(!everything.includes('SECRET-SIGNATURE'), `the error carries the signed location: ${location}`)
    }
  })

  it('gives read-backs a reader with read methods only', () => {
    const reader = readerOf(client)
    assert.deepEqual(Object.keys(reader).sort(), ['getShippingDocuments', 'getShippingOrder', 'getTracking'])
    assert.equal(reader.createShippingOrder, undefined)
    assert.equal(reader.cancelShippingOrder, undefined)
    assert.ok(Object.isFrozen(reader))
  })
})

describe('the stand-in\'s events', () => {
  const CREDENTIALS = { accessKey: 'made-up-access-key', secretKey: 'made-up-secret-key' }
  let standIn
  let client
  let receiver
  let callbackUrl
  let received = []
  let answers = []

  before(async () => {
    receiver = createServer((request, response) => {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        received.push({
          body: Buffer.concat(chunks),
          signature: request.headers['x-bxt-signature'],
        })
        response.writeHead(answers.shift() ?? 200).end('{}')
      })
    })
    await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve))
    callbackUrl = `http://127.0.0.1:${receiver.address().port}/hooks/boxtal`
    standIn = await startBoxtalStandIn({
      ...CREDENTIALS,
      webhook: { secret: SECRET },
    })
    client = new BoxtalClient({ apiUrl: standIn.url, ...CREDENTIALS })
  })
  beforeEach(() => {
    standIn.reset()
    received = []
    answers = []
  })
  after(async () => {
    await standIn.close()
    await new Promise(resolve => receiver.close(resolve))
  })

  it('sends a signed DOCUMENT_CREATED event with the order\'s documents, and the same bytes again on replay', async () => {
    const { content } = await client.createShippingOrder({
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: { externalId: 'ful_9' },
    })
    const delivery = await standIn.sendEvent({ shippingOrderId: content.id, callbackUrl })

    assert.equal(delivery.status, 200)
    const [{ body, signature }] = received
    assert.equal(verifyBoxtalSignature(body, signature, SECRET), true)
    const event = parseBoxtalEvent(body)
    assert.deepEqual({ ...event, documents: undefined, timestamp: undefined }, {
      id: delivery.eventId,
      type: 'DOCUMENT_CREATED',
      shippingOrderId: content.id,
      shipmentExternalId: 'ful_9',
      documents: undefined,
      timestamp: undefined,
    })
    assert.equal(event.documents[0].type, 'LABEL')
    assert.equal(readShippingDocuments(await client.getShippingDocuments(content.id)).length, 1)

    await standIn.replayEvent(delivery.eventId)
    assert.deepEqual(received[1].body, body)
    assert.equal(received[1].signature, signature)
  })

  it('signs with another secret or not at all when asked, and redelivers after a non-2xx answer', async () => {
    const { content } = await client.createShippingOrder({
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: { externalId: 'ful_9' },
    })
    await standIn.sendEvent({ shippingOrderId: content.id, callbackUrl, signature: 'wrong' })
    await standIn.sendEvent({ shippingOrderId: content.id, callbackUrl, signature: 'none' })
    assert.equal(verifyBoxtalSignature(received[0].body, received[0].signature, SECRET), false)
    assert.equal(received[1].signature, undefined)

    answers = [503, 503]
    const first = await standIn.sendEvent({
      shippingOrderId: content.id,
      callbackUrl,
      retryDelaysMs: [20, 20, 20],
    })
    assert.equal(first.status, 503)
    const deadline = Date.now() + 2000
    while (standIn.deliveries().filter(delivery => delivery.eventId === first.eventId).length < 3 && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(standIn.deliveries().filter(delivery => delivery.eventId === first.eventId).map(delivery => [delivery.attempt, delivery.status]), [
      [1, 503],
      [2, 503],
      [3, 200],
    ])
  })

  it('holds subscriptions like Boxtal\'s API and sends to the active ones', async () => {
    const created = await client.request('POST', '/shipping/v3.1/subscription', {
      body: { eventType: 'DOCUMENT_CREATED', callbackUrl, webhookSecret: 'subscription-secret' },
    })
    assert.equal(typeof created.content.id, 'number')
    assert.equal(created.content.status, 'ACTIVE')
    assert.equal((await client.request('GET', '/shipping/v3.1/subscription')).content.length, 1)
    const candidateSecret = 'candidate-secret-must-not-echo'
    const putWithSecret = await client.request('PUT', `/shipping/v3.1/subscription/${created.content.id}`, {
      body: { eventType: 'DOCUMENT_CREATED', callbackUrl, webhookSecret: candidateSecret },
    }).catch(error => error)
    assert.equal(putWithSecret.status, 422)
    assert.equal(putWithSecret.body.errors[0].parameters[0].field, 'webhookSecret')
    assert.equal(putWithSecret.body.errors[0].parameters[0].value, null)
    assert.ok(!JSON.stringify(putWithSecret.body).includes(candidateSecret))
    const putMissing = await client.request('PUT', '/shipping/v3.1/subscription/999999', {
      body: { eventType: 'DOCUMENT_CREATED', callbackUrl },
    }).catch(error => error)
    assert.equal(putMissing.status, 422)
    assert.equal(putMissing.body.errors[0].code, 'SubscriptionNotFoundException')
    const putOk = await client.request('PUT', `/shipping/v3.1/subscription/${created.content.id}`, {
      body: { eventType: 'DOCUMENT_CREATED', callbackUrl },
    })
    assert.equal(putOk.status, 200)
    const refused = await client.request('POST', '/shipping/v3.1/subscription', {
      body: { eventType: 'OTHER', callbackUrl, webhookSecret: 's' },
    }).catch(error => error)
    assert.equal(refused.status, 422)

    const plain = await startBoxtalStandIn(CREDENTIALS)
    try {
      const plainClient = new BoxtalClient({ apiUrl: plain.url, ...CREDENTIALS })
      await plainClient.request('POST', '/shipping/v3.1/subscription', {
        body: { eventType: 'DOCUMENT_CREATED', callbackUrl, webhookSecret: 'subscription-secret' },
      })
      const { content } = await plainClient.createShippingOrder({
        shippingOfferCode: 'MONR-DomicileFrance',
        shipment: { externalId: 'ful_9' },
      })
      await plain.sendEvent({ shippingOrderId: content.id })
      assert.equal(verifyBoxtalSignature(received.at(-1).body, received.at(-1).signature, 'subscription-secret'), true)
    }
    finally {
      await plain.close()
    }
    await client.request('DELETE', `/shipping/v3.1/subscription/${created.content.id}`)
    assert.equal((await client.request('GET', '/shipping/v3.1/subscription')).content.length, 0)
    const missingDelete = await client.request('DELETE', `/shipping/v3.1/subscription/${created.content.id}`).catch(error => error)
    assert.equal(missingDelete.status, 422)
    assert.equal(missingDelete.body.errors[0].code, 'SubscriptionNotFoundException')
  })

  it('sends an event over its control route, for a stand-in started from the CLI', async () => {
    const { content } = await client.createShippingOrder({
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: { externalId: 'ful_9' },
    })
    const response = await fetch(`${standIn.url}/__stand-in/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shippingOrderId: content.id, callbackUrl }),
    })
    assert.equal(response.status, 200)
    const { delivery } = await response.json()
    assert.equal(delivery.status, 200)
    const replay = await fetch(`${standIn.url}/__stand-in/events/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventId: delivery.eventId }),
    })
    assert.equal(replay.status, 200)
    assert.equal((await (await fetch(`${standIn.url}/__stand-in/deliveries`)).json()).deliveries.length, 2)
    assert.equal((await fetch(`${standIn.url}/__stand-in/orders/${content.id}/documents`, { method: 'POST' })).status, 204)
  })
})
