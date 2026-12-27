// Pickup points: the normalisation of Boxtal's point search, the checks of a
// search, the address fingerprint, the cached and throttled search, and the
// completion hook's refusal of a stale point. On the built output (`pnpm
// build` first); no Medusa, no network beyond loopback.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const {
  BoxtalApiError,
  BoxtalPickupPointError,
  BoxtalPickupPoints,
  BoxtalTransportError,
  checkPickupSearch,
  DEFAULT_CATALOGUE,
  deliveryAddressFingerprint,
  normaliseParcelPoints,
  pickupMatchesAddress,
  pickupSearchFor,
  readPickupMethodData,
  validateBoxtalPluginOptions,
} = require('../.medusa/server/src/boxtal/index.js')
const { standInParcelPoints, standInParcelPointCode, standInStreetIndex } = require('../.medusa/server/src/stand-in/index.js')
const { validateCartForBoxtal, boxtalShippingOptionsContext } = require('../.medusa/server/src/workflows/hooks/handlers.js')

const PICKUP = {
  code: 'MONR-CpourToi',
  deliveryType: 'pickup_point',
  network: 'MONR_NETWORK',
  carrier: 'Mondial Relay',
  service: 'Points Relais',
}
const HOME = {
  code: 'MONR-DomicileFrance',
  deliveryType: 'home',
  carrier: 'Mondial Relay',
  service: 'Domicile',
}

// Boxtal's `NearbyParcelPointV2`, in the shape of its OpenAPI document, with invented values: a numeric
// code, coordinates as strings, opening days by upper-case weekday.
function boxtalPoint(overrides = {}) {
  return {
    parcelPoint: {
      code: 10001,
      name: 'Relais imaginaire',
      location: {
        number: '12',
        street: 'rue Imaginaire',
        city: 'Paris',
        postalCode: '75001',
        countryIsoCode: 'FR',
        position: { latitude: '48.85', longitude: '2.35' },
      },
      openingDays: {
        MONDAY: [
          { openingTime: '08:00', closingTime: '12:00' },
          { openingTime: '14:00:00', closingTime: '18:00:00' },
        ],
        SUNDAY: [],
      },
      compatibleNetworks: ['MONR_NETWORK'],
      ...overrides.parcelPoint,
    },
    distanceFromSearchLocation: 450,
    ...overrides.nearby,
  }
}

describe('the normalisation of Boxtal\'s point search', () => {
  it('keeps what a buyer and a label need, in the shape the plugin stores', () => {
    const [point] = normaliseParcelPoints({
      status: 200,
      content: [
        boxtalPoint(),
      ],
    }, { network: 'MONR_NETWORK', countryCode: 'fr' })
    assert.deepEqual(point, {
      code: '10001',
      name: 'Relais imaginaire',
      network: 'MONR_NETWORK',
      address: {
        street: '12 rue Imaginaire',
        city: 'Paris',
        postal_code: '75001',
        country_code: 'fr',
      },
      latitude: 48.85,
      longitude: 2.35,
      opening_hours: [
        {
          day: 'monday',
          periods: [
            { opens: '08:00', closes: '12:00' },
            { opens: '14:00', closes: '18:00' },
          ],
        },
        { day: 'tuesday', periods: [] },
        { day: 'wednesday', periods: [] },
        { day: 'thursday', periods: [] },
        { day: 'friday', periods: [] },
        { day: 'saturday', periods: [] },
        { day: 'sunday', periods: [] },
      ],
      distance_m: 450,
    })
  })

  it('drops points of another network or country, without a code or address, repeated, and sorts nearest first', () => {
    const points = normaliseParcelPoints({
      content: [
        boxtalPoint({
          parcelPoint: { code: 'FAR' },
          nearby: { distanceFromSearchLocation: 900 },
        }),
        boxtalPoint({
          parcelPoint: {
            code: 'UPS',
            compatibleNetworks: ['UPSE_NETWORK'],
          },
        }),
        boxtalPoint({
          parcelPoint: {
            code: 'BE',
            location: { street: 'x', city: 'Bruxelles', countryIsoCode: 'BE' },
          },
        }),
        boxtalPoint({
          parcelPoint: { code: '' },
        }),
        boxtalPoint({
          parcelPoint: { code: 'bad code!' },
        }),
        boxtalPoint({
          parcelPoint: {
            code: 'NOSTREET',
            location: { city: 'Paris', countryIsoCode: 'FR' },
          },
        }),
        boxtalPoint({
          parcelPoint: { code: 'NEAR' },
          nearby: { distanceFromSearchLocation: 10 },
        }),
        boxtalPoint({
          parcelPoint: { code: 'NEAR' },
          nearby: { distanceFromSearchLocation: 20 },
        }),
        boxtalPoint({
          parcelPoint: {
            code: 'ANY',
            compatibleNetworks: undefined,
            location: {
              street: 'y',
              city: 'Paris',
              countryIsoCode: 'FR',
              position: { latitude: 'north', longitude: '2' },
            },
          },
          nearby: { distanceFromSearchLocation: undefined },
        }),
        null,
      ],
    }, { network: 'MONR_NETWORK', countryCode: 'fr' })
    assert.deepEqual(points.map(point => point.code), ['NEAR', 'FAR', 'ANY'])
    assert.equal(points[2].latitude, null)
    assert.equal(points[2].longitude, null)
    assert.equal(points[2].distance_m, null)
    assert.deepEqual(normaliseParcelPoints({ content: 'nope' }, { network: 'MONR_NETWORK', countryCode: 'fr' }), [])
    assert.equal(normaliseParcelPoints({
      content: Array.from({ length: 30 }, (_, index) => boxtalPoint({
        parcelPoint: { code: `P${index}` },
      })),
    }, { network: 'MONR_NETWORK', countryCode: 'fr', max: 5 }).length, 5)
  })
})

