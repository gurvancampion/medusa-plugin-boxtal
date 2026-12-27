// The stand-in and the client together, on the built output (`pnpm build`
// first). Loopback only.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { BoxtalApiError, BoxtalClient, BoxtalTransportError } = require('../.medusa/server/src/boxtal/index.js')
const { standInParcelPointCode, standInStreetIndex, startBoxtalStandIn } = require('../.medusa/server/src/stand-in/index.js')

const CREDENTIALS = { accessKey: 'made-up-access-key', secretKey: 'made-up-secret-key' }

describe('the Boxtal stand-in', () => {
  let standIn
  let client

  before(async () => {
    standIn = await startBoxtalStandIn(CREDENTIALS)
    client = new BoxtalClient({ apiUrl: standIn.url, ...CREDENTIALS })
  })
  beforeEach(() => standIn.reset())
  after(() => standIn.close())

  it('listens on loopback on a free port', () => {
    assert.match(standIn.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.ok(standIn.port > 0)
  })

  it('refuses a request with wrong credentials, and records it', async () => {
    const stranger = new BoxtalClient({ apiUrl: standIn.url, accessKey: 'wrong', secretKey: 'wrong' })

    const error = await stranger.getShippingOrder('X').catch(error => error)
    assert.ok(error instanceof BoxtalApiError)
    assert.equal(error.status, 401)
    assert.equal(error.body, undefined)
    assert.deepEqual(standIn.calls().map(call => [
      call.method,
      call.path,
      call.authenticated,
      call.status,
    ]), [
      [
        'GET',
        '/shipping/v3.1/shipping-order/X',
        false,
        401,
      ],
    ])
  })

  it('creates, reads and cancels a shipping order with Basic credentials, recording every call with its body', async () => {
    const order = {
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: { externalId: 'ful_1' },
    }

    const created = await client.createShippingOrder(order)
    assert.equal(created.status, 200)
    assert.equal(created.content.status, 'PENDING')
    const read = await client.getShippingOrder(created.content.id)
    assert.deepEqual(read.content, created.content)
    const cancelled = await client.cancelShippingOrder(created.content.id)
    assert.equal(cancelled.content.status, 'CANCELLED')
    const secondCancel = await client.cancelShippingOrder(created.content.id).catch(error => error)
    assert.equal(secondCancel.status, 422)
    assert.equal(secondCancel.body.errors[0].code, 'InvalidRequestException')
    assert.deepEqual((await client.getShippingDocuments(created.content.id)).content, [])
    // No tracking until the carrier announces the parcel: 200 with empty content.
    assert.deepEqual((await client.getTracking(created.content.id)).content, [])
    const missingTracking = await client.getTracking('DOESNOTEXIST').catch(error => error)
    assert.equal(missingTracking.status, 422)
    assert.equal(missingTracking.body.errors[0].code, 'ShippingOrderNotFoundException')

    assert.deepEqual(standIn.calls({ method: 'POST' }).map(call => call.body), [order])
    assert.equal(standIn.calls({ path: /^\/shipping\/v3\.1\/shipping-order/ }).length, 7)
    assert.ok(standIn.calls().every(call => call.authenticated))
    assert.deepEqual(standIn.calls().map(call => call.status), [200, 200, 200, 422, 200, 200, 422])
  })

  it('answers 422 with Boxtal\'s error shape for missing fields, `country` instead of `countryIsoCode`, and unlisted or withdrawn pickup points', async () => {
    const error = await client.createShippingOrder({ shipment: {} }).catch(error => error)

    assert.equal(error.status, 422)
    assert.deepEqual(error.body.errors, [
      {
        code: 'ValidationException',
        parameters: [
          {
            code: 'ValidationException.AtLeastOneExists',
            field: 'shippingOfferCode',
            message: 'missing value',
            value: null,
            parameters: ['shippingOfferCode', 'shippingOfferId'],
          },
        ],
      },
    ])

    // `location.country` without `location.countryIsoCode` is refused 422, as in Boxtal's test environment.
    const badCountry = await client.createShippingOrder({
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: {
        externalId: 'ful_country',
        fromAddress: {
          location: {
            street: '1 rue A',
            city: 'Paris',
            postalCode: '75001',
            country: 'FR',
          },
        },
        toAddress: {
          location: {
            street: '2 rue B',
            city: 'Paris',
            postalCode: '75002',
            country: 'FR',
          },
        },
      },
    }).catch(error => error)
    assert.equal(badCountry.status, 422)
    assert.deepEqual(badCountry.body.errors[0].parameters.map(p => [p.code, p.field]), [
      ['ValidationException.NotBlank', 'shipment.fromAddress.location.countryIsoCode'],
      ['ValidationException.NotBlank', 'shipment.toAddress.location.countryIsoCode'],
    ])

    // Never-listed pickup point code (`999999`) is refused directly without withdrawing it first.
    const neverListed = await client.createShippingOrder({
      shippingOfferCode: 'MONR-CpourToi',
      shipment: { externalId: 'ful_unlisted', pickupPointCode: '999999' },
    }).catch(error => error)
    assert.equal(neverListed.status, 422)
    assert.equal(neverListed.body.errors[0].code, 'RequestValidationException')
    assert.equal(neverListed.body.errors[0].parameters[0].code, 'ValidationException.PickupPointCode')

    // A generated stand-in point books cleanly, and is refused once withdrawn.
    const generated = await client.createShippingOrder({
      shippingOfferCode: 'MONR-CpourToi',
      shipment: { externalId: 'ful_listed', pickupPointCode: 'FR7500101' },
    })
    assert.equal(generated.status, 200)
    standIn.withdrawParcelPoint('FR7500101')
    const afterWithdraw = await client.createShippingOrder({
      shippingOfferCode: 'MONR-CpourToi',
      shipment: { externalId: 'ful_withdrawn', pickupPointCode: 'FR7500101' },
    }).catch(error => error)
    assert.equal(afterWithdraw.status, 422)
    assert.equal(afterWithdraw.body.errors[0].code, 'RequestValidationException')
    assert.equal(afterWithdraw.body.errors[0].parameters[0].code, 'ValidationException.PickupPointCode')
  })

  it('refuses a point under an offer that is no pickup offer, a malformed one included, without stopping', async () => {
    for (const shippingOfferCode of [
      'constructor',
      'toString',
      '__proto__',
      'MONR-DomicileFrance',
    ]) {
      const refused = await client.createShippingOrder({
        shippingOfferCode,
        shipment: { externalId: `ful_${shippingOfferCode}`, pickupPointCode: 'FR7500101' },
      }).catch(error => error)
      assert.equal(refused.status, 422, shippingOfferCode)
      assert.equal(refused.body.errors[0].parameters[0].code, 'ValidationException.PickupPointCode')
      const search = await client.searchParcelPoints({
        shippingOfferCode,
        operationType: 'ARRIVAL',
        countryIsoCode: 'FR',
        postalCode: '75001',
      }).catch(error => error)
      assert.equal(search.status, 400, shippingOfferCode)
    }
    const still = await client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToi',
      operationType: 'ARRIVAL',
      countryIsoCode: 'FR',
      postalCode: '75001',
    })
    assert.equal(still.content.length, 8)
  })

  it('searches from the street: the same points at their places, the one next door first, and nothing changed for a street it does not know', async () => {
    const search = street => client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToi',
      operationType: 'ARRIVAL',
      countryIsoCode: 'FR',
      postalCode: '75001',
      ...(street
        ? { street }
        : {}),
    })
    const [plain, near, far, unknown] = await Promise.all([
      undefined,
      '10 rue Imaginaire',
      '200 rue Imaginaire',
      '12 rue Introuvable',
    ].map(search))
    const places = answer => Object.fromEntries(answer.content.map(entry => [entry.parcelPoint.code, entry.parcelPoint.location]))
    assert.deepEqual(places(near), places(plain))
    assert.deepEqual(places(far), places(plain))
    assert.equal(near.content[0].parcelPoint.code, standInParcelPointCode('FR', '75001', standInStreetIndex('10 rue Imaginaire')))
    assert.equal(far.content[0].parcelPoint.code, standInParcelPointCode('FR', '75001', standInStreetIndex('200  RUE Imaginaire')))
    assert.notEqual(near.content[0].parcelPoint.code, far.content[0].parcelPoint.code)
    assert.deepEqual(unknown.content, plain.content)
  })

  it('lists no point for an all-zero postcode however it is written, so that it never lists one it would refuse', async () => {
    for (const [countryIsoCode, postalCode, shippingOfferCode] of [
      ['PL', '00-000', 'MONR-CpourToiEurope'],
      ['NL', '0000 AA', 'MONR-CpourToiEurope'],
      ['FR', '00000', 'CHRP-Chrono2ShopDirect'],
    ]) {
      const found = await client.searchParcelPoints({
        shippingOfferCode,
        operationType: 'ARRIVAL',
        countryIsoCode,
        postalCode,
      })
      assert.deepEqual(found.content, [], `${countryIsoCode} ${postalCode}`)
    }
  })

  it('serves Chronopost and Colissimo points with codes of their own, interleaved with Mondial Relay\'s, bookable under their own offer only', async () => {
    const search = shippingOfferCode => client.searchParcelPoints({
      shippingOfferCode,
      operationType: 'ARRIVAL',
      countryIsoCode: 'BE',
      postalCode: '1000',
    })
    const [monr, chrp, pofr] = await Promise.all(['MONR-CpourToiEurope', 'CHRP-Chrono2ShopEurope', 'POFR-ColissimoPickupStationInternational'].map(search))
    assert.deepEqual([monr, chrp, pofr].map(answer => answer.content[0].parcelPoint.compatibleNetworks[0]), ['MONR_NETWORK', 'CHRP_SHOP_ONLY_NETWORK', 'POFR_NETWORK'])
    const codes = [monr, chrp, pofr].flatMap(answer => answer.content.map(entry => entry.parcelPoint.code))
    assert.equal(new Set(codes).size, 24)
    assert.equal(chrp.content[0].parcelPoint.code, standInParcelPointCode('BE', '1000', 0, '', 'CHRP_SHOP_ONLY_NETWORK'))
    const distances = [monr, chrp, pofr].map(answer => answer.content[0].distanceFromSearchLocation)
    assert.ok(distances[0] < distances[1] && distances[1] < distances[2] && distances[2] < monr.content[1].distanceFromSearchLocation)
    const chronoPoint = chrp.content[0].parcelPoint.code
    const booked = await client.createShippingOrder({
      shippingOfferCode: 'CHRP-Chrono2ShopEurope',
      shipment: { externalId: 'ful_chrp', pickupPointCode: chronoPoint },
    })
    assert.equal(booked.status, 200)
    const crossed = await client.createShippingOrder({
      shippingOfferCode: 'MONR-CpourToiEurope',
      shipment: { externalId: 'ful_crossed', pickupPointCode: chronoPoint },
    }).catch(error => error)
    assert.equal(crossed.status, 422)
    const luxembourg = await client.searchParcelPoints({
      shippingOfferCode: 'CHRP-Chrono2ShopEurope',
      operationType: 'ARRIVAL',
      countryIsoCode: 'LU',
      postalCode: '1009',
    })
    assert.deepEqual(luxembourg.content, [])
  })

  it('matches the shapes of Boxtal\'s parcel-point search, empty `00000`, 400 validation errors, and EU country availability', async () => {
    const paris = await client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToi',
      operationType: 'ARRIVAL',
      countryIsoCode: 'FR',
      postalCode: '75001',
    })
    assert.equal(paris.content.length, 8)
    const first = paris.content[0].parcelPoint
    assert.equal(typeof first.location.position.latitude, 'number')
    assert.equal(typeof first.location.position.longitude, 'number')
    assert.equal(first.location.number, undefined)
    assert.match(first.location.street, /^\d+ /)

    // Known-empty bogus postcode `00000` returns an empty list, not synthetic points.
    const empty = await client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToi',
      operationType: 'ARRIVAL',
      countryIsoCode: 'FR',
      postalCode: '00000',
    })
    assert.deepEqual(empty.content, [])

    // EU country availability for MONR-CpourToiEurope: IT and PL return points, AT returns none.
    const itPoints = await client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToiEurope',
      operationType: 'ARRIVAL',
      countryIsoCode: 'IT',
      postalCode: '20121',
    })
    const plPoints = await client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToiEurope',
      operationType: 'ARRIVAL',
      countryIsoCode: 'PL',
      postalCode: '00-001',
    })
    const atPoints = await client.searchParcelPoints({
      shippingOfferCode: 'MONR-CpourToiEurope',
      operationType: 'ARRIVAL',
      countryIsoCode: 'AT',
      postalCode: '1010',
    })
    assert.equal(itPoints.content.length, 8)
    assert.equal(plPoints.content.length, 8)
    assert.deepEqual(atPoints.content, [])

    // Invalid offer and missing countryIsoCode answer 400 ValidationException.
    const badOffer = await client.searchParcelPoints({
      shippingOfferCode: 'NOPE-Bad',
      operationType: 'ARRIVAL',
      countryIsoCode: 'FR',
      postalCode: '75001',
    }).catch(error => error)
    assert.equal(badOffer.status, 400)
    assert.equal(badOffer.body.errors[0].parameters[0].code, 'ValidationException.ValidShippingOfferCode')

    const missingCountry = await client.request('GET', '/shipping/v3.2/parcel-point-by-shipping-offer', {
      query: { shippingOfferCode: 'MONR-CpourToi', operationType: 'ARRIVAL', postalCode: '75001' },
    }).catch(error => error)
    assert.equal(missingCountry.status, 400)
    assert.equal(missingCountry.body.errors[0].parameters[0].field, 'countryIsoCode')
  })

  it('issues a Bearer token for Basic credentials and accepts it', async () => {
    const token = await client.request('POST', '/iam/account-app/token')
    assert.equal(token.tokenType, 'Bearer')

    const response = await fetch(`${standIn.url}/shipping/v3.1/shipping-order/unknown`, {
      headers: { authorization: `Bearer ${token.accessToken}` },
    })
    assert.equal(response.status, 422)
  })

  it('lists and forgets its recorded calls over HTTP, for a stand-in started from the CLI', async () => {
    await client.getShippingOrder('X').catch(() => {})

    const listed = await (await fetch(`${standIn.url}/__stand-in/calls`)).json()
    assert.equal(listed.calls.length, 1)
    await fetch(`${standIn.url}/__stand-in/calls`, { method: 'DELETE' })
    assert.deepEqual(standIn.calls(), [])
  })

  describe('scripted failures', () => {
    const ORDER = {
      shippingOfferCode: 'MONR-DomicileFrance',
      shipment: { externalId: 'ful_1' },
    }
    const PATH = '/shipping/v3.1/shipping-order'
    let quick

    before(() => {
      quick = new BoxtalClient({ apiUrl: standIn.url, ...CREDENTIALS, timeoutMs: 300 })
    })

    it('hangs past the client\'s time limit, with the order created behind the lost answer', async () => {
      standIn.script('POST', PATH, { kind: 'hang' })

      const error = await quick.createShippingOrder(ORDER).catch(error => error)

      assert.ok(error instanceof BoxtalTransportError)
      assert.equal(error.kind, 'timeout')
      assert.deepEqual(standIn.orders().map(order => [order.externalId, order.status]), [
        ['ful_1', 'PENDING'],
      ])
      assert.equal(standIn.calls()[0].status, null)
      assert.equal(standIn.calls()[0].scripted, 'hang')
    })

    it('drops the connection', async () => {
      standIn.script('POST', PATH, { kind: 'drop', create: false })

      const error = await quick.createShippingOrder(ORDER).catch(error => error)

      assert.equal(error.kind, 'connection_lost')
      assert.deepEqual(standIn.orders(), [])
    })

    it('answers a scripted status with Boxtal\'s error shape, a malformed 200, and a late answer, one request each', async () => {
      standIn.script('POST', PATH, { kind: 'status', status: 422 })
      standIn.script('POST', PATH, { kind: 'malformed' })
      standIn.script('POST', PATH, { kind: 'delay', ms: 100 })

      const refused = await client.createShippingOrder(ORDER).catch(error => error)
      assert.equal(refused.status, 422)
      assert.equal(refused.body.errors[0].code, 'ValidationException')
      assert.deepEqual(standIn.orders(), [])

      const malformed = await client.createShippingOrder(ORDER)
      assert.equal(malformed.content.id, undefined)

      const started = Date.now()
      const late = await client.createShippingOrder(ORDER)
      assert.ok(Date.now() - started >= 90)
      assert.equal(late.content.status, 'PENDING')

      const normal = await client.createShippingOrder(ORDER)
      assert.equal(normal.content.status, 'PENDING')
      assert.deepEqual(standIn.calls({ method: 'POST' }).map(call => [call.status, call.scripted]), [
        [422, 'status'],
        [200, 'malformed'],
        [200, 'delay'],
        [200, undefined],
      ])
    })

    it('answers an order whose shipment id Postgres cannot store', async () => {
      standIn.script('POST', PATH, { kind: 'unsavable' })

      const answer = await client.createShippingOrder(ORDER)

      assert.ok(answer.content.shipmentId.endsWith('\u0000'))
    })

    it('takes scripts and lists orders over HTTP, for a stand-in started from the CLI', async () => {
      const scripted = await fetch(`${standIn.url}/__stand-in/script`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'DELETE',
          pathPattern: '^/shipping/v3\\.1/shipping-order/[^/]+$',
          behaviour: { kind: 'status', status: 400 },
        }),
      })
      assert.equal(scripted.status, 201)
      const { content } = await client.createShippingOrder(ORDER)

      const refused = await client.cancelShippingOrder(content.id).catch(error => error)

      assert.equal(refused.status, 400)
      const { orders } = await (await fetch(`${standIn.url}/__stand-in/orders`)).json()
      assert.deepEqual(orders.map(order => [order.id, order.externalId, order.status]), [
        [content.id, 'ful_1', 'PENDING'],
      ])
    })

    it('narrows a script to requests carrying given query parameters, such as one carrier\'s point search', async () => {
      const search = code => client.searchParcelPoints({
        shippingOfferCode: code,
        operationType: 'ARRIVAL',
        countryIsoCode: 'FR',
        postalCode: '69003',
      })
      const POINTS = '/shipping/v3.2/parcel-point-by-shipping-offer'
      standIn.script('GET', POINTS, { kind: 'status', status: 500 }, {
        query: { shippingOfferCode: 'MONR-CpourToi' },
      })
      const scripted = await fetch(`${standIn.url}/__stand-in/script`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'GET',
          path: POINTS,
          behaviour: { kind: 'status', status: 422 },
          query: { shippingOfferCode: 'POFR-ColissimoPickupStation' },
        }),
      })
      assert.equal(scripted.status, 201)
      const refusedQuery = await fetch(`${standIn.url}/__stand-in/script`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'GET',
          path: POINTS,
          behaviour: { kind: 'status', status: 500 },
          query: { shippingOfferCode: 7 },
        }),
      })
      assert.equal(refusedQuery.status, 400)

      assert.equal((await search('CHRP-Chrono2ShopDirect')).content.length, 8)
      assert.equal((await search('POFR-ColissimoPickupStation').catch(error => error)).status, 422)
      assert.equal((await search('MONR-CpourToi').catch(error => error)).status, 500)
      assert.equal((await search('MONR-CpourToi')).content.length, 8)
      assert.deepEqual(standIn.calls({ path: POINTS }).map(call => [call.query.shippingOfferCode[0], call.status, call.scripted]), [
        ['CHRP-Chrono2ShopDirect', 200, undefined],
        ['POFR-ColissimoPickupStation', 422, 'status'],
        ['MONR-CpourToi', 500, 'status'],
        ['MONR-CpourToi', 200, undefined],
      ])
    })

    it('drops the scripts not consumed yet over HTTP', async () => {
      standIn.script('POST', PATH, { kind: 'status', status: 503 })

      const dropped = await fetch(`${standIn.url}/__stand-in/script`, { method: 'DELETE' })
      const { content } = await client.createShippingOrder(ORDER)

      assert.equal(dropped.status, 204)
      assert.ok(content.id)
    })

    it('reports a request that could not be sent as not sent', async () => {
      const closed = await startBoxtalStandIn(CREDENTIALS)
      await closed.close()
      const error = await new BoxtalClient({ apiUrl: closed.url, ...CREDENTIALS }).getShippingOrder('X').catch(error => error)
      assert.ok(error instanceof BoxtalTransportError)
      assert.equal(error.kind, 'not_sent')
    })

    const failed = (code, syscall) => Object.assign(new Error(code), { code, syscall })
    const both = (...errors) => Object.assign(new AggregateError(errors, 'several addresses'), { code: errors[0].code })
    for (const [name, cause, kind] of [
      ['a host unreachable at the connection', failed('EHOSTUNREACH', 'connect'), 'not_sent'],
      ['a network unreachable at the connection', failed('ENETUNREACH', 'connect'), 'not_sent'],
      ['an unknown host', failed('ENOTFOUND', 'getaddrinfo'), 'not_sent'],
      ['a refusal on each address of the host', both(failed('ECONNREFUSED', 'connect'), failed('ENETUNREACH', 'connect')), 'not_sent'],
      ['a host that became unreachable while the answer was read', failed('EHOSTUNREACH', 'read'), 'connection_lost'],
      ['a network that became unreachable while the request was written', failed('ENETUNREACH', 'write'), 'connection_lost'],
      ['an error that does not say what failed', failed('EHOSTUNREACH'), 'connection_lost'],
      ['several errors, one of an open connection', both(failed('ECONNREFUSED', 'connect'), failed('EHOSTUNREACH', 'read')), 'connection_lost'],
    ]) {
      it(`reports ${name} as ${kind}`, async () => {
        const fetch = () => Promise.reject(new TypeError('fetch failed', { cause }))
        const error = await new BoxtalClient({ apiUrl: 'http://127.0.0.1:9', ...CREDENTIALS, fetch }).createShippingOrder({}).catch(error => error)
        assert.ok(error instanceof BoxtalTransportError)
        assert.equal(error.kind, kind)
      })
    }
  })
})
