// A home shipping option of several carriers' offers, sold by speed
// ("Standard", "Express"): priced at the cheapest of its offers Boxtal quotes
// for the address, that offer saved on the method and booked. On the built
// output (`pnpm build` first), against the stand-in.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { BOXTAL_HOME_OPTION_ID, BOXTAL_RETIRED_RULE, DEFAULT_CATALOGUE, isRetiredOption, optionOffers } = require('../.medusa/server/src/boxtal/index.js')
const { BoxtalFulfillmentProviderService } = require('../.medusa/server/src/providers/boxtal/index.js')
const { startBoxtalStandIn, standInQuotePrice } = require('../.medusa/server/src/stand-in/index.js')

const COTATION = '/api/v1/cotation'
const standard = {
  id: 'boxtal-home',
  delivery_type: 'home',
  carrier: 'Boxtal',
  service: 'Home delivery, several carriers',
  fallback_amount: 12,
  offers: [
    { offer_code: 'POFR-ColissimoAccess', fallback_amount: 8 },
    { offer_code: 'MONR-DomicileFrance' },
  ],
}
const europe = {
  ...standard,
  offers: [
    {
      offer_code: 'MONR-DomicileEurope',
      countries: ['be', 'es'],
    },
    {
      offer_code: 'POFR-ColissimoExpertInternational',
      countries: ['be', 'de', 'es', 'it'],
    },
  ],
}

