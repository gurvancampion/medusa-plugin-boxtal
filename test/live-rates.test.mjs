// Live prices from Boxtal's API v1 quotation: the XML reading, the parcel,
// the options, and `BoxtalLiveRates` against the stand-in (cache, fallback),
// on the built output (`pnpm build` first). Loopback only.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const {
  BoxtalLiveRates,
  BoxtalNoPriceError,
  BoxtalQuoteClient,
  BoxtalQuoteError,
  cotationQuery,
  DEFAULT_QUOTE_ITEM,
  parseCotation,
  quoteParcel,
  TtlCache,
  v1OfferOf,
  validateBoxtalPluginOptions,
  validateLiveRates,
} = require('../.medusa/server/src/boxtal/index.js')
const { startBoxtalStandIn, standInQuotePrice } = require('../.medusa/server/src/stand-in/index.js')

const V3 = { accessKey: 'made-up-v3-access-key', secretKey: 'made-up-v3-secret-key' }
const V1 = { accessKey: 'made-up-v1-access-key', secretKey: 'made-up-v1-secret-key' }

const UNITS = { weightUnit: 'g', dimensionUnit: 'cm', defaultItem: DEFAULT_QUOTE_ITEM }
const ORIGIN = { countryCode: 'fr', postalCode: '75011', city: 'Paris' }
const PARIS = { countryCode: 'fr', postalCode: '75001', city: 'Paris' }

describe('reading a quotation (parseCotation)', () => {
  it('reads each offer\'s carrier, service and prices from child elements, as Boxtal\'s PHP library does', () => {
    const offers = parseCotation(`<?xml version="1.0" encoding="UTF-8"?>
      <cotation><shipment>
        <offer><mode>COM</mode><operator><code>MONR</code><label>Mondial Relay</label></operator>
          <service><code>DomicileFrance</code><label>Domicile</label></service>
          <price><currency>EUR</currency><tax-exclusive>6.00</tax-exclusive><tax-inclusive>7.20</tax-inclusive></price></offer>
        <offer><operator><code>POFR</code></operator><service><code>ColissimoAccess</code></service>
          <price><currency>EUR</currency><tax-exclusive>8,10</tax-exclusive><tax-inclusive>9,72</tax-inclusive></price></offer>
      </shipment></cotation>`)

    assert.deepEqual(offers, [
      {
        operator: 'MONR',
        service: 'DomicileFrance',
        currency: 'EUR',
        taxExclusive: 6,
        taxInclusive: 7.2,
      },
      {
        operator: 'POFR',
        service: 'ColissimoAccess',
        currency: 'EUR',
        taxExclusive: 8.1,
        taxInclusive: 9.72,
      },
    ])
  })

  it('reads the delivery estimate an offer gives: its collection and delivery dates, as the test environment answers them', () => {
    const offers = parseCotation(`<cotation><shipment>
      <offer><operator><code>CHRP</code></operator><service><code>Chrono18</code></service>
        <price><currency>EUR</currency><tax-exclusive>16.00</tax-exclusive><tax-inclusive>19.20</tax-inclusive></price>
        <collection><type><code>POST_OFFICE</code><label>Dépôt en bureau de poste</label></type><date>2026-12-21</date><label>x</label></collection>
        <delivery><type><code>HOME</code><label>Livraison à domicile</label></type><date>2026-12-22</date><time>18:00</time><label>y</label></delivery></offer>
      <offer><operator><code>MONR</code></operator><service><code>DomicileEurope</code></service>
        <price><currency>EUR</currency><tax-inclusive>10.66</tax-inclusive></price>
        <collection><date>2026-12-21</date></collection><delivery><date>2026-12-31</date></delivery></offer>
      <offer><operator><code>POFR</code></operator><service><code>ColissimoAccess</code></service>
        <price><currency>EUR</currency><tax-inclusive>9.73</tax-inclusive></price>
        <delivery><date>not a date</date></delivery></offer>
    </shipment></cotation>`)

    assert.deepEqual(offers.map(offer => offer.delivery), [
      {
        collection_date: '2026-12-21',
        delivery_date: '2026-12-22',
        delivery_time: '18:00',
        days: 1,
      },
      { collection_date: '2026-12-21', delivery_date: '2026-12-31', days: 10 },
      undefined,
    ])
  })

  it('reads prices given as attributes of <price> too', () => {
    const offers = parseCotation('<cotation><shipment><offer><operator><code>MONR</code></operator><service><code>DomicileEurope</code></service><price currency="EUR" tax-exclusive="10.50" tax-inclusive="12.60"/></offer></shipment></cotation>')

    assert.deepEqual(offers, [
      {
        operator: 'MONR',
        service: 'DomicileEurope',
        currency: 'EUR',
        taxExclusive: 10.5,
        taxInclusive: 12.6,
      },
    ])
  })

  it('gives no estimate for a date that is no day of the calendar, or a delivery before the collection', () => {
    const estimate = (collected, delivered) => parseCotation(`<cotation><shipment><offer>
      <operator><code>CHRP</code></operator><service><code>Chrono18</code></service><price><tax-inclusive>14</tax-inclusive></price>
      <collection><date>${collected}</date></collection><delivery><date>${delivered}</date></delivery></offer></shipment></cotation>`)[0].delivery

    for (const [collected, delivered] of [
      ['2026-02-01', '2026-02-31'],
      ['2026-02-29', '2026-03-02'],
      ['2026-04-31', '2026-05-02'],
      ['2026-13-01', '2026-13-02'],
      ['2026-12-21', '2026-12-20'],
    ])
      assert.equal(estimate(collected, delivered), undefined, `${collected} to ${delivered}`)
    assert.equal(estimate('2028-02-28', '2028-02-29').days, 1)
  })

  it('gives the delivery time only when it is a time of the day', () => {
    const time = text => parseCotation(`<cotation><shipment><offer>
      <operator><code>CHRP</code></operator><service><code>Chrono18</code></service><price><tax-inclusive>14</tax-inclusive></price>
      <collection><date>2026-12-21</date></collection><delivery><date>2026-12-22</date><time>${text}</time></delivery></offer></shipment></cotation>`)[0].delivery

    for (const valid of [
      '00:00',
      '09:30',
      '18:00',
      '19:59',
      '23:59',
    ])
      assert.equal(time(valid).delivery_time, valid)
    // The estimate itself stays: only the hour is left out.
    for (const invalid of [
      '99:99',
      '24:00',
      '18:60',
      '30:00',
      '9:30',
      '18:00:00',
      'noon',
    ])
      assert.deepEqual(time(invalid), { collection_date: '2026-12-21', delivery_date: '2026-12-22', days: 1 }, invalid)
  })

  it('leaves out an offer without a readable tax-inclusive price, and reads CDATA and entities', () => {
    const offers = parseCotation(`<cotation><shipment>
      <offer><operator><code>MONR</code></operator><service><code>A</code></service><price><tax-inclusive>free</tax-inclusive></price></offer>
      <offer><operator><code><![CDATA[UPSE]]></code></operator><service><code>Standard&amp;AP</code></service><price><tax-inclusive>11</tax-inclusive></price></offer>
    </shipment></cotation>`)

    assert.deepEqual(offers, [
      {
        operator: 'UPSE',
        service: 'Standard&AP',
        currency: 'EUR',
        taxInclusive: 11,
      },
    ])
  })

  it('reads an empty shipment as no offer', () => {
    assert.deepEqual(parseCotation('<cotation><shipment/></cotation>'), [])
  })

  it('refuses Boxtal\'s error document, another root, broken XML and a DOCTYPE', () => {
    assert.throws(() => parseCotation('<error><code>access_denied</code><message>No</message></error>'), error => error instanceof BoxtalQuoteError && error.kind === 'error' && /access_denied/.test(error.message))
    assert.throws(() => parseCotation('{"status":200}'), error => error instanceof BoxtalQuoteError && error.kind === 'malformed')
    assert.throws(() => parseCotation('<quote></quote>'), error => error instanceof BoxtalQuoteError && error.kind === 'malformed')
    assert.throws(() => parseCotation('<cotation><shipment></cotation>'), error => error instanceof BoxtalQuoteError && error.kind === 'malformed')
    assert.throws(() => parseCotation('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><cotation>&e;</cotation>'), error => error instanceof BoxtalQuoteError && error.kind === 'malformed')
  })
})