describe('a search', () => {
  it('needs a country and a postcode or a city of plausible shape', () => {
    assert.deepEqual(checkPickupSearch({ country_code: 'FR', postal_code: ' 75001 ', city: '  Paris  ' }), { country_code: 'fr', postal_code: '75001', city: 'Paris' })
    assert.deepEqual(checkPickupSearch({ country_code: 'be', city: 'Liège' }), { country_code: 'be', city: 'Liège' })
    for (const input of [
      {},
      { country_code: 'FRA', postal_code: '1' },
      { country_code: 'fr' },
      { country_code: 'fr', postal_code: '<script>' },
      {
        country_code: 'fr',
        city: 'x'.repeat(90),
      },
    ]) {
      assert.throws(() => checkPickupSearch(input), error => error instanceof BoxtalPickupPointError && error.code === 'invalid_search' && error.status === 400, JSON.stringify(input))
    }
  })
})

it('searches a city whose name starts with an apostrophe', () => {
  for (const city of ['\'s-Hertogenbosch', '’s-Gravenhage', '‘s-Gravenhage'])
    assert.equal(checkPickupSearch({ country_code: 'nl', city }).city, city)
  assert.throws(() => checkPickupSearch({ country_code: 'nl', city: '\'' }), error => error.code === 'invalid_search')
})

describe('the street of a search', () => {
  const address = {
    address_1: ' 12  rue Imaginaire ',
    postal_code: '75004',
    city: 'Paris',
    country_code: 'fr',
  }

  it('is tidied, never refused, and does not stand for a postcode or a city', () => {
    assert.equal(checkPickupSearch({ country_code: 'fr', street: ' 12 bis,\n rue "X" / <b> ', postal_code: '75004' }).street, '12 bis, rue "X" / <b>')
    assert.equal(checkPickupSearch({
      country_code: 'fr',
      street: 'x'.repeat(500),
      postal_code: '75004',
    }).street.length, 160)
    assert.deepEqual(checkPickupSearch({ country_code: 'fr', street: '  ', postal_code: '75004' }), { country_code: 'fr', postal_code: '75004' })
    assert.throws(() => checkPickupSearch({ country_code: 'fr', street: '12 rue Imaginaire' }), error => error.code === 'invalid_search')
  })

  it('is the delivery address\'s when no place is named, and a street named alone is in its town', () => {
    const own = {
      country_code: 'fr',
      street: '12 rue Imaginaire',
      postal_code: '75004',
      city: 'Paris',
    }
    assert.deepEqual(pickupSearchFor({}, address), { search: own, streetOnly: false })
    assert.deepEqual(pickupSearchFor({ street: '2 rue du Modèle' }, address), {
      search: { ...own, street: '2 rue du Modèle' },
      streetOnly: true,
    })
    // A place named without a street: none is added.
    assert.deepEqual(pickupSearchFor({ postal_code: '75004', city: 'Paris' }, address).search, { country_code: 'fr', postal_code: '75004', city: 'Paris' })
    assert.deepEqual(pickupSearchFor({ street: 'Place Fictive', city: 'Lyon' }, address).search, { country_code: 'fr', street: 'Place Fictive', city: 'Lyon' })
    assert.deepEqual(pickupSearchFor({}, { ...address, address_1: null }).search, { country_code: 'fr', postal_code: '75004', city: 'Paris' })
  })
})

