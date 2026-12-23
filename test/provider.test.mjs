// The fulfilment provider's answers that need no running Medusa, on the built
// output (`pnpm build` first).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { deliveryAddressFingerprint } = require('../.medusa/server/src/boxtal/index.js')
const { BoxtalFulfillmentProviderService } = require('../.medusa/server/src/providers/boxtal/index.js')
const { startBoxtalStandIn, standInParcelPointCode, standInQuotePrice } = require('../.medusa/server/src/stand-in/index.js')

const OPTIONS = {
  accessKey: 'made-up-access-key',
  secretKey: 'made-up-secret-key',
  webhookSecret: 'made-up-webhook-secret',
  apiUrl: 'http://127.0.0.1:4010',
}
const provider = new BoxtalFulfillmentProviderService({}, OPTIONS)
const home = {
  id: 'MONR-DomicileFrance',
  offer_code: 'MONR-DomicileFrance',
  delivery_type: 'home',
  carrier: 'Mondial Relay',
  service: 'Mondial Domicile France',
}
const pickup = {
  id: 'MONR-CpourToi',
  offer_code: 'MONR-CpourToi',
  delivery_type: 'pickup_point',
  network: 'MONR_NETWORK',
  carrier: 'Mondial Relay',
  service: 'Mondial Points Relais',
}