describe('the parcel of a cart (quoteParcel)', () => {
  it('adds up the weights in the shop\'s unit, keeps the longest length and width and stacks the heights', () => {
    assert.deepEqual(quoteParcel([
      {
        quantity: 2,
        weight: 400,
        length: 30,
        width: 25,
        height: 4,
      },
      {
        quantity: 1,
        weight: 250,
        length: 20,
        width: 40,
        height: 3,
      },
    ], UNITS), {
      weightKg: 1.1,
      lengthCm: 40,
      widthCm: 25,
      heightCm: 11,
    })
  })

  it('counts the default item (0.5 kg, 30 x 20 x 5 cm) for an item without a weight or all three dimensions', () => {
    assert.deepEqual(quoteParcel([
      { quantity: 1 },
    ], UNITS), {
      weightKg: 0.5,
      lengthCm: 30,
      widthCm: 20,
      heightCm: 5,
    })
    assert.deepEqual(quoteParcel([
      { quantity: 3, weight: null, length: 10 },
    ], UNITS), {
      weightKg: 1.5,
      lengthCm: 30,
      widthCm: 20,
      heightCm: 15,
    })
    assert.deepEqual(quoteParcel([
      { quantity: 1, weight: 300 },
      {
        quantity: 1,
        length: 10,
        width: 10,
        height: 2,
      },
    ], UNITS), {
      weightKg: 0.8,
      lengthCm: 30,
      widthCm: 20,
      heightCm: 7,
    })
  })

  it('takes a configured default item and other units', () => {
    const units = {
      weightUnit: 'kg',
      dimensionUnit: 'mm',
      defaultItem: {
        weightKg: 1,
        lengthCm: 10,
        widthCm: 10,
        heightCm: 10,
      },
    }
    assert.deepEqual(quoteParcel([
      {
        quantity: 1,
        weight: 0.25,
        length: 305,
        width: 200,
        height: 41,
      },
      { quantity: 1 },
    ], units), {
      weightKg: 1.3,
      lengthCm: 31,
      widthCm: 20,
      heightCm: 15,
    })
  })

  it('rounds the weight up to the next 100 g, never under 100 g', () => {
    assert.equal(quoteParcel([
      { quantity: 1, weight: 501 },
    ], UNITS).weightKg, 0.6)
    assert.equal(quoteParcel([
      { quantity: 1, weight: 500 },
    ], UNITS).weightKg, 0.5)
    assert.equal(quoteParcel([
      { quantity: 1, weight: 1 },
    ], UNITS).weightKg, 0.1)
  })

  it('prices an empty cart as one default item', () => {
    assert.deepEqual(quoteParcel([], UNITS), { ...DEFAULT_QUOTE_ITEM })
  })
})