describe('the delivery address fingerprint', () => {
  const address = {
    address_1: '1 rue Imaginaire',
    postal_code: '75001',
    city: 'Paris',
    country_code: 'fr',
  }

  it('covers the street, postcode, city and country, without case or extra spaces', () => {
    assert.match(deliveryAddressFingerprint(address), /^sha256:[0-9a-f]{64}$/)
    assert.equal(deliveryAddressFingerprint(address), deliveryAddressFingerprint({
      ...address,
      address_1: ' 1  RUE  imaginaire ',
      city: 'PARIS',
      country_code: 'FR',
      first_name: 'Other',
      phone: '1',
      address_2: 'B',
    }))
    for (const change of [
      { address_1: '2 rue Imaginaire' },
      { postal_code: '75002' },
      { city: 'Lyon' },
      { country_code: 'be' },
    ]) {
      assert.notEqual(deliveryAddressFingerprint({
        ...address,
        ...change,
      }), deliveryAddressFingerprint(address), JSON.stringify(change))
    }
  })

  it('tells whether a pickup method was made for an address', () => {
    const data = {
      offer_code: 'MONR-CpourToi',
      delivery_type: 'pickup_point',
      pickup_point: { code: 'P1' },
      search: { country_code: 'fr' },
      address_fingerprint: deliveryAddressFingerprint(address),
    }
    assert.ok(readPickupMethodData(data))
    assert.equal(readPickupMethodData({ ...data, pickup_point: undefined }), undefined)
    assert.equal(readPickupMethodData({ offer_code: 'X', delivery_type: 'home' }), undefined)
    assert.equal(pickupMatchesAddress(data, address), true)
    assert.equal(pickupMatchesAddress(data, { ...address, postal_code: '75004' }), false)
  })
})