describe('the Boxtal provider', () => {
  it('has the identifier boxtal', () => {
    assert.equal(BoxtalFulfillmentProviderService.identifier, 'boxtal')
  })

  it('refuses wrong options at load, through validateOptions', () => {
    assert.throws(() => BoxtalFulfillmentProviderService.validateOptions({ ...OPTIONS, apiUrl: 'https://api.boxtal.com' }), /production host/)
  })

  it('validates an option against the catalogue', async () => {
    assert.equal(await provider.validateOption(home), true)
    assert.equal(await provider.validateOption(pickup), true)
    assert.equal(await provider.validateOption({ ...home, offer_code: 'UPSE-Express', id: 'UPSE-Express' }), false)
    assert.equal(await provider.validateOption({ ...home, delivery_type: 'pickup_point' }), false)
    assert.equal(await provider.validateOption({ ...pickup, network: 'UPSE_NETWORK' }), false)
    assert.equal(await provider.validateOption({ ...home, is_return: true }), false)
  })

  it('builds a home method\'s data from the option and drops what the caller sent', async () => {
    const data = await provider.validateFulfillmentData(home, { offer_code: 'X', pickup_point_code: 'P1', anything: 1 }, {})
    assert.deepEqual(data, { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' })
  })

  it('refuses a pickup-point option without a point, or without a delivery address, before asking Boxtal', async () => {
    await assert.rejects(provider.validateFulfillmentData(pickup, {}, {
      shipping_address: { country_code: 'fr', postal_code: '75001' },
    }), /Choose a pickup point/)
    await assert.rejects(provider.validateFulfillmentData(pickup, { pickup_point_code: 'bad code!' }, {}), /Choose a pickup point/)
    await assert.rejects(provider.validateFulfillmentData(pickup, { pickup_point_code: 'P1' }, {}), /Enter the delivery address/)
    await assert.rejects(provider.validateFulfillmentData(pickup, {
      pickup_point_code: 'P1',
      pickup_point_search: { country_code: 'be', postal_code: '1000' },
    }, {
      shipping_address: { country_code: 'fr', postal_code: '75001' },
    }), /delivery address's country/)
  })

  it('refuses returns with a clear message', async () => {
    await assert.rejects(provider.createReturnFulfillment({}), /do not handle returns/)
  })

  it('calculates the price of a home option that has a fallback price, from its data or the plugin\'s', async () => {
    assert.equal(await provider.canCalculate({
      data: { ...home, fallback_amount: 7 },
    }), true)
    assert.equal(await provider.canCalculate({
      data: { ...home, fallback_amount: 0 },
    }), true)
    assert.equal(await provider.canCalculate({ data: home }), false)
    assert.equal(await provider.canCalculate({
      data: { ...home, fallback_amount: '7' },
    }), false)
    assert.equal(await provider.canCalculate({
      data: { ...pickup, fallback_amount: 4 },
    }), true)
    assert.equal(await provider.canCalculate({ data: pickup }), false)
    assert.equal(await provider.canCalculate({
      data: {
        ...home,
        offer_code: 'UPSE-Express',
        id: 'UPSE-Express',
        fallback_amount: 7,
      },
    }), false)

    const withPluginFallback = new BoxtalFulfillmentProviderService({}, {
      ...OPTIONS,
      liveRates: {
        fallbackAmounts: { 'MONR-DomicileFrance': 6 },
      },
    })
    assert.equal(await withPluginFallback.canCalculate({ data: home }), true)
  })

  describe('calculatePrice', () => {
    const V1 = { accessKey: 'made-up-v1-access-key', secretKey: 'made-up-v1-secret-key' }
    let standIn
    let live
    let warnings

    before(async () => {
      standIn = await startBoxtalStandIn({ accessKey: OPTIONS.accessKey, secretKey: OPTIONS.secretKey, v1: V1 })
      const logger = {
        warn: message => warnings.push(message),
        info: () => {},
        debug: () => {},
      }
      live = new BoxtalFulfillmentProviderService({ logger }, {
        ...OPTIONS,
        liveRates: {
          ...V1,
          apiUrl: `${standIn.url}/api/v1`,
          contentCode: '10150',
          timeoutMs: 300,
          failureTtlMs: 0,
        },
      })
    })
    beforeEach(() => {
      standIn.reset()
      warnings = []
    })
    after(() => standIn.close())

    // Medusa's context: the cart (`cartFieldsForCalculateShippingOptionsPrices`) and the stock location.
    const context = (overrides = {}) => ({
      currency_code: 'eur',
      shipping_address: { country_code: 'fr', postal_code: '33000', city: 'Bordeaux' },
      items: [
        {
          quantity: 2,
          variant: {
            weight: 350,
            length: null,
            width: null,
            height: null,
          },
          product: { weight: null },
        },
        {
          quantity: 1,
          variant: { weight: null },
          product: { weight: 600 },
        },
      ],
      from_location: {
        id: 'sloc_1',
        address: { country_code: 'fr', postal_code: '75011', city: 'Paris' },
      },
      ...overrides,
    })

    it('returns the live tax-inclusive price for the cart\'s parcel and address, ignoring the caller\'s data', async () => {
      const price = await live.calculatePrice({ ...home, fallback_amount: 7 }, { price: 0, weight: 1 }, context())

      assert.deepEqual(price, {
        calculated_amount: standInQuotePrice({
          operator: 'MONR',
          service: 'DomicileFrance',
          destinationCountry: 'FR',
          destinationPostalCode: '33000',
          weightKg: 1.3,
        }).taxInclusive,
        is_calculated_price_tax_inclusive: true,
        boxtal_offer: {
          offer_code: 'MONR-DomicileFrance',
          carrier: 'Mondial Relay',
          service: 'Mondial Domicile France',
          delivery_days: 5,
        },
      })
      const [call] = standIn.calls({ path: '/api/v1/cotation' })
      assert.deepEqual([call.query['colis_1.poids'], call.query['colis_1.hauteur'], call.query['expediteur.code_postal']], [
        ['1.3'],
        ['15'],
        ['75011'],
      ])
    })

    it('returns the option\'s fallback when Boxtal fails, and refuses when there is no fallback', async () => {
      standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 500 })
      standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 500 })

      // Another route than the test before: its answer is cached.
      const lyon = context({
        shipping_address: { country_code: 'fr', postal_code: '69001', city: 'Lyon' },
      })
      assert.deepEqual(await live.calculatePrice({ ...home, fallback_amount: 7 }, {}, lyon), {
        calculated_amount: 7,
        is_calculated_price_tax_inclusive: true,
        boxtal_offer: { offer_code: 'MONR-DomicileFrance', carrier: 'Mondial Relay', service: 'Mondial Domicile France' },
      })
      assert.equal(warnings.length, 1)
      await assert.rejects(live.calculatePrice(home, {}, lyon), /cannot be priced right now/)
    })

    it('charges the fallback without keys, and refuses an offer outside the catalogue and a cart in another currency', async () => {
      assert.deepEqual(await provider.calculatePrice({ ...home, fallback_amount: 7 }, {}, context()), {
        calculated_amount: 7,
        is_calculated_price_tax_inclusive: true,
        boxtal_offer: { offer_code: 'MONR-DomicileFrance', carrier: 'Mondial Relay', service: 'Mondial Domicile France' },
      })
      await assert.rejects(live.calculatePrice({
        ...home,
        id: 'X',
        offer_code: 'X',
        fallback_amount: 4,
      }, {}, context()), /names no Boxtal offer/)
      await assert.rejects(live.calculatePrice({ ...home, fallback_amount: 7 }, {}, context({ currency_code: 'usd' })), /prices are in EUR/)
      assert.deepEqual(standIn.calls(), [])
    })

    it('prices a pickup option live like a home one, from its own carrier and service', async () => {
      const toulouse = context({
        shipping_address: {
          country_code: 'fr',
          postal_code: '31000',
          city: 'Toulouse',
          address_1: '1 rue A',
        },
      })
      const price = await live.calculatePrice({ ...pickup, fallback_amount: 4 }, {}, toulouse)
      assert.deepEqual(price, {
        calculated_amount: standInQuotePrice({
          operator: 'MONR',
          service: 'CpourToi',
          destinationCountry: 'FR',
          destinationPostalCode: '31000',
          weightKg: 1.3,
        }).taxInclusive,
        is_calculated_price_tax_inclusive: true,
        boxtal_offers: [
          {
            offer_code: 'MONR-CpourToi',
            carrier: 'Mondial Relay',
            service: 'Mondial Points Relais',
            delivery_days: 4,
          },
        ],
      })
    })

    it('has no price for a pickup method whose point was chosen for another address, so that Medusa drops the method', async () => {
      const address = {
        country_code: 'fr',
        postal_code: '44000',
        city: 'Nantes',
        address_1: '3 rue B',
      }
      const chosen = {
        offer_code: 'MONR-CpourToi',
        delivery_type: 'pickup_point',
        network: 'MONR_NETWORK',
        pickup_point: {
          code: 'FR4400001',
          name: 'X',
          network: 'MONR_NETWORK',
          address: {
            street: 's',
            city: 'c',
            postal_code: '44000',
            country_code: 'fr',
          },
          latitude: null,
          longitude: null,
          opening_hours: [],
        },
        search: { country_code: 'fr', postal_code: '44000' },
        address_fingerprint: deliveryAddressFingerprint(address),
        verified_at: new Date().toISOString(),
      }
      const same = await live.calculatePrice({ ...pickup, fallback_amount: 4 }, chosen, context({
        shipping_address: { ...address, city: ' NANTES ', first_name: 'Other' },
      }))
      assert.equal(typeof same.calculated_amount, 'number')
      const moved = await live.calculatePrice({ ...pickup, fallback_amount: 4 }, chosen, context({
        shipping_address: { ...address, address_1: '5 rue B' },
      }))
      assert.equal(moved.calculated_amount, undefined)
      // A home option never reads the data.
      const homePrice = await live.calculatePrice({ ...home, fallback_amount: 7 }, chosen, context({
        shipping_address: { ...address, address_1: '5 rue B' },
      }))
      assert.equal(typeof homePrice.calculated_amount, 'number')
    })
    describe('of a multi-network pickup option', () => {
      const pickups = {
        id: 'boxtal-pickup-points',
        delivery_type: 'pickup_point',
        carrier: 'Boxtal',
        service: 'Pickup point',
        fallback_amount: 6,
        offers: [
          {
            offer_code: 'MONR-CpourToi',
            countries: ['fr'],
          },
          {
            offer_code: 'CHRP-Chrono2ShopDirect',
            countries: ['fr'],
            fallback_amount: 5,
          },
          {
            offer_code: 'MONR-CpourToiEurope',
            countries: ['be', 'de', 'at'],
          },
          {
            offer_code: 'CHRP-Chrono2ShopEurope',
            countries: ['be', 'de'],
          },
        ],
      }
      const quoted = (operator, service, destinationCountry, destinationPostalCode, weightKg) =>
        standInQuotePrice({
          operator,
          service,
          destinationCountry,
          destinationPostalCode,
          weightKg,
        }).taxInclusive

      it('is priced at its cheapest offer serving the country until a point is chosen, each carrier asked once', async () => {
        const price = await live.calculatePrice(pickups, {}, context({
          shipping_address: { country_code: 'fr', postal_code: '35000', city: 'Rennes' },
        }))
        const monr = quoted('MONR', 'CpourToi', 'FR', '35000', 1.3)
        const chrp = quoted('CHRP', 'Chrono2ShopDirect', 'FR', '35000', 1.3)
        assert.equal(price.calculated_amount, Math.min(monr, chrp))
        const operators = standIn.calls().filter(call => call.path === '/api/v1/cotation').map(call => call.query.operator[0]).sort()
        assert.deepEqual(operators, ['CHRP', 'MONR'])
      })

      it('names beside its price the offers Boxtal quoted, each with its own delay when the quotation gives one, and no other', async () => {
        const offers = async (postal_code, data = {}) => (await live.calculatePrice(pickups, data, context({
          shipping_address: { country_code: 'fr', postal_code, city: 'Ville' },
        }))).boxtal_offers?.map(offer => [offer.offer_code, offer.carrier, offer.delivery_days])
        const monr = ['MONR-CpourToi', 'Mondial Relay', 4]
        const chrp = ['CHRP-Chrono2ShopDirect', 'Chronopost', 2]
        assert.deepEqual(await offers('35100'), [monr, chrp])
        // The price of one point's offer: that offer alone.
        assert.deepEqual(await offers('35100', { offer_code: 'CHRP-Chrono2ShopDirect' }), [chrp])
        // Quoted without the offer, or charged a fallback: not a quoted offer.
        standIn.setQuote('CHRP-Chrono2ShopDirect', null)
        assert.deepEqual(await offers('35200'), [monr])
        standIn.setQuote('CHRP-Chrono2ShopDirect', { taxInclusive: 5, days: 2 })
        standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 503 }, {
          query: { operator: 'MONR' },
        })
        assert.deepEqual(await offers('35300'), [chrp])
        for (const operator of ['MONR', 'CHRP']) {
          standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 503 }, {
            query: { operator },
          })
        }
        assert.equal(await offers('35400'), undefined)
      })

      it('is priced at the offer the data names, and has no price for an offer it does not name or that does not serve the country', async () => {
        const berlin = context({
          shipping_address: { country_code: 'de', postal_code: '10115', city: 'Berlin' },
        })
        const monr = await live.calculatePrice(pickups, { offer_code: 'MONR-CpourToiEurope' }, berlin)
        const chrp = await live.calculatePrice(pickups, { offer_code: 'CHRP-Chrono2ShopEurope' }, berlin)
        assert.equal(monr.calculated_amount, quoted('MONR', 'CpourToiEurope', 'DE', '10115', 1.3))
        assert.equal(chrp.calculated_amount, quoted('CHRP', 'Chrono2ShopEurope', 'DE', '10115', 1.3))
        assert.notEqual(monr.calculated_amount, chrp.calculated_amount)
        assert.equal((await live.calculatePrice(pickups, { offer_code: 'UPSE-StandardAP' }, berlin)).calculated_amount, undefined)
        assert.equal((await live.calculatePrice(pickups, { offer_code: 'MONR-CpourToi' }, berlin)).calculated_amount, undefined)
      })

      it('has no price in a country none of its offers serves, nor where Boxtal quotes none of them', async () => {
        const rome = context({
          shipping_address: { country_code: 'it', postal_code: '00184', city: 'Roma' },
        })
        assert.equal((await live.calculatePrice(pickups, {}, rome)).calculated_amount, undefined)
        standIn.script('GET', '/api/v1/cotation', {
          kind: 'raw',
          status: 200,
          contentType: 'application/xml',
          body: '<cotation><shipment/></cotation>',
        })
        standIn.script('GET', '/api/v1/cotation', {
          kind: 'raw',
          status: 200,
          contentType: 'application/xml',
          body: '<cotation><shipment/></cotation>',
        })
        const brussels = context({
          shipping_address: { country_code: 'be', postal_code: '1000', city: 'Bruxelles' },
        })
        assert.equal((await live.calculatePrice(pickups, {}, brussels)).calculated_amount, undefined)
        assert.deepEqual(warnings, [])
      })

      it('charges each offer\'s own fallback after a time-out, the option\'s for an offer without one', async () => {
        standIn.script('GET', '/api/v1/cotation', { kind: 'hang' })
        standIn.script('GET', '/api/v1/cotation', { kind: 'hang' })
        const lyon = context({
          shipping_address: { country_code: 'fr', postal_code: '69001', city: 'Lyon' },
        })
        const [chrp, monr] = await Promise.all([
          live.calculatePrice(pickups, { offer_code: 'CHRP-Chrono2ShopDirect' }, lyon),
          live.calculatePrice(pickups, { offer_code: 'MONR-CpourToi' }, lyon),
        ])
        assert.equal(chrp.calculated_amount, 5)
        assert.equal(monr.calculated_amount, 6)
      })

      it('is a valid option, listed with every pickup offer of the catalogue, and refused with a home offer among its offers', async () => {
        assert.equal(await live.validateOption(pickups), true)
        assert.equal(await live.canCalculate({ data: pickups }), true)
        assert.equal(await live.validateOption({
          ...pickups,
          offers: [
            { offer_code: 'MONR-DomicileFrance' },
          ],
        }), false)
        assert.equal(await live.validateOption({
          ...pickups,
          offers: [
            {
              offer_code: 'MONR-CpourToi',
              countries: ['france'],
            },
          ],
        }), false)
        assert.equal(await live.validateOption({ ...pickups, offers: [] }), false)
        const listed = (await live.getFulfillmentOptions()).find(option => option.id === 'boxtal-pickup-points')
        assert.deepEqual(listed.offers.map(offer => offer.offer_code), [
          'MONR-CpourToi',
          'MONR-CpourToiEurope',
          'CHRP-Chrono2ShopDirect',
          'CHRP-Chrono2ShopEurope',
          'POFR-ColissimoPickupStation',
          'POFR-ColissimoPickupStationInternational',
          'UPSE-StandardAP',
        ])
      })
    })

    it('prices a home method at the offer saved on it, and has no price once the option no longer has that offer', async () => {
      const toulouse = context({
        shipping_address: { country_code: 'fr', postal_code: '31000', city: 'Toulouse' },
      })
      const saved = { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' }
      const colissimo = {
        ...home,
        id: 'POFR-ColissimoAccess',
        offer_code: 'POFR-ColissimoAccess',
        fallback_amount: 9,
      }
      const price = (optionData, data) => live.calculatePrice(optionData, data, toulouse).then(answer => answer.calculated_amount)
      const quote = service => standInQuotePrice({
        operator: service === 'ColissimoAccess'
          ? 'POFR'
          : 'MONR',
        service,
        destinationCountry: 'FR',
        destinationPostalCode: '31000',
        weightKg: 1.3,
      }).taxInclusive

      // The option still has the saved offer: priced at it.
      assert.equal(await price({ ...home, fallback_amount: 7 }, saved), quote('DomicileFrance'))
      // The shopkeeper changed the option to Colissimo's offer: the saved Mondial Relay method has no price, never Colissimo's.
      assert.equal(await price(colissimo, saved), undefined)
      // A new choice of the option (no saved offer), and a caller's data that is not a home method's, are priced at the option's offer.
      assert.equal(await price(colissimo, {}), quote('ColissimoAccess'))
      assert.equal(await price(colissimo, { offer_code: 'MONR-DomicileFrance', delivery_type: 'pickup_point', price: 0 }), quote('ColissimoAccess'))
    })

    it('has no price for a home option outside its countries, nor for a Dutch postcode without its letters', async () => {
      const amsterdam = postalCode => context({
        shipping_address: { country_code: 'nl', postal_code: postalCode, city: 'Amsterdam' },
      })
      const europe = {
        ...home,
        id: 'MONR-DomicileEurope',
        offer_code: 'MONR-DomicileEurope',
        fallback_amount: 16,
        countries: ['nl', 'be'],
      }
      assert.equal(typeof (await live.calculatePrice(europe, {}, amsterdam('1012 JS'))).calculated_amount, 'number')
      assert.equal((await live.calculatePrice(europe, {}, amsterdam('1012'))).calculated_amount, undefined)
      assert.equal((await live.calculatePrice(europe, {}, context({
        shipping_address: { country_code: 'de', postal_code: '10115', city: 'Berlin' },
      }))).calculated_amount, undefined)
    })
  })

  describe('a pickup point', () => {
    let standIn
    let withPoints
    const address = {
      address_1: '10 rue Imaginaire',
      postal_code: '75004',
      city: 'Paris',
      country_code: 'fr',
    }

    before(async () => {
      standIn = await startBoxtalStandIn({ accessKey: OPTIONS.accessKey, secretKey: OPTIONS.secretKey })
      withPoints = new BoxtalFulfillmentProviderService({}, { ...OPTIONS, apiUrl: standIn.url })
    })
    beforeEach(() => standIn.reset())
    after(() => standIn.close())

    it('is found again in Boxtal\'s answer to the same search, and the method keeps Boxtal\'s description of it with the address fingerprint', async () => {
      const code = standInParcelPointCode('FR', '75004', 2)
      const data = await withPoints.validateFulfillmentData(pickup, {
        pickup_point_code: code,
        name: 'Forged',
        pickup_point: { code: 'X' },
      }, { shipping_address: address })

      assert.equal(data.offer_code, 'MONR-CpourToi')
      assert.equal(data.delivery_type, 'pickup_point')
      assert.equal(data.network, 'MONR_NETWORK')
      assert.equal(data.pickup_point.code, code)
      assert.equal(data.pickup_point.name, 'Épicerie Centrale')
      assert.equal(data.pickup_point.address.country_code, 'fr')
      assert.equal(data.pickup_point.opening_hours.length, 7)
      assert.equal(data.pickup_point.distance_m, undefined)
      assert.deepEqual(data.search, {
        country_code: 'fr',
        street: '10 rue Imaginaire',
        postal_code: '75004',
        city: 'Paris',
      })
      assert.equal(data.address_fingerprint, deliveryAddressFingerprint(address))
      assert.deepEqual(Object.keys(data).sort(), [
        'address_fingerprint',
        'delivery_type',
        'network',
        'offer_code',
        'pickup_point',
        'search',
        'verified_at',
      ])

      const [call] = standIn.calls({ path: '/shipping/v3.2/parcel-point-by-shipping-offer' })
      assert.deepEqual(call.query, {
        shippingOfferCode: ['MONR-CpourToi'],
        operationType: ['ARRIVAL'],
        countryIsoCode: ['FR'],
        postalCode: ['75004'],
        city: ['Paris'],
        street: ['10 rue Imaginaire'],
      })
    })

    it('may come from a search around another postcode or city of the same country', async () => {
      const code = standInParcelPointCode('FR', '69002', 0)
      const data = await withPoints.validateFulfillmentData(pickup, {
        pickup_point_code: code,
        pickup_point_search: { postal_code: '69002', city: 'Lyon' },
      }, { shipping_address: address })
      assert.deepEqual(data.search, { country_code: 'fr', postal_code: '69002', city: 'Lyon' })
      assert.equal(data.address_fingerprint, deliveryAddressFingerprint(address))
    })

    it('is refused when Boxtal does not list it there, or no longer lists it', async () => {
      await assert.rejects(withPoints.validateFulfillmentData(pickup, { pickup_point_code: 'FR9999901' }, { shipping_address: address }), /not offered for this delivery option/)
      const code = standInParcelPointCode('FR', '75004', 1)
      standIn.withdrawParcelPoint(code)
      await assert.rejects(withPoints.validateFulfillmentData(pickup, { pickup_point_code: code }, { shipping_address: address }), /choose another pickup point/)
    })

    it('cannot be checked while Boxtal fails, and says so', async () => {
      standIn.script('GET', '/shipping/v3.2/parcel-point-by-shipping-offer', { kind: 'status', status: 503 })
      await assert.rejects(withPoints.validateFulfillmentData(pickup, {
        pickup_point_code: standInParcelPointCode('FR', '75004', 0),
      }, { shipping_address: address }), /cannot be loaded right now/)
    })
  })

  it('prepares a fulfilment without buying anything, and cancels a prepared one without asking Boxtal', async () => {
    const result = await provider.createFulfillment({ offer_code: 'MONR-DomicileFrance', delivery_type: 'home' }, [], {}, {})
    assert.deepEqual(result, {
      data: {
        state: 'prepared',
        offer_code: 'MONR-DomicileFrance',
        delivery_type: 'home',
        method_data: { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' },
      },
      labels: [],
    })
    assert.deepEqual(await provider.cancelFulfillment(result.data), {})
  })

  it('lets Medusa\'s native cancellation through only when nothing is active at Boxtal', async () => {
    const data = {
      state: 'prepared',
      offer_code: 'MONR-DomicileFrance',
      delivery_type: 'home',
      method_data: {},
    }
    for (const state of ['prepared', 'rejected', 'cancelled'])
      assert.deepEqual(await provider.cancelFulfillment({ ...data, state }), {}, state)
    await assert.rejects(provider.cancelFulfillment({ ...data, state: 'booked' }), /cancel it from the order's Boxtal panel/)
    await assert.rejects(provider.cancelFulfillment({ ...data, state: 'submitting' }), /in progress/)
    await assert.rejects(provider.cancelFulfillment({ ...data, state: 'unknown' }), /of unknown outcome/)
  })

  describe('a point of a multi-network pickup option', () => {
    let standIn
    let withPoints
    const address = {
      address_1: '10 rue Imaginaire',
      postal_code: '75004',
      city: 'Paris',
      country_code: 'fr',
    }
    const pickups = {
      id: 'boxtal-pickup-points',
      delivery_type: 'pickup_point',
      carrier: 'Boxtal',
      service: 'Pickup point',
      fallback_amount: 6,
      offers: [
        { offer_code: 'MONR-CpourToi' },
        { offer_code: 'CHRP-Chrono2ShopDirect' },
        {
          offer_code: 'POFR-ColissimoPickupStationInternational',
          countries: ['be'],
        },
      ],
    }

    before(async () => {
      standIn = await startBoxtalStandIn({ accessKey: OPTIONS.accessKey, secretKey: OPTIONS.secretKey })
      withPoints = new BoxtalFulfillmentProviderService({}, { ...OPTIONS, apiUrl: standIn.url })
    })
    beforeEach(() => standIn.reset())
    after(() => standIn.close())

    it('is checked with the offer it was listed for, which the method keeps with its network', async () => {
      const code = standInParcelPointCode('FR', '75004', 1, '', 'CHRP_SHOP_ONLY_NETWORK')
      const data = await withPoints.validateFulfillmentData(pickups, { pickup_point_code: code, offer_code: 'CHRP-Chrono2ShopDirect', price: 0 }, { shipping_address: address })
      assert.equal(data.offer_code, 'CHRP-Chrono2ShopDirect')
      assert.equal(data.network, 'CHRP_SHOP_ONLY_NETWORK')
      assert.equal(data.pickup_point.code, code)
      assert.equal(data.price, undefined)
      const searched = standIn.calls().filter(call => call.path === '/shipping/v3.2/parcel-point-by-shipping-offer')
      assert.deepEqual(searched.map(call => call.query.shippingOfferCode[0]), ['CHRP-Chrono2ShopDirect'])
    })

    it('is refused without its offer, with an offer the option does not name or that does not serve the country, and under another network\'s offer', async () => {
      const code = standInParcelPointCode('FR', '75004', 1, '', 'CHRP_SHOP_ONLY_NETWORK')
      await assert.rejects(withPoints.validateFulfillmentData(pickups, { pickup_point_code: code }, { shipping_address: address }), /offer_code/)
      await assert.rejects(withPoints.validateFulfillmentData(pickups, { pickup_point_code: code, offer_code: 'UPSE-StandardAP' }, { shipping_address: address }), /carrier is not offered/)
      await assert.rejects(withPoints.validateFulfillmentData(pickups, { pickup_point_code: code, offer_code: 'POFR-ColissimoPickupStationInternational' }, { shipping_address: address }), /carrier is not offered/)
      await assert.rejects(withPoints.validateFulfillmentData(pickups, { pickup_point_code: code, offer_code: 'MONR-CpourToi' }, { shipping_address: address }), /not offered for this delivery option/)
    })
  })
})