describe('the quotation request (cotationQuery)', () => {
  it('maps the sender, the recipient, the parcel and the content code to Boxtal\'s API v1 parameters', () => {
    assert.deepEqual(cotationQuery({
      origin: ORIGIN,
      destination: { countryCode: 'de', postalCode: ' 10115 ', city: 'Berlin' },
      parcel: {
        weightKg: 1.2,
        lengthCm: 30,
        widthCm: 20,
        heightCm: 5,
      },
      contentCode: '10150',
      senderType: 'entreprise',
      recipientType: 'particulier',
      collectionDate: '2026-12-19',
    }), {
      'expediteur.pays': 'FR',
      'expediteur.code_postal': '75011',
      'expediteur.ville': 'Paris',
      'expediteur.type': 'entreprise',
      'destinataire.pays': 'DE',
      'destinataire.code_postal': '10115',
      'destinataire.ville': 'Berlin',
      'destinataire.type': 'particulier',
      'colis_1.poids': '1.2',
      'colis_1.longueur': '30',
      'colis_1.largeur': '20',
      'colis_1.hauteur': '5',
      'code_contenu': '10150',
      'collecte': '2026-12-19',
      'delai': 'aucun',
    })
  })

  it('maps an offer code to its API v1 carrier and service, or to the configured pair', () => {
    assert.deepEqual(v1OfferOf('MONR-DomicileFrance'), { operator: 'MONR', service: 'DomicileFrance' })
    assert.deepEqual(v1OfferOf('POFR-ColissimoAccess'), { operator: 'POFR', service: 'ColissimoAccess' })
    assert.deepEqual(v1OfferOf('X-Y', {
      'X-Y': { operator: 'COPR', service: 'Other' },
    }), { operator: 'COPR', service: 'Other' })
    assert.equal(v1OfferOf('NODASH'), undefined)
  })
})