describe('a home option of several offers', () => {
  let standIn
  let live
  let warnings

  before(async () => {
    standIn = await startBoxtalStandIn({ accessKey: 'k', secretKey: 's', webhookSecret: 'w' })
  })
  after(() => standIn.close())
  beforeEach(() => {
    standIn.reset()
    warnings = []
    live = new BoxtalFulfillmentProviderService({
      logger: {
        warn: message => warnings.push(message),
        debug: () => {},
      },
    }, {
      accessKey: 'k',
      secretKey: 's',
      webhookSecret: 'w',
      apiUrl: standIn.url,
      liveRates: {
        accessKey: 'k',
        secretKey: 's',
        apiUrl: `${standIn.url}/api/v1`,
        contentCode: '40120',
        timeoutMs: 300,
      },
    })
  })

  const context = (country_code, postal_code, city = 'Ville') => ({
    currency_code: 'eur',
    from_location: {
      address: { country_code: 'fr', postal_code: '75001', city: 'Paris' },
    },
    shipping_address: { country_code, postal_code, city },
    items: [
      {
        quantity: 1,
        variant: {
          weight: 1000,
          length: 30,
          width: 20,
          height: 5,
        },
      },
    ],
  })
  const quote = (code, country, postalCode) => {
    const [operator, service] = code.split('-')
    return standInQuotePrice({
      operator,
      service,
      destinationCountry: country,
      destinationPostalCode: postalCode,
      weightKg: 1,
    }).taxInclusive
  }
  const fail = (operator, behaviour) => standIn.script('GET', COTATION, behaviour, {
    query: { operator },
  })

  it('is a valid option, listed with every home offer of the catalogue, and may not mix home and pickup offers', async () => {
    assert.equal(BOXTAL_HOME_OPTION_ID, 'boxtal-home')
    assert.equal(await live.validateOption(standard), true)
    assert.equal(await live.canCalculate({ data: standard }), true)
    const listed = (await live.getFulfillmentOptions()).find(option => option.id === 'boxtal-home')
    assert.deepEqual(listed.offers, DEFAULT_CATALOGUE.filter(offer => offer.deliveryType === 'home').map(offer => ({ offer_code: offer.code })))
    assert.equal(listed.delivery_type, 'home')

    const mixed = {
      ...standard,
      offers: [
        { offer_code: 'MONR-DomicileFrance' },
        { offer_code: 'MONR-CpourToi' },
      ],
    }
    assert.equal(optionOffers(mixed, DEFAULT_CATALOGUE), undefined)
    assert.equal(await live.validateOption(mixed), false)
    assert.equal(await live.validateOption({ ...standard, delivery_type: 'pickup_point' }), false)
  })

  it('is priced at the cheapest offer quoted, with its carrier and delay, and the method keeps that offer', async () => {
    const lyon = context('fr', '69001')
    const price = await live.calculatePrice(standard, {}, lyon)
    assert.ok(quote('MONR-DomicileFrance', 'FR', '69001') < quote('POFR-ColissimoAccess', 'FR', '69001'))
    assert.equal(price.calculated_amount, quote('MONR-DomicileFrance', 'FR', '69001'))
    assert.deepEqual(price.boxtal_offer, {
      offer_code: 'MONR-DomicileFrance',
      carrier: 'Mondial Relay',
      service: 'Mondial Domicile France',
      delivery_days: 5,
    })

    // Without an offer named, the method gets the cheapest.
    const saved = await live.validateFulfillmentData(standard, {}, lyon)
    assert.deepEqual(saved, {
      offer_code: 'MONR-DomicileFrance',
      delivery_type: 'home',
      carrier: 'Mondial Relay',
      service: 'Mondial Domicile France',
    })
    assert.equal((await live.calculatePrice(standard, saved, lyon)).calculated_amount, price.calculated_amount)
    // One quotation per carrier, kept between the price and the choice.
    assert.equal(standIn.calls({ path: COTATION }).length, 2)
    // The label is prepared from the offer saved.
    assert.equal((await live.createFulfillment(saved)).data.offer_code, 'MONR-DomicileFrance')
  })

  it('leaves out an offer Boxtal does not quote, and is not offered when none is quoted', async () => {
    const lille = context('fr', '59000')
    standIn.setQuote('MONR-DomicileFrance', null)
    const price = await live.calculatePrice(standard, {}, lille)
    assert.equal(price.boxtal_offer.offer_code, 'POFR-ColissimoAccess')
    assert.equal(price.calculated_amount, quote('POFR-ColissimoAccess', 'FR', '59000'))

    standIn.setQuote('POFR-ColissimoAccess', null)
    const nice = context('fr', '06000')
    const none = await live.calculatePrice(standard, {}, nice)
    assert.equal(none.calculated_amount, undefined)
    assert.equal(none.boxtal_offer, undefined)
    await assert.rejects(live.validateFulfillmentData(standard, {}, nice), /not offered for the delivery address/)
  })

  it('serves a country with the offers listing it only', async () => {
    const berlin = await live.calculatePrice(europe, {}, context('de', '10117'))
    assert.equal(berlin.boxtal_offer.offer_code, 'POFR-ColissimoExpertInternational')
    assert.deepEqual(standIn.calls({ path: COTATION }).map(call => call.query.operator[0]), ['POFR'])
    assert.equal((await live.validateFulfillmentData(europe, {}, context('de', '10117'))).offer_code, 'POFR-ColissimoExpertInternational')
    assert.equal((await live.calculatePrice(europe, {}, context('pt', '1100-148'))).calculated_amount, undefined)
  })

  it('prefers a quoted offer to one that could not be asked, whatever the latter\'s fallback', async () => {
    fail('POFR', { kind: 'status', status: 503 })
    const price = await live.calculatePrice({
      ...standard,
      offers: [
        { offer_code: 'POFR-ColissimoAccess', fallback_amount: 1 },
        { offer_code: 'MONR-DomicileFrance' },
      ],
    }, {}, context('fr', '13001'))
    assert.equal(price.boxtal_offer.offer_code, 'MONR-DomicileFrance')
    assert.equal(price.calculated_amount, quote('MONR-DomicileFrance', 'FR', '13001'))
  })

  it('falls back, when nothing is quoted, to the first offer listed that could not be asked, without a delay', async () => {
    const nantes = context('fr', '44000')
    fail('MONR', { kind: 'hang' })
    fail('POFR', { kind: 'status', status: 503 })
    const price = await live.calculatePrice(standard, {}, nantes)
    assert.equal(price.calculated_amount, 8)
    assert.deepEqual(price.boxtal_offer, { offer_code: 'POFR-ColissimoAccess', carrier: 'Colissimo', service: 'Colissimo Domicile - sans signature' })
    assert.equal((await live.validateFulfillmentData(standard, {}, nantes)).offer_code, 'POFR-ColissimoAccess')

    // Colissimo refused to quote (not sold): the next one, at the option's fallback.
    const rennes = context('fr', '35000')
    fail('POFR', { kind: 'status', status: 422 })
    fail('MONR', { kind: 'status', status: 503 })
    const next = await live.calculatePrice(standard, {}, rennes)
    assert.deepEqual([next.boxtal_offer.offer_code, next.calculated_amount], ['MONR-DomicileFrance', 12])

    // Colissimo left out of Boxtal's answer: the same.
    const dijon = context('fr', '21000')
    standIn.setQuote('POFR-ColissimoAccess', null)
    fail('MONR', { kind: 'status', status: 503 })
    const other = await live.calculatePrice(standard, {}, dijon)
    assert.deepEqual([other.boxtal_offer.offer_code, other.calculated_amount], ['MONR-DomicileFrance', 12])
  })

  it('keeps a saved method at its offer when another becomes cheaper, and has no price once its offer is not quoted', async () => {
    const saved = {
      offer_code: 'MONR-DomicileFrance',
      delivery_type: 'home',
      carrier: 'Mondial Relay',
      service: 'Mondial Domicile France',
    }
    standIn.setQuote('POFR-ColissimoAccess', { taxInclusive: 2.5, days: 2 })
    const dijon = context('fr', '21000')
    const kept = await live.calculatePrice(standard, saved, dijon)
    assert.deepEqual([kept.boxtal_offer.offer_code, kept.calculated_amount], [
      'MONR-DomicileFrance',
      quote('MONR-DomicileFrance', 'FR', '21000'),
    ])
    // A new choice of the tier takes the then-cheapest.
    assert.equal((await live.validateFulfillmentData(standard, {}, dijon)).offer_code, 'POFR-ColissimoAccess')

    standIn.setQuote('MONR-DomicileFrance', null)
    assert.equal((await live.calculatePrice(standard, saved, context('fr', '38000'))).calculated_amount, undefined)
  })

  it('lists the offers quoted for the address beside its price, the cheapest first, and never one at its fallback', async () => {
    const mondialRelay = {
      offer_code: 'MONR-DomicileFrance',
      carrier: 'Mondial Relay',
      service: 'Mondial Domicile France',
      delivery_days: 5,
    }
    const colissimo = {
      offer_code: 'POFR-ColissimoAccess',
      carrier: 'Colissimo',
      service: 'Colissimo Domicile - sans signature',
      delivery_days: 2,
    }
    const listed = async postalCode => (await live.calculatePrice(standard, {}, context('fr', postalCode))).boxtal_offers
    assert.deepEqual(await listed('69005'), [
      {
        ...mondialRelay,
        amount: quote('MONR-DomicileFrance', 'FR', '69005'),
      },
      {
        ...colissimo,
        amount: quote('POFR-ColissimoAccess', 'FR', '69005'),
      },
    ])

    // At equal prices, the order of the option.
    standIn.setQuote('MONR-DomicileFrance', { taxInclusive: 6, days: 5 })
    standIn.setQuote('POFR-ColissimoAccess', { taxInclusive: 6, days: 2 })
    assert.deepEqual((await listed('69006')).map(offer => offer.offer_code), ['POFR-ColissimoAccess', 'MONR-DomicileFrance'])

    standIn.setQuote('MONR-DomicileFrance', null)
    assert.deepEqual((await listed('69007')).map(offer => offer.offer_code), ['POFR-ColissimoAccess'])

    fail('MONR', { kind: 'status', status: 503 })
    fail('POFR', { kind: 'status', status: 503 })
    assert.equal(await listed('69008'), undefined)
  })

  it('takes the offer the caller names, says when a buyer chose it, and prices and prepares that one', async () => {
    const tours = context('fr', '37000')
    const colissimo = {
      offer_code: 'POFR-ColissimoAccess',
      delivery_type: 'home',
      carrier: 'Colissimo',
      service: 'Colissimo Domicile - sans signature',
    }
    const chosen = await live.validateFulfillmentData(standard, { offer_code: 'POFR-ColissimoAccess', offer_chosen: true, carrier: 'Made up' }, tours)
    assert.deepEqual(chosen, { ...colissimo, offer_chosen: true })
    assert.equal((await live.calculatePrice(standard, chosen, tours)).calculated_amount, quote('POFR-ColissimoAccess', 'FR', '37000'))
    assert.equal((await live.createFulfillment(chosen)).data.offer_code, 'POFR-ColissimoAccess')

    // Named without a buyer's choice: the same offer, without the mark; the mark alone names nothing.
    assert.deepEqual(await live.validateFulfillmentData(standard, { offer_code: 'POFR-ColissimoAccess', offer_chosen: 'yes' }, tours), colissimo)
    assert.deepEqual(await live.validateFulfillmentData(standard, { offer_chosen: true }, tours), {
      offer_code: 'MONR-DomicileFrance',
      delivery_type: 'home',
      carrier: 'Mondial Relay',
      service: 'Mondial Domicile France',
    })
  })

  // Medusa 2.25.2 prices a method it adds once, with what the caller sent, and
  // keeps that amount: the offer named must be the one priced already then.
  it('prices what the caller sends, only the offer named, before any data is stored', async () => {
    const lyon = context('fr', '69001')
    const price = await live.calculatePrice(standard, { offer_code: 'POFR-ColissimoAccess' }, lyon)
    assert.equal(price.calculated_amount, quote('POFR-ColissimoAccess', 'FR', '69001'))
    assert.equal(price.boxtal_offer.offer_code, 'POFR-ColissimoAccess')
    assert.equal((await live.calculatePrice(standard, { offer_code: 'CHRP-Chrono13' }, lyon)).calculated_amount, undefined)

    // An option of one home offer sells that one, whatever the caller names.
    const { offers: _offers, ...shared } = standard
    const single = { ...shared, id: 'MONR-DomicileFrance', offer_code: 'MONR-DomicileFrance' }
    const own = await live.calculatePrice(single, { offer_code: 'POFR-ColissimoAccess' }, lyon)
    assert.equal(own.calculated_amount, quote('MONR-DomicileFrance', 'FR', '69001'))
  })

  it('refuses a named offer the option does not have, does not serve the country with, or Boxtal does not quote', async () => {
    const refused = async (option, offer_code, cart) => {
      await assert.rejects(live.validateFulfillmentData(option, { offer_code, offer_chosen: true }, cart), /not offered for the delivery address/)
    }
    await refused(standard, 'CHRP-Chrono18', context('fr', '37100'))
    await refused(standard, 'made-up', context('fr', '37100'))
    await refused(europe, 'MONR-DomicileEurope', context('de', '10117'))
    standIn.setQuote('POFR-ColissimoAccess', null)
    await refused(standard, 'POFR-ColissimoAccess', context('fr', '37200'))
  })

  it('leaves a single-offer home option as it was: its method data, and no quotation to choose it', async () => {
    const legacy = {
      id: 'MONR-DomicileFrance',
      offer_code: 'MONR-DomicileFrance',
      delivery_type: 'home',
      carrier: 'Mondial Relay',
      service: 'Mondial Domicile France',
      fallback_amount: 7,
    }
    assert.deepEqual(await live.validateFulfillmentData(legacy, {}, context('fr', '51100')), { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' })
    assert.equal(standIn.calls({ path: COTATION }).length, 0)
  })
})

it('an option is retired by the retiring rule alone, whatever its other rules', () => {
  const available = { attribute: 'boxtal_available', operator: 'eq', value: 'true' }
  assert.equal(isRetiredOption([
    available,
    { id: 'sorul_1', ...BOXTAL_RETIRED_RULE },
  ]), true)
  assert.equal(isRetiredOption([available]), false)
  assert.equal(isRetiredOption([
    { ...BOXTAL_RETIRED_RULE, operator: 'ne' },
  ]), false)
  assert.equal(isRetiredOption([]), false)
  assert.equal(isRetiredOption(undefined), false)
})