describe('the cached, throttled search', () => {
  /** A reader answering the stand-in's points, counting calls; `fail` queues errors. */
  const reader = () => {
    const calls = []
    const failures = []
    return {
      calls,
      failures,
      searchParcelPoints: async (query) => {
        calls.push(query)
        const failure = failures.shift()
        if (failure)
          throw failure
        return {
          status: 200,
          content: standInParcelPoints({
            shippingOfferCode: query.shippingOfferCode,
            countryIsoCode: query.countryIsoCode,
            postalCode: query.postalCode,
            city: query.city,
            street: query.street,
          }),
        }
      },
    }
  }
  const search = { country_code: 'fr', postal_code: '75004' }

  it('asks Boxtal once per place within the cache time, and verifies a code without the cache', async () => {
    let now = 1_000_000
    const source = reader()
    const points = new BoxtalPickupPoints(source, { cacheTtlMs: 60_000 }, {
      now: () => now,
    })

    const first = await points.search({ offer: PICKUP, search, caller: 'cart_1' })
    const second = await points.search({
      offer: PICKUP,
      search: { ...search },
      caller: 'cart_2',
    })
    assert.equal(first.cached, false)
    assert.equal(second.cached, true)
    assert.equal(first.points.length, 8)
    assert.equal(first.points[0].code, standInParcelPointCode('FR', '75004', 0))
    assert.deepEqual(source.calls[0], {
      shippingOfferCode: 'MONR-CpourToi',
      operationType: 'ARRIVAL',
      countryIsoCode: 'FR',
      postalCode: '75004',
    })
    assert.equal(source.calls.length, 1)

    assert.equal((await points.find({ offer: PICKUP, search, code: first.points[3].code })).code, first.points[3].code)
    assert.equal(await points.find({ offer: PICKUP, search, code: 'NOPE' }), undefined)
    assert.equal(source.calls.length, 3)

    now += 61_000
    assert.equal((await points.search({ offer: PICKUP, search, caller: 'cart_1' })).cached, false)
    assert.equal(source.calls.length, 4)
  })

  it('shares one request between identical searches in flight', async () => {
    const source = reader()
    const points = new BoxtalPickupPoints(source)
    await Promise.all([
      points.search({ offer: PICKUP, search }),
      points.search({ offer: PICKUP, search }),
    ])
    assert.equal(source.calls.length, 1)
  })

  it('throttles each caller, and the whole shop', async () => {
    let now = 0
    const points = new BoxtalPickupPoints(reader(), { cacheTtlMs: 0, perCallerPerMinute: 2, globalPerMinute: 3 }, {
      now: () => now,
    })
    await points.search({ offer: PICKUP, search, caller: 'a' })
    now += 1000
    await points.search({ offer: PICKUP, search, caller: 'a' })
    await assert.rejects(points.search({ offer: PICKUP, search, caller: 'a' }), error => error.code === 'throttled' && error.status === 429 && error.retryAfterSeconds === 59)
    await points.search({ offer: PICKUP, search, caller: 'b' })
    await assert.rejects(points.search({ offer: PICKUP, search, caller: 'c' }), error => error.code === 'throttled' && error.status === 429)
    now += 60_000
    await points.search({ offer: PICKUP, search, caller: 'a' })
  })

  it('checks a point for a label purchase whatever the visitors\' searches used up, counting it, and for a buyer within the limits', async () => {
    let now = 0
    const source = reader()
    const points = new BoxtalPickupPoints(source, { cacheTtlMs: 0, globalPerMinute: 2 }, {
      now: () => now,
    })
    const check = {
      offer: PICKUP,
      search,
      code: standInParcelPointCode('FR', '75004', 0),
    }
    await points.search({ offer: PICKUP, search, caller: 'cart_1' })
    now = 30_000
    await points.search({ offer: PICKUP, search, caller: 'cart_2' })

    await assert.rejects(points.find(check), error => error.code === 'throttled')
    assert.equal((await points.find({ ...check, forPurchase: true })).code, check.code)
    assert.equal(source.calls.length, 3)
    // It counts: when the first search is a minute old, two requests are still in the minute.
    now = 60_000
    await assert.rejects(points.search({ offer: PICKUP, search, caller: 'cart_3' }), error => error.code === 'throttled' && error.retryAfterSeconds === 30)
    now = 90_000
    await points.search({ offer: PICKUP, search, caller: 'cart_3' })
  })

  it('checks a point for a label purchase while the searches wait after a refusal of Boxtal', async () => {
    const source = reader()
    const points = new BoxtalPickupPoints(source, { cacheTtlMs: 0 }, { now: () => 0 })
    const check = { offer: PICKUP, search, code: standInParcelPointCode('FR', '75004', 0) }
    source.failures.push(new BoxtalApiError('GET', '/x', 429, {}))
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.code === 'unavailable')

    await assert.rejects(points.find(check), error => error.code === 'unavailable')
    assert.equal((await points.find({ ...check, forPurchase: true })).code, check.code)
    // Boxtal's own refusal still stops the purchase.
    source.failures.push(new BoxtalApiError('GET', '/x', 429, {}))
    await assert.rejects(points.find({ ...check, forPurchase: true }), error => error.code === 'unavailable')
  })

  it('waits after Boxtal\'s 429, 5xx or an unreachable host, doubling the wait, and starts over after a success', async () => {
    let now = 0
    const source = reader()
    const warnings = []
    const points = new BoxtalPickupPoints(source, { cacheTtlMs: 0, backOffMs: 1000 }, {
      now: () => now,
      logger: {
        warn: message => warnings.push(message),
      },
    })

    source.failures.push(new BoxtalApiError('GET', '/x', 429, {}))
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.code === 'unavailable' && error.status === 503 && error.retryAfterSeconds === 1)
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.code === 'unavailable')
    assert.equal(source.calls.length, 1)

    now += 1000
    source.failures.push(new BoxtalApiError('GET', '/x', 502, {}))
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.retryAfterSeconds === 2)
    now += 2000
    source.failures.push(new BoxtalTransportError('GET', '/x', 'timeout'))
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.retryAfterSeconds === 4)
    // The check of a buyer's choice waits it out too.
    await assert.rejects(points.find({ offer: PICKUP, search, code: 'X' }), error => error.code === 'unavailable')
    now += 4000
    await points.search({ offer: PICKUP, search })
    source.failures.push(new BoxtalApiError('GET', '/x', 500, {}))
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.retryAfterSeconds === 1)
    assert.equal(warnings.length, 4)
  })

  describe('with a street', () => {
    const offers = ['MONR-CpourToi', 'CHRP-Chrono2ShopDirect'].map(code => DEFAULT_CATALOGUE.find(entry => entry.code === code))
    const at = street => ({ ...search, city: 'Paris', street })

    it('sends it as one line, orders the points from it, and keeps each street apart in the cache', async () => {
      const source = reader()
      const points = new BoxtalPickupPoints(source)
      const streets = ['10 rue Imaginaire', '200 rue Imaginaire']
      const firsts = []
      for (const street of streets) {
        const found = await points.searchOffers({
          offers,
          search: at(street),
        })
        assert.equal(found.streetFound, true)
        firsts.push(found.offers[0].points[0].code)
      }
      assert.deepEqual(firsts, streets.map(street => standInParcelPointCode('FR', '75004', standInStreetIndex(street))))
      assert.notEqual(firsts[0], firsts[1])
      assert.deepEqual(source.calls[0], {
        shippingOfferCode: 'MONR-CpourToi',
        operationType: 'ARRIVAL',
        countryIsoCode: 'FR',
        postalCode: '75004',
        city: 'Paris',
        street: '10 rue Imaginaire',
      })
      // Two offers per street, and one search without a street, shared by both.
      assert.equal(source.calls.length, 5)
      assert.equal(source.calls.filter(call => call.street === undefined).length, 1)

      const chosen = await points.find({
        offer: PICKUP,
        search: at(streets[1]),
        code: firsts[1],
      })
      assert.equal(chosen.code, firsts[1])
      assert.equal(source.calls.at(-1).street, streets[1])
    })

    it('says when Boxtal does not know it, and answers the points around the postcode', async () => {
      const points = new BoxtalPickupPoints(reader())
      const found = await points.searchOffers({
        offers,
        search: at('12 rue Introuvable'),
      })
      assert.equal(found.streetFound, false)
      const around = await points.searchOffers({
        offers,
        search: { ...search, city: 'Paris' },
      })
      assert.equal('streetFound' in around, false)
      assert.deepEqual(found.offers.map(result => result.points), around.offers.map(result => result.points))
    })

    it('tells it from whichever carrier answers points, at one more request per town, and says nothing when none does', async () => {
      const failed = status => new BoxtalApiError('GET', '/x', status, {})
      for (const first of [
        'no point',
        failed(500),
        failed(422),
      ]) {
        const source = reader()
        const answer = source.searchParcelPoints
        source.searchParcelPoints = async (query) => {
          const body = await answer(query)
          if (query.shippingOfferCode !== 'MONR-CpourToi')
            return body
          if (first instanceof Error)
            throw first
          return {
            status: 200,
            content: [],
          }
        }
        const points = new BoxtalPickupPoints(source)
        const found = async street => (await points.searchOffers({
          offers,
          search: at(street),
        })).streetFound
        assert.equal(await found('12 rue Introuvable'), false)
        assert.equal(await found('10 rue Imaginaire'), true)
        assert.equal(source.calls.filter(call => call.street === undefined).length, 1)
        assert.equal((await points.searchOffers({
          offers: offers.slice(0, 1),
          search: at('12 rue Introuvable'),
        })).streetFound, undefined)
      }
    })
  })

  describe('with several carriers', () => {
    const offer = code => DEFAULT_CATALOGUE.find(entry => entry.code === code)
    const MONR = offer('MONR-CpourToi')
    const CHRP = offer('CHRP-Chrono2ShopDirect')
    const POFR = offer('POFR-ColissimoPickupStation')
    /** A reader whose failures are queued per offer code. */
    const carriers = () => {
      const source = reader()
      const failing = new Map()
      const search = source.searchParcelPoints
      source.fail = (code, error) => failing.set(code, [
        ...failing.get(code) ?? [],
        error,
      ])
      source.searchParcelPoints = async (query) => {
        const failure = failing.get(query.shippingOfferCode)?.shift()
        if (failure) {
          source.calls.push(query)
          throw failure
        }
        return search(query)
      }
      return source
    }
    const byOffer = found => Object.fromEntries(found.offers.map(result => [
      result.offer.code,
      result.error ? result.error.code : result.points.length,
    ]))

    it('lets one carrier\'s 5xx or time-out wait for that carrier only: the next search still lists the others, and verifies their points', async () => {
      let now = 0
      const source = carriers()
      const points = new BoxtalPickupPoints(source, { cacheTtlMs: 0 }, {
        now: () => now,
      })

      // Cart 1 in Lyon: Mondial Relay answers 500, the two others 8 points each.
      source.fail('MONR-CpourToi', new BoxtalApiError('GET', '/x', 500, {}))
      const lyon = await points.searchOffers({
        offers: [MONR, CHRP, POFR],
        search: { country_code: 'fr', postal_code: '69003' },
        caller: 'cart_1',
      })
      assert.deepEqual(byOffer(lyon), { 'MONR-CpourToi': 'unavailable', 'CHRP-Chrono2ShopDirect': 8, 'POFR-ColissimoPickupStation': 8 })

      // Cart 2 in Bordeaux, a second later, inside Mondial Relay's 15 s wait:
      // Chronopost and Colissimo are asked and answer; Mondial Relay is not asked.
      now += 1000
      const before = source.calls.length
      const bordeaux = await points.searchOffers({
        offers: [MONR, CHRP, POFR],
        search: { country_code: 'fr', postal_code: '33000' },
        caller: 'cart_2',
      })
      assert.deepEqual(byOffer(bordeaux), { 'MONR-CpourToi': 'unavailable', 'CHRP-Chrono2ShopDirect': 8, 'POFR-ColissimoPickupStation': 8 })
      assert.equal(bordeaux.offers[0].error.retryAfterSeconds, 14)
      assert.deepEqual(source.calls.slice(before).map(call => call.shippingOfferCode).sort(), ['CHRP-Chrono2ShopDirect', 'POFR-ColissimoPickupStation'])

      // The check of a Chronopost point goes through; a Mondial Relay one waits.
      const chosen = bordeaux.offers[1].points[2]
      assert.equal((await points.find({
        offer: CHRP,
        search: { country_code: 'fr', postal_code: '33000' },
        code: chosen.code,
      })).code, chosen.code)
      await assert.rejects(points.find({
        offer: MONR,
        search: { country_code: 'fr', postal_code: '33000' },
        code: 'X',
      }), error => error.code === 'unavailable')

      // A time-out of Colissimo waits for Colissimo only, and Mondial Relay is asked again once its wait is over.
      now += 14_000
      source.fail('POFR-ColissimoPickupStation', new BoxtalTransportError('GET', '/x', 'timeout'))
      const later = await points.searchOffers({
        offers: [MONR, CHRP, POFR],
        search: { country_code: 'fr', postal_code: '44000' },
        caller: 'cart_3',
      })
      assert.deepEqual(byOffer(later), { 'MONR-CpourToi': 8, 'CHRP-Chrono2ShopDirect': 8, 'POFR-ColissimoPickupStation': 'unavailable' })
    })

    it('keeps a carrier\'s wait when a search of it that started before the failure succeeds after it', { timeout: 5000 }, async () => {
      let now = 0
      const pending = []
      // A reader whose answers the test releases one by one, in any order.
      const deferred = {
        calls: [],
        searchParcelPoints: query => new Promise((resolve, reject) => {
          deferred.calls.push(query)
          pending.push({
            query,
            fail: () => reject(new BoxtalApiError('GET', '/x', 500, {})),
            answer: () => resolve({
              status: 200,
              content: standInParcelPoints({ shippingOfferCode: query.shippingOfferCode, countryIsoCode: query.countryIsoCode, postalCode: query.postalCode }),
            }),
          })
        }),
      }
      const points = new BoxtalPickupPoints(deferred, { cacheTtlMs: 0, backOffMs: 15_000 }, {
        now: () => now,
      })
      const place = postcode => ({ country_code: 'fr', postal_code: postcode })

      // A and B ask Mondial Relay for two places; A fails (15 s wait), then B, started before, succeeds.
      const a = points.search({
        offer: MONR,
        search: place('75001'),
      })
      const b = points.search({
        offer: MONR,
        search: place('75002'),
      })
      pending[0].fail()
      await assert.rejects(a, error => error.code === 'unavailable' && error.retryAfterSeconds === 15)
      now += 100
      pending[1].answer()
      assert.equal((await b).points.length, 8)

      // C, inside the wait, is not sent; once the wait is over, a second failure in a row waits twice as long.
      now += 100
      const c = points.search({
        offer: MONR,
        search: place('75003'),
      })
      assert.equal(deferred.calls.length, 2, 'C is not sent to Boxtal inside the wait')
      await assert.rejects(c, error => error.code === 'unavailable' && error.retryAfterSeconds === 15)
      now = 15_000
      const d = points.search({
        offer: MONR,
        search: place('75004'),
      })
      pending[2].fail()
      await assert.rejects(d, error => error.retryAfterSeconds === 30)

      // A success that started after the failure does clear it.
      now += 30_000
      const e = points.search({
        offer: MONR,
        search: place('75005'),
      })
      pending[3].answer()
      await e
      const f = points.search({
        offer: MONR,
        search: place('75006'),
      })
      pending[4].fail()
      await assert.rejects(f, error => error.retryAfterSeconds === 15)
    })

    it('makes every carrier wait after a 429 or a 401, which are the account\'s, and only the refusing one after a 403', async () => {
      let now = 0
      const source = carriers()
      const points = new BoxtalPickupPoints(source, { cacheTtlMs: 0, backOffMs: 1000 }, {
        now: () => now,
      })
      const place = postcode => ({ country_code: 'fr', postal_code: postcode })

      source.fail('MONR-CpourToi', new BoxtalApiError('GET', '/x', 429, {}))
      assert.deepEqual(byOffer(await points.searchOffers({
        offers: [MONR],
        search: place('75001'),
      })), { 'MONR-CpourToi': 'unavailable' })
      let before = source.calls.length
      assert.deepEqual(byOffer(await points.searchOffers({
        offers: [CHRP, POFR],
        search: place('75002'),
      })), { 'CHRP-Chrono2ShopDirect': 'unavailable', 'POFR-ColissimoPickupStation': 'unavailable' })
      assert.equal(source.calls.length, before)

      now += 1000
      source.fail('CHRP-Chrono2ShopDirect', new BoxtalApiError('GET', '/x', 401, {}))
      assert.deepEqual(byOffer(await points.searchOffers({
        offers: [CHRP],
        search: place('75003'),
      })), { 'CHRP-Chrono2ShopDirect': 'unavailable' })
      before = source.calls.length
      await assert.rejects(points.search({
        offer: POFR,
        search: place('75004'),
      }), error => error.code === 'unavailable' && error.retryAfterSeconds === 1)
      assert.equal(source.calls.length, before)

      now += 1000
      source.fail('POFR-ColissimoPickupStation', new BoxtalApiError('GET', '/x', 403, {}))
      assert.deepEqual(byOffer(await points.searchOffers({
        offers: [MONR, CHRP, POFR],
        search: place('75005'),
      })), { 'MONR-CpourToi': 8, 'CHRP-Chrono2ShopDirect': 8, 'POFR-ColissimoPickupStation': 'unavailable' })
      assert.deepEqual(byOffer(await points.searchOffers({
        offers: [MONR, CHRP, POFR],
        search: place('75006'),
      })), { 'MONR-CpourToi': 8, 'CHRP-Chrono2ShopDirect': 8, 'POFR-ColissimoPickupStation': 'unavailable' })
    })
  })

  it('answers Boxtal\'s refusal of the place as an invalid search, without waiting after it', async () => {
    const source = reader()
    const points = new BoxtalPickupPoints(source, { cacheTtlMs: 0 })
    source.failures.push(new BoxtalApiError('GET', '/x', 422, {
      errors: [
        { code: 'ValidationException' },
      ],
    }))
    await assert.rejects(points.search({ offer: PICKUP, search }), error => error.code === 'invalid_search' && error.status === 400)
    await points.search({ offer: PICKUP, search })
  })

  it('refuses a home offer', async () => {
    await assert.rejects(new BoxtalPickupPoints(reader()).search({ offer: HOME, search }), error => error.code === 'invalid_search')
  })

  it('takes its settings from the plugin option pickupPoints', () => {
    const options = validateBoxtalPluginOptions({
      enabled: false,
      pickupPoints: { maxResults: 5 },
    })
    assert.equal(options.pickupPoints.maxResults, 5)
    assert.equal(options.pickupPoints.cacheTtlMs, 120_000)
    assert.throws(() => validateBoxtalPluginOptions({
      enabled: false,
      pickupPoints: { perCallerPerMinute: 0 },
    }), /pickupPoints.perCallerPerMinute/)
  })
})