describe('the liveRates option', () => {
  it('takes the sender\'s time zone, Europe/Paris by default, and refuses one that does not exist', () => {
    assert.equal(validateLiveRates(undefined).timeZone, 'Europe/Paris')
    assert.equal(validateLiveRates({ timeZone: 'Asia/Hong_Kong' }).timeZone, 'Asia/Hong_Kong')
    assert.throws(() => validateLiveRates({ timeZone: 'Paris' }), /liveRates\.timeZone must be an IANA time zone/)
  })

  it('has defaults and no live quotation without keys', () => {
    assert.deepEqual(validateLiveRates(undefined), {
      defaultItem: {
        weightKg: 0.5,
        lengthCm: 30,
        widthCm: 20,
        heightCm: 5,
      },
      senderType: 'entreprise',
      recipientType: 'particulier',
      fallbackAmounts: {},
      offers: {},
      timeZone: 'Europe/Paris',
      timeoutMs: 4000,
      cacheTtlMs: 300_000,
      failureTtlMs: 30_000,
      cacheMaxEntries: 500,
    })
  })

  it('takes the keys with an API v1 address and a content code', () => {
    const options = validateLiveRates({ ...V1, apiUrl: 'https://test.envoimoinscher.com/api/v1/', contentCode: '10150' })
    assert.deepEqual(options.live, { ...V1, apiUrl: 'https://test.envoimoinscher.com/api/v1', contentCode: '10150' })
    assert.equal(validateLiveRates({ ...V1, apiUrl: 'http://127.0.0.1:4010/api/v1', contentCode: '1' }).live.apiUrl, 'http://127.0.0.1:4010/api/v1')
  })

  it('takes Boxtal\'s production address only with allowProduction, as API v3\'s', () => {
    const production = { ...V1, apiUrl: 'https://www.envoimoinscher.com/api/v1', contentCode: '1' }
    for (const refused of [
      () => validateLiveRates(production),
      () => validateLiveRates(production, { allowProduction: false }),
    ])
      assert.throws(refused, /liveRates\.apiUrl points at Boxtal's production host, which is refused unless the option allowProduction is true/)
    assert.equal(validateLiveRates(production, { allowProduction: true }).live.apiUrl, 'https://www.envoimoinscher.com/api/v1')

    // Through the plugin's options, API v3 on the test environment or switched off.
    const options = {
      accessKey: 'a',
      secretKey: 'b',
      webhookSecret: 'c',
      apiUrl: 'https://api.boxtal.build',
      liveRates: production,
    }
    for (const refused of [
      options,
      { enabled: false, liveRates: production },
    ])
      assert.throws(() => validateBoxtalPluginOptions(refused), error => error.option === 'liveRates' && error.reason === 'production_not_allowed')
    assert.equal(validateBoxtalPluginOptions({ ...options, allowProduction: true }).liveRates.live.apiUrl, 'https://www.envoimoinscher.com/api/v1')
  })

  it('refuses one key without the other, a missing address or content code, another host, and credentials in the address', () => {
    assert.throws(() => validateLiveRates({ accessKey: 'a' }), /both accessKey and secretKey/)
    assert.throws(() => validateLiveRates({ ...V1, contentCode: '1' }), /apiUrl is missing/)
    assert.throws(() => validateLiveRates({ ...V1, apiUrl: 'http://127.0.0.1:1/api/v1' }), /contentCode is missing/)
    assert.throws(() => validateLiveRates({ ...V1, apiUrl: 'https://example.com/api/v1', contentCode: '1' }), /loopback http URL/)
    assert.throws(() => validateLiveRates({ ...V1, apiUrl: 'https://u:p@test.envoimoinscher.com/api/v1', contentCode: '1' }), error => /no credentials/.test(error.message) && !error.message.includes('u:p'))
    assert.throws(() => validateLiveRates({
      fallbackAmounts: { 'MONR-DomicileFrance': -1 },
    }), /fallbackAmounts\.MONR-DomicileFrance/)
    assert.throws(() => validateLiveRates({
      defaultItem: { weightKg: 0 },
    }), /defaultItem needs a positive number weightKg/)
    assert.throws(() => validateLiveRates({ senderType: 'company' }), /senderType must be one of/)
  })

  it('is checked with the plugin\'s options, naming the option and never a key', () => {
    assert.throws(
      () => validateBoxtalPluginOptions({
        enabled: false,
        liveRates: { accessKey: 'secret-value' },
      }),
      error => error.option === 'liveRates' && /liveRates needs both/.test(error.message) && !error.message.includes('secret-value'),
    )
    assert.equal(validateBoxtalPluginOptions({ enabled: false }).liveRates.timeoutMs, 4000)
  })
})

describe('the cache (TtlCache)', () => {
  it('forgets an entry after its time to live and keeps at most maxEntries, dropping the oldest', () => {
    let now = 0
    const cache = new TtlCache(2, () => now)
    cache.set('a', 1, 1000)
    cache.set('b', 2, 5000)
    now = 999
    assert.equal(cache.get('a'), 1)
    now = 1000
    assert.equal(cache.get('a'), undefined)
    cache.set('c', 3, 5000)
    cache.set('d', 4, 5000)
    assert.equal(cache.size, 2)
    assert.equal(cache.get('b'), undefined)
    assert.deepEqual([
      cache.get('c'),
      cache.get('d'),
    ], [3, 4])
    cache.set('e', 5, 0)
    assert.equal(cache.get('e'), undefined)
  })
})

describe('live prices against the stand-in (BoxtalLiveRates)', () => {
  let standIn
  let warnings
  let now
  const logger = {
    warn: message => warnings.push(message),
  }

  before(async () => {
    standIn = await startBoxtalStandIn({ ...V3, v1: V1 })
  })
  beforeEach(() => {
    standIn.reset()
    warnings = []
    now = Date.parse('2026-12-19T10:00:00Z')
  })
  after(() => standIn.close())

  const rates = (overrides = {}) => new BoxtalLiveRates({
    ...validateLiveRates({
      ...V1,
      apiUrl: `${standIn.url}/api/v1`,
      contentCode: '10150',
      timeoutMs: 300,
      ...overrides,
    }),
    weightUnit: 'g',
    dimensionUnit: 'cm',
  }, {
    logger,
    now: () => now,
  })
  const cotations = () => standIn.calls({ path: '/api/v1/cotation' })
  const expected = input => standInQuotePrice({
    operator: 'MONR',
    service: 'DomicileFrance',
    destinationCountry: 'FR',
    ...input,
  }).taxInclusive

  it('charges the offer\'s live tax-inclusive EUR price, from one authenticated GET with the route, the parcel and the carrier', async () => {
    const price = await rates().price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1, weight: 800 },
      ],
    })

    assert.deepEqual(price, {
      amount: expected({ destinationPostalCode: '75001', weightKg: 0.8 }),
      source: 'live',
      delivery: { collection_date: '2026-12-19', delivery_date: '2026-12-24', days: 5 },
    })
    const [call] = cotations()
    assert.equal(call.method, 'GET')
    assert.equal(call.authenticated, true)
    assert.deepEqual(Object.fromEntries(Object.entries(call.query).map(([name, [value]]) => [name, value])), {
      'expediteur.pays': 'FR',
      'expediteur.code_postal': '75011',
      'expediteur.ville': 'Paris',
      'expediteur.type': 'entreprise',
      'destinataire.pays': 'FR',
      'destinataire.code_postal': '75001',
      'destinataire.ville': 'Paris',
      'destinataire.type': 'particulier',
      'colis_1.poids': '0.8',
      'colis_1.longueur': '30',
      'colis_1.largeur': '20',
      'colis_1.hauteur': '5',
      'code_contenu': '10150',
      'collecte': '2026-12-19',
      'delai': 'aucun',
      'operator': 'MONR',
    })
    assert.deepEqual(warnings, [])
  })

  it('asks for the sender\'s calendar day: Paris\'s on both sides of midnight, in winter and in summer, or the time zone set', async () => {
    const collected = async (at, overrides) => {
      now = Date.parse(at)
      standIn.reset()
      await rates(overrides).price({
        offerCode: 'MONR-DomicileFrance',
        fallbackAmount: 7,
        origin: ORIGIN,
        destination: PARIS,
        items: [
          { quantity: 1 },
        ],
      })
      return cotations()[0].query.collecte[0]
    }

    // Winter time, UTC+1: midnight in Paris is 23:00 UTC.
    assert.equal(await collected('2026-12-20T22:59:59Z'), '2026-12-20')
    assert.equal(await collected('2026-12-20T23:00:00Z'), '2026-12-21')
    assert.equal(await collected('2026-12-21T00:30:00Z'), '2026-12-21')
    // Summer time, UTC+2: midnight in Paris is 22:00 UTC.
    assert.equal(await collected('2026-07-14T21:59:59Z'), '2026-07-14')
    assert.equal(await collected('2026-07-14T22:00:00Z'), '2026-07-15')
    assert.equal(await collected('2026-07-15T00:30:00Z'), '2026-07-15')
    // Another sender's time zone.
    assert.equal(await collected('2026-12-20T16:00:00Z', { timeZone: 'Asia/Hong_Kong' }), '2026-12-21')
  })

  it('keeps an answer, or a request in flight, for the two cities it was asked for only, whatever their case and spaces', async () => {
    const live = rates()
    const ask = (destination = PARIS, origin = ORIGIN) => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin,
      destination,
      items: [
        { quantity: 1 },
      ],
    })
    const asked = () => cotations().map(call => [call.query['expediteur.ville'][0], call.query['destinataire.ville'][0]])
    const first = { ...PARIS, postalCode: '27400', city: 'Louviers' }
    const second = { ...first, city: 'Acquigny' }

    assert.equal((await ask(first)).source, 'live')
    // Boxtal refuses the other commune of the same postcode: the first one's answer must not hide it.
    standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 422 })
    assert.equal((await ask(second)).reason, 'quotation_refused')
    assert.equal((await ask(first)).source, 'live')
    // The same city, written otherwise.
    assert.equal((await ask({ ...first, city: '  LOUVIERS ' })).source, 'live')
    // Another sender's city.
    await ask(first, { ...ORIGIN, city: 'Vincennes' })
    assert.deepEqual(asked(), [
      ['Paris', 'Louviers'],
      ['Paris', 'Acquigny'],
      ['Vincennes', 'Louviers'],
    ])

    // The same with the first request still waiting for its answer; a city holding the key's own separator is no other key.
    standIn.reset()
    standIn.script('GET', '/api/v1/cotation', { kind: 'delay', ms: 100 })
    const here = { ...PARIS, postalCode: '28000' }
    await Promise.all([
      ask({ ...here, city: 'A' }),
      ask({ ...here, city: 'B' }),
      ask({ ...here, city: 'a' }),
    ])
    assert.equal(cotations().length, 2)
  })

  it('takes the spellings of one city for one, accents, hyphens, dashes, apostrophes and spaces aside, and sends Boxtal the city as written', async () => {
    const live = rates()
    const ask = city => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: { ...PARIS, postalCode: '42000', city },
      items: [
        { quantity: 1 },
      ],
    })
    const asked = () => cotations().map(call => call.query['destinataire.ville'][0])
    const spellings = [
      'Saint-Etienne',
      'Saint Étienne',
      'Saint\u2013Étienne',
      'SAINT  ETIENNE',
      'Saint-E\u0301tienne',
      ' saint\u2014étienne ',
    ]

    assert.equal((await ask('Saint-Étienne')).source, 'live')
    for (const city of spellings)
      assert.equal((await ask(city)).source, 'live')
    // Another commune of the same postcode is another request.
    await ask('Saint-Priest-en-Jarez')
    assert.deepEqual(asked(), ['Saint-Étienne', 'Saint-Priest-en-Jarez'])

    // The same with the first request still waiting for its answer, apostrophes included.
    standIn.reset()
    standIn.script('GET', '/api/v1/cotation', { kind: 'delay', ms: 100 })
    const nearParis = city => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: { ...PARIS, postalCode: '94240', city },
      items: [
        { quantity: 1 },
      ],
    })
    await Promise.all([
      'L\'Haÿ-les-Roses',
      'L\u2019Hay les Roses',
      'l Haÿ – les – Roses',
      'L\u02BCHAY-LES-ROSES',
      'L\'Haÿ\u2011les\u2011Roses',
    ].map(nearParis))
    await nearParis('Chevilly-Larue')
    assert.equal(cotations().length, 2)
  })

  it('takes a city written with or without its ligatures, œ, æ and ß, for one, and sends Boxtal the city as written', async () => {
    const live = rates()
    const ask = (postalCode, city, countryCode = 'fr') => live.price({
      offerCode: countryCode === 'fr'
        ? 'MONR-DomicileFrance'
        : 'MONR-DomicileEurope',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: { countryCode, postalCode, city },
      items: [
        { quantity: 1 },
      ],
    })
    const asked = () => cotations().map(call => call.query['destinataire.ville'][0])

    for (const city of ['Vœuil-et-Giget', 'Voeuil et Giget', 'VŒUIL-ET-GIGET'])
      await ask('16400', city)
    for (const city of ['Lætitia', 'Laetitia'])
      await ask('20167', city)
    for (const city of ['Gießen', 'Giessen', 'GIESSEN'])
      await ask('35390', city, 'de')
    assert.deepEqual(asked(), ['Vœuil-et-Giget', 'Lætitia', 'Gießen'])
  })

  it('keeps an answer, or a request in flight, for the sender\'s day it was asked for only', async () => {
    const live = rates()
    const ask = () => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1 },
      ],
    })
    const collected = () => cotations().map(call => call.query.collecte[0])

    // One second before midnight in Paris, then midnight, well inside the five minutes.
    now = Date.parse('2026-12-20T22:59:59Z')
    assert.equal((await ask()).delivery.collection_date, '2026-12-20')
    now = Date.parse('2026-12-20T23:00:00Z')
    assert.equal((await ask()).delivery.collection_date, '2026-12-21')
    await ask()
    assert.deepEqual(collected(), ['2026-12-20', '2026-12-21'])

    // The same with the first request still waiting for its answer.
    standIn.reset()
    standIn.script('GET', '/api/v1/cotation', { kind: 'delay', ms: 100 })
    now = Date.parse('2026-12-21T22:59:59Z')
    const before = ask()
    now = Date.parse('2026-12-21T23:00:00Z')
    const after = ask()
    assert.equal((await before).delivery.collection_date, '2026-12-21')
    assert.equal((await after).delivery.collection_date, '2026-12-22')
    assert.deepEqual(collected().sort(), ['2026-12-21', '2026-12-22'])
  })

  it('gives no estimate for a delivery before today, the sender\'s day, and keeps the price', async () => {
    const ask = async (at, collected, delivered) => {
      now = Date.parse(at)
      const xml = `<cotation><shipment><offer><operator><code>MONR</code></operator><service><code>DomicileFrance</code></service>
        <price><currency>EUR</currency><tax-inclusive>7.20</tax-inclusive></price>
        <collection><date>${collected}</date></collection><delivery><date>${delivered}</date></delivery></offer></shipment></cotation>`
      const live = new BoxtalLiveRates({
        ...validateLiveRates({ ...V1, apiUrl: `${standIn.url}/api/v1`, contentCode: '10150' }),
        weightUnit: 'g',
        dimensionUnit: 'cm',
      }, {
        now: () => now,
        fetch: async () => new Response(xml),
      })
      return live.price({
        offerCode: 'MONR-DomicileFrance',
        fallbackAmount: 7,
        origin: ORIGIN,
        destination: PARIS,
        items: [
          { quantity: 1 },
        ],
      })
    }

    assert.deepEqual(await ask('2026-12-20T12:00:00Z', '2020-01-01', '2020-01-03'), { amount: 7.2, source: 'live' })
    assert.deepEqual(await ask('2026-12-20T23:30:00Z', '2026-12-19', '2026-12-20'), { amount: 7.2, source: 'live' })
    assert.equal((await ask('2026-12-20T22:30:00Z', '2026-12-19', '2026-12-20')).delivery.days, 1)
  })

  it('quotes a Dutch postcode in either spelling as its six characters, and offers nothing for four digits alone', async () => {
    const live = rates()
    const ask = postalCode => live.price({
      offerCode: 'MONR-DomicileEurope',
      fallbackAmount: 16,
      origin: ORIGIN,
      destination: { countryCode: 'NL', postalCode, city: 'Amsterdam' },
      items: [],
    })

    const spaced = await ask('1012 js')
    const compact = await ask('1012JS')
    const short = await ask('1012')

    assert.equal(spaced.source, 'live')
    assert.equal(compact.amount, spaced.amount)
    assert.deepEqual(short, { source: 'not_offered', reason: 'invalid_postcode' })
    assert.equal(cotations().length, 1)
    assert.equal(cotations()[0].query['destinataire.code_postal'][0], '1012JS')
    assert.deepEqual(warnings, [])
  })

  it('asks each carrier once, in parallel, and the carriers\' offers apart', async () => {
    const live = rates()
    standIn.script('GET', '/api/v1/cotation', { kind: 'delay', ms: 100 })
    const ask = offerCode => live.price({
      offerCode,
      fallbackAmount: 9,
      origin: ORIGIN,
      destination: PARIS,
      items: [],
    })

    const prices = await Promise.all([
      'MONR-CpourToi',
      'CHRP-Chrono2ShopDirect',
      'POFR-ColissimoPickupStation',
      'MONR-DomicileFrance',
    ].map(ask))

    assert.deepEqual(prices.map(price => price.source), ['live', 'live', 'live', 'live'])
    assert.deepEqual(cotations().map(call => call.query.operator[0]).sort(), ['CHRP', 'MONR', 'POFR'])
    assert.equal(prices[1].amount, standInQuotePrice({
      operator: 'CHRP',
      service: 'Chrono2ShopDirect',
      destinationCountry: 'FR',
      destinationPostalCode: '75001',
      weightKg: 0.5,
    }).taxInclusive)
  })

  it('changes the price with the destination postcode and the weight', async () => {
    const live = rates()
    const price = items => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: { countryCode: 'FR', postalCode: '13001', city: 'Marseille' },
      items,
    })

    const light = await price([
      { quantity: 1, weight: 500 },
    ])
    const heavy = await price([
      { quantity: 4, weight: 500 },
    ])
    const elsewhere = await live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1, weight: 500 },
      ],
    })

    assert.equal(light.amount, expected({ destinationPostalCode: '13001', weightKg: 0.5 }))
    assert.equal(heavy.amount, expected({ destinationPostalCode: '13001', weightKg: 2 }))
    assert.equal(elsewhere.amount, expected({ destinationPostalCode: '75001', weightKg: 0.5 }))
    assert.equal(new Set([light.amount, heavy.amount, elsewhere.amount]).size, 3)
  })

  it('picks the option\'s carrier and service among the offers of the route', async () => {
    const live = rates()
    const berlin = { countryCode: 'DE', postalCode: '10115', city: 'Berlin' }

    const colissimo = await live.price({
      offerCode: 'POFR-ColissimoAccess',
      fallbackAmount: 9,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1, weight: 1000 },
      ],
    })
    const europe = await live.price({
      offerCode: 'MONR-DomicileEurope',
      fallbackAmount: 16,
      origin: ORIGIN,
      destination: berlin,
      items: [
        { quantity: 1, weight: 1000 },
      ],
    })

    assert.equal(colissimo.amount, standInQuotePrice({
      operator: 'POFR',
      service: 'ColissimoAccess',
      destinationCountry: 'FR',
      destinationPostalCode: '75001',
      weightKg: 1,
    }).taxInclusive)
    assert.equal(europe.amount, standInQuotePrice({
      operator: 'MONR',
      service: 'DomicileEurope',
      destinationCountry: 'DE',
      destinationPostalCode: '10115',
      weightKg: 1,
    }).taxInclusive)
  })

  it('reuses a route\'s answer for five minutes, every offer in it, within the same weight bucket, and asks again after', async () => {
    const live = rates()
    const ask = (offerCode, weight) => live.price({
      offerCode,
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1, weight },
      ],
    })

    const first = await ask('MONR-DomicileFrance', 410)
    const sameBucket = await ask('MONR-DomicileFrance', 450)
    const otherOffer = await ask('MONR-CpourToi', 420)
    assert.equal(cotations().length, 1)
    assert.equal(sameBucket.amount, first.amount)
    assert.equal(otherOffer.source, 'live')

    now += 5 * 60_000 - 1
    await ask('MONR-DomicileFrance', 410)
    assert.equal(cotations().length, 1)
    now += 1
    await ask('MONR-DomicileFrance', 410)
    assert.equal(cotations().length, 2)
  })

  it('shares one request between callers asking for the same route at the same time', async () => {
    const live = rates()
    standIn.script('GET', '/api/v1/cotation', { kind: 'delay', ms: 100 })

    const prices = await Promise.all([1, 2, 3].map(() => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1, weight: 300 },
      ],
    })))

    assert.equal(cotations().length, 1)
    assert.deepEqual(prices.map(price => price.source), ['live', 'live', 'live'])
  })

  for (const [name, behaviour, reason] of [
    [
      'a quotation that times out',
      { kind: 'hang' },
      'timeout',
    ],
    [
      'a 500',
      { kind: 'status', status: 500 },
      'api_error',
    ],
    [
      'a dropped connection',
      { kind: 'drop' },
      'unreachable',
    ],
    [
      'Boxtal\'s error document',
      {
        kind: 'raw',
        status: 200,
        contentType: 'application/xml',
        body: '<error><code>x</code></error>',
      },
      'api_error',
    ],
    [
      'an answer that is not XML',
      { kind: 'malformed' },
      'malformed',
    ],
  ]) {
    it(`charges the fallback after ${name}, with a warning naming the reason`, async () => {
      standIn.script('GET', '/api/v1/cotation', behaviour)

      const price = await rates().price({
        offerCode: 'MONR-DomicileFrance',
        fallbackAmount: 7,
        origin: ORIGIN,
        destination: PARIS,
        items: [
          { quantity: 1, weight: 300 },
        ],
      })

      assert.deepEqual(price, { amount: 7, source: 'fallback', reason })
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], new RegExp(`offer MONR-DomicileFrance \\(${reason}\\); charging its fallback price of 7 EUR`))
      assert.ok(!warnings[0].includes(V1.secretKey))
    })
  }

  for (const status of [400, 422]) {
    it(`offers nothing, fallback or not, when Boxtal refuses to quote the shipment (HTTP ${status})`, async () => {
      standIn.script('GET', '/api/v1/cotation', {
        kind: 'raw',
        status,
        contentType: 'application/xml',
        body: '<error><code>validation</code><message>The shipment cannot be quoted.</message></error>',
      })

      const price = await rates().price({
        offerCode: 'MONR-DomicileFrance',
        fallbackAmount: 7,
        origin: ORIGIN,
        destination: PARIS,
        items: [
          { quantity: 1, weight: 300 },
        ],
      })

      assert.deepEqual(price, { source: 'not_offered', reason: 'quotation_refused' })
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], new RegExp(`Boxtal refused to quote the offer MONR-DomicileFrance \\(HTTP ${status}\\)`))
      assert.ok(!warnings[0].includes(V1.secretKey) && !warnings[0].includes(V1.accessKey))
    })
  }

  for (const status of [401, 403]) {
    it(`charges the fallback when Boxtal refuses the quotation keys (HTTP ${status}), logged as a configuration error`, async () => {
      standIn.script('GET', '/api/v1/cotation', { kind: 'status', status })

      const price = await rates().price({
        offerCode: 'MONR-DomicileFrance',
        fallbackAmount: 7,
        origin: ORIGIN,
        destination: PARIS,
        items: [
          { quantity: 1, weight: 300 },
        ],
      })

      assert.deepEqual(price, { amount: 7, source: 'fallback', reason: 'auth_error' })
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], new RegExp(`configuration error: Boxtal's API v1 refused the quotation keys \\(HTTP ${status}\\)`))
      assert.match(warnings[0], /charging its fallback price of 7 EUR/)
      assert.ok(!warnings[0].includes(V1.secretKey) && !warnings[0].includes(V1.accessKey))
    })
  }

  it('offers nothing for a Dutch postcode without its letters, with live prices off too', async () => {
    const off = new BoxtalLiveRates({
      ...validateLiveRates({}),
      weightUnit: 'g',
      dimensionUnit: 'cm',
    }, { logger })
    const amsterdam = postalCode => off.price({
      offerCode: 'MONR-DomicileEurope',
      fallbackAmount: 16,
      origin: ORIGIN,
      destination: { countryCode: 'NL', postalCode, city: 'Amsterdam' },
      items: [],
    })

    assert.deepEqual(await amsterdam('1012'), { source: 'not_offered', reason: 'invalid_postcode' })
    assert.deepEqual(await amsterdam('1012 JS'), { amount: 16, source: 'fallback', reason: 'live_rates_off' })
    assert.deepEqual(await amsterdam('1012js'), { amount: 16, source: 'fallback', reason: 'live_rates_off' })
  })

  it('offers nothing, fallback or not, when Boxtal answers without the offer: a route without it, or one it quotes nothing on', async () => {
    standIn.script('GET', '/api/v1/cotation', {
      kind: 'raw',
      status: 200,
      contentType: 'application/xml',
      body: '<cotation><shipment/></cotation>',
    })
    const live = rates()

    const empty = await live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [],
    })
    const italy = await live.price({
      offerCode: 'MONR-DomicileEurope',
      fallbackAmount: 16,
      origin: ORIGIN,
      destination: { countryCode: 'IT', postalCode: '20121', city: 'Milano' },
      items: [],
    })
    const abroad = await live.price({
      offerCode: 'MONR-DomicileEurope',
      fallbackAmount: 16,
      origin: { countryCode: 'DE', postalCode: '10115', city: 'Berlin' },
      destination: { countryCode: 'IT', postalCode: '00100', city: 'Roma' },
      items: [],
    })

    for (const price of [empty, italy, abroad])
      assert.deepEqual(price, { source: 'not_offered', reason: 'no_matching_offer' })
    assert.deepEqual(warnings, [])
  })

  it('does not ask again for thirty seconds after a failure, and asks again after', async () => {
    const live = rates()
    const ask = () => live.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [
        { quantity: 1, weight: 300 },
      ],
    })
    standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 503 })

    assert.equal((await ask()).source, 'fallback')
    assert.equal((await ask()).source, 'fallback')
    assert.equal(cotations().length, 1)
    now += 30_000
    assert.equal((await ask()).source, 'live')
    assert.equal(cotations().length, 2)
  })

  it('takes the plugin\'s fallback for the offer when the option has none, and throws when there is neither', async () => {
    standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 500 })
    standIn.script('GET', '/api/v1/cotation', { kind: 'status', status: 500 })

    const plugin = await rates({
      fallbackAmounts: { 'MONR-DomicileFrance': 8.5 },
      failureTtlMs: 0,
    }).price({
      offerCode: 'MONR-DomicileFrance',
      origin: ORIGIN,
      destination: PARIS,
      items: [],
    })
    const none = await rates({ failureTtlMs: 0 }).price({
      offerCode: 'MONR-DomicileFrance',
      origin: ORIGIN,
      destination: PARIS,
      items: [],
    }).catch(error => error)

    assert.deepEqual(plugin, { amount: 8.5, source: 'fallback', reason: 'api_error' })
    assert.ok(none instanceof BoxtalNoPriceError)
    assert.equal(none.reason, 'api_error')
  })

  it('asks nothing without keys, or before the address is complete, and charges the fallback without a warning', async () => {
    const off = new BoxtalLiveRates({
      ...validateLiveRates({}),
      weightUnit: 'g',
      dimensionUnit: 'cm',
    }, { logger })
    assert.equal(off.live, false)
    assert.deepEqual(await off.price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: PARIS,
      items: [],
    }), { amount: 7, source: 'fallback', reason: 'live_rates_off' })
    assert.deepEqual(await rates().price({
      offerCode: 'MONR-DomicileFrance',
      fallbackAmount: 7,
      origin: ORIGIN,
      destination: { countryCode: 'fr' },
      items: [],
    }), { amount: 7, source: 'fallback', reason: 'incomplete_address' })
    assert.deepEqual(cotations(), [])
    assert.deepEqual(warnings, [])
  })

  it('is refused by the stand-in with other keys or without the required parameters', async () => {
    const stranger = new BoxtalQuoteClient({
      apiUrl: `${standIn.url}/api/v1`,
      accessKey: V3.accessKey,
      secretKey: V3.secretKey,
      timeoutMs: 1000,
    })
    const refused = await stranger.quote({
      origin: ORIGIN,
      destination: PARIS,
      parcel: DEFAULT_QUOTE_ITEM,
      contentCode: '1',
      senderType: 'entreprise',
      recipientType: 'particulier',
      collectionDate: '2026-12-19',
    }).catch(error => error)
    assert.equal(refused.status, 401)
    assert.match(refused.body, /<UnauthorizedException>.*<error>unauthorized<\/error>/)

    const v1Headers = { authorization: `Basic ${Buffer.from(`${V1.accessKey}:${V1.secretKey}`).toString('base64')}` }
    const response = await fetch(`${standIn.url}/api/v1/cotation?expediteur.pays=FR`, {
      headers: v1Headers,
    })
    assert.equal(response.status, 400)
    const body = await response.text()
    assert.throws(() => parseCotation(body), error => error.kind === 'error' && /missing_parameter/.test(error.message))

    // Optional `operator` filter returns only matching carrier offers.
    const filtered = await fetch(`${standIn.url}/api/v1/cotation?expediteur.pays=FR&expediteur.code_postal=75001&destinataire.pays=FR&destinataire.code_postal=75002&colis_1.poids=0.5&code_contenu=40120&operator=MONR`, {
      headers: v1Headers,
    })
    assert.equal(filtered.status, 200)
    const monrOffers = parseCotation(await filtered.text())
    assert.equal(monrOffers.length, 2)
    assert.ok(monrOffers.every(offer => offer.operator === 'MONR'))

    // NL requires a 6-character postcode (4-digit `1012` returns 400; `1012JS` returns 200).
    const badNl = await fetch(`${standIn.url}/api/v1/cotation?expediteur.pays=FR&expediteur.code_postal=75001&destinataire.pays=NL&destinataire.code_postal=1012&colis_1.poids=0.5&code_contenu=40120`, {
      headers: v1Headers,
    })
    assert.equal(badNl.status, 400)
    const goodNl = await fetch(`${standIn.url}/api/v1/cotation?expediteur.pays=FR&expediteur.code_postal=75001&destinataire.pays=NL&destinataire.code_postal=1012JS&colis_1.poids=0.5&code_contenu=40120`, {
      headers: v1Headers,
    })
    assert.equal(goodNl.status, 200)
    assert.ok(parseCotation(await goodNl.text()).length > 0)
  })
})