describe('the plugin\'s hooks', () => {
  const address = {
    address_1: '1 rue Imaginaire',
    postal_code: '75001',
    city: 'Paris',
    country_code: 'fr',
  }
  const pickupData = {
    offer_code: 'MONR-CpourToi',
    delivery_type: 'pickup_point',
    network: 'MONR_NETWORK',
    pickup_point: { code: 'P1' },
    search: { country_code: 'fr', postal_code: '75001' },
    address_fingerprint: deliveryAddressFingerprint(address),
    verified_at: '2026-12-19T00:00:00.000Z',
  }
  const container = ({ enabled = true } = {}) => ({
    resolve: name => name === 'boxtal'
      ? {
          enabled: () => enabled,
          catalogue: () => DEFAULT_CATALOGUE.map(offer => ({ ...offer })),
        }
      : {
          listShippingOptions: async ({ id }) => id.map(optionId => ({
            id: optionId,
            provider_id: optionId.startsWith('manual')
              ? 'manual_manual'
              : 'boxtal_boxtal',
            data: optionId === 'so_pickups_be'
              ? {
                  id: 'boxtal-pickup-points',
                  delivery_type: 'pickup_point',
                  offers: [
                    {
                      offer_code: 'MONR-CpourToi',
                      countries: ['be'],
                    },
                    { offer_code: 'CHRP-Chrono2ShopDirect' },
                  ],
                }
              : optionId === 'so_pickups'
                ? {
                    id: 'boxtal-pickup-points',
                    delivery_type: 'pickup_point',
                    offers: [
                      { offer_code: 'MONR-CpourToi' },
                      { offer_code: 'CHRP-Chrono2ShopDirect' },
                    ],
                  }
                : optionId.includes('pickup')
                  ? { offer_code: 'MONR-CpourToi', delivery_type: 'pickup_point' }
                  : optionId === 'so_home_fr'
                    ? {
                        offer_code: 'MONR-DomicileFrance',
                        delivery_type: 'home',
                        countries: ['fr'],
                      }
                    : { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' },
          })),
        },
  })
  // The options Medusa would list for the cart now: by default every one asked about.
  const validate = (container, cart, offered = ids => ids) => validateCartForBoxtal(container, cart, {
    offered: async (_container, cartId, ids) => {
      assert.equal(cartId, 'cart_1')
      return offered(ids)
    },
  })
  const cart = (method, shippingAddress = address) => ({
    id: 'cart_1',
    shipping_address: shippingAddress,
    shipping_methods: [method],
  })

  it('gives the cart\'s destination country to the option lists while Boxtal is on', () => {
    assert.deepEqual(boxtalShippingOptionsContext(container(), {
      shipping_address: { country_code: 'BE' },
    }), { boxtal_available: 'true', boxtal_destination_country: 'be' })
    assert.deepEqual(boxtalShippingOptionsContext(container(), { shipping_address: null }), { boxtal_available: 'true' })
    assert.deepEqual(boxtalShippingOptionsContext(container({ enabled: false }), {
      shipping_address: { country_code: 'be' },
    }), {})
  })

  it('completes a cart whose pickup point was chosen for its address, and a home or manual one', async () => {
    await validate(container(), cart({ shipping_option_id: 'so_pickup', data: pickupData }, { ...address, first_name: 'New name' }))
    await validate(container(), cart({
      shipping_option_id: 'so_home',
      data: { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' },
    }, { ...address, postal_code: '13001' }))
    await validate(container(), cart({ shipping_option_id: 'manual_1', data: {} }))
  })

  it('refuses a cart whose pickup point was chosen for another address, or has none, naming the shipping method', async () => {
    await assert.rejects(validate(container(), cart({ shipping_option_id: 'so_pickup', data: pickupData }, { ...address, address_1: '9 rue Imaginaire' })), /pickup point of this cart's shipping method does not match/)
    await assert.rejects(validate(container(), cart({
      shipping_option_id: 'so_pickup',
      data: { offer_code: 'MONR-CpourToi', delivery_type: 'pickup_point' },
    })), /shipping method/)
    // A completed cart is answered with its order again.
    await validate(container(), {
      ...cart({ shipping_option_id: 'so_pickup', data: {} }),
      completed_at: '2026-12-19',
    })
  })

  it('completes a multi-network pickup method of one of its offers, and refuses one of an offer the option does not name', async () => {
    await validate(container(), cart({ shipping_option_id: 'so_pickups', data: pickupData }))
    await validate(container(), cart({
      shipping_option_id: 'so_pickups',
      data: { ...pickupData, offer_code: 'CHRP-Chrono2ShopDirect', network: 'CHRP_SHOP_ONLY_NETWORK' },
    }))
    await assert.rejects(validate(container(), cart({
      shipping_option_id: 'so_pickups',
      data: { ...pickupData, offer_code: 'POFR-ColissimoPickupStation', network: 'POFR_NETWORK' },
    })), /shipping method/)
    await assert.rejects(validate(container(), cart({
      shipping_option_id: 'so_pickups',
      data: { ...pickupData, network: 'CHRP_SHOP_ONLY_NETWORK' },
    })), /shipping method/)
  })

  it('refuses a pickup method of an offer that no longer serves the cart\'s country, as the option reads at completion', async () => {
    // The shopkeeper took France out of Mondial Relay's countries after the buyer chose a point.
    await assert.rejects(validate(container(), cart({ shipping_option_id: 'so_pickups_be', data: pickupData })), /no longer delivers to this country/)
    await validate(container(), cart({
      shipping_option_id: 'so_pickups_be',
      data: { ...pickupData, offer_code: 'CHRP-Chrono2ShopDirect', network: 'CHRP_SHOP_ONLY_NETWORK' },
    }))
  })

  it('refuses any Boxtal method while Boxtal is off', async () => {
    await assert.rejects(validate(container({ enabled: false }), cart({ shipping_option_id: 'so_home', data: {} })), { type: 'not_allowed', code: 'boxtal_delivery_refused', message: /no longer available/ })
    await validate(container({ enabled: false }), cart({ shipping_option_id: 'manual_1', data: {} }))
  })

  it('refuses a method whose option the shop would no longer offer the cart, Boxtal or manual', async () => {
    const none = () => []
    await assert.rejects(validate(container(), cart({ shipping_option_id: 'manual_1', data: {} }), none), /no longer available for its delivery address/)
    await assert.rejects(validate(container(), cart({ shipping_option_id: 'so_pickup', data: pickupData }), none), /no longer available for its delivery address/)
    await assert.rejects(validate(container(), cart({ shipping_option_id: 'so_home', data: {} }), none), /no longer available for its delivery address/)
    // A completed cart is not judged again.
    await validate(container(), {
      ...cart({ shipping_option_id: 'manual_1', data: {} }),
      completed_at: '2026-12-19',
    }, none)
  })

  it('refuses a home method whose saved offer is no longer its option\'s, or no longer serves the country', async () => {
    await assert.rejects(validate(container(), cart({
      shipping_option_id: 'so_home',
      data: { offer_code: 'POFR-ColissimoAccess', delivery_type: 'home' },
    })), /no longer delivers to this country/)
    // The shopkeeper took Belgium out of the option's countries after the buyer chose it.
    const home = {
      shipping_option_id: 'so_home_fr',
      data: { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' },
    }
    await assert.rejects(validate(container(), cart(home, { ...address, country_code: 'be' })), /no longer delivers to this country/)
    await validate(container(), cart(home))
  })
})
