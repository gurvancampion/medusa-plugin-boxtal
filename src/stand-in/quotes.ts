/**
 * The stand-in's answer to Boxtal's API v1 quotation (`GET /api/v1/cotation`):
 * made-up but deterministic prices, so that a test can compute the price it
 * expects (`standInQuotePrice`). Not Boxtal's prices.
 *
 * From France only: to France, the French offers; to another country, the
 * European ones that serve it (as Boxtal's test environment quoted them from
 * Paris: no Mondial Relay home delivery to Italy or Poland, Colissimo
 * Access International to Belgium only, no Chronopost or Colissimo pickup to
 * Luxembourg or Portugal); from anywhere else, no offer at all (an empty
 * `<shipment/>`). A `operator` parameter keeps that carrier's offers only.
 * Each offer comes with its hand-over and delivery dates, `days` apart
 * (`<collection>` and `<delivery>`, as Boxtal's test environment writes them).
 * A price is a base plus a rate per kilogram plus a postcode surcharge (the
 * destination postcode's first two digits modulo 10, times 10 cents),
 * tax-exclusive; tax-inclusive adds 20 %.
 */
import { dayStart } from '../boxtal/calendar'

/** One offer the stand-in quotes: its API v1 carrier and service, and its made-up price. */
export interface StandInQuoteOffer {
  operator: string
  operatorLabel: string
  service: string
  serviceLabel: string
  base: number
  perKg: number
  /** Calendar days from hand-over to delivery. */
  days: number
  /** The destination countries it is quoted to (upper case); absent: every one of its list. */
  countries?: readonly string[]
}

/** What a test makes the stand-in quote for one offer: `null`, not quoted; else its price and delay (`setQuote`). */
export type StandInQuoteOverride = { taxInclusive: number, days?: number } | null

export const STAND_IN_DOMESTIC_OFFERS: readonly StandInQuoteOffer[] = [
  { operator: 'MONR', operatorLabel: 'Mondial Relay', service: 'DomicileFrance', serviceLabel: 'Mondial Domicile France', base: 4.9, perKg: 1.1, days: 5 },
  { operator: 'POFR', operatorLabel: 'Colissimo', service: 'ColissimoAccess', serviceLabel: 'Colissimo Domicile - sans signature', base: 6.5, perKg: 1.4, days: 2 },
  { operator: 'MONR', operatorLabel: 'Mondial Relay', service: 'CpourToi', serviceLabel: 'Mondial Points Relais', base: 3.9, perKg: 0.8, days: 4 },
  { operator: 'CHRP', operatorLabel: 'Chronopost', service: 'Chrono2ShopDirect', serviceLabel: '2Shop Direct', base: 3.5, perKg: 0.9, days: 2 },
  { operator: 'POFR', operatorLabel: 'Colissimo', service: 'ColissimoPickupStation', serviceLabel: 'Colissimo France Pickup', base: 4.3, perKg: 1, days: 2 },
  { operator: 'COPR', operatorLabel: 'Colis Privé', service: 'CoprRelaisDomicileNat', serviceLabel: 'Colis Privé Domicile', base: 5.6, perKg: 1.2, days: 4 },
  { operator: 'CHRP', operatorLabel: 'Chronopost', service: 'Chrono18', serviceLabel: 'Chrono18', base: 10, perKg: 1.5, days: 1 },
  { operator: 'CHRP', operatorLabel: 'Chronopost', service: 'Chrono13', serviceLabel: 'Chrono13', base: 14, perKg: 1.5, days: 1 },
]

const PICKUP_EUROPE = ['AT', 'BE', 'DE', 'ES', 'IT', 'NL', 'PL']

export const STAND_IN_EUROPE_OFFERS: readonly StandInQuoteOffer[] = [
  { operator: 'MONR', operatorLabel: 'Mondial Relay', service: 'DomicileEurope', serviceLabel: 'Mondial Domicile Europe', base: 9.9, perKg: 2, days: 6, countries: ['AT', 'BE', 'DE', 'ES', 'LU', 'NL', 'PT'] },
  { operator: 'MONR', operatorLabel: 'Mondial Relay', service: 'CpourToiEurope', serviceLabel: 'Mondial Points Relais - Europe', base: 7.9, perKg: 1.6, days: 5, countries: ['AT', 'BE', 'DE', 'ES', 'IT', 'LU', 'NL', 'PL', 'PT'] },
  { operator: 'UPSE', operatorLabel: 'UPS', service: 'StandardAP', serviceLabel: 'UPS Standard Access Point', base: 11.5, perKg: 2.2, days: 3 },
  { operator: 'CHRP', operatorLabel: 'Chronopost', service: 'Chrono2ShopEurope', serviceLabel: 'Chrono 2Shop Europe', base: 8.3, perKg: 1.7, days: 3, countries: PICKUP_EUROPE },
  { operator: 'POFR', operatorLabel: 'Colissimo', service: 'ColissimoPickupStationInternational', serviceLabel: 'Colissimo International Pickup Station', base: 5.2, perKg: 1.5, days: 3, countries: PICKUP_EUROPE },
  { operator: 'POFR', operatorLabel: 'Colissimo', service: 'ColissimoAccessInternational', serviceLabel: 'Colissimo Access International', base: 6.3, perKg: 1.8, days: 3, countries: ['BE'] },
  { operator: 'POFR', operatorLabel: 'Colissimo', service: 'ColissimoExpertInternational', serviceLabel: 'Colissimo Expert International', base: 10.5, perKg: 2, days: 3, countries: ['BE', 'DE', 'ES', 'IT'] },
  { operator: 'DLVG', operatorLabel: 'Delivengo', service: 'DelivengoEasy', serviceLabel: 'Delivengo easy', base: 12, perKg: 1, days: 8, countries: ['BE', 'DE', 'ES', 'IT'] },
  { operator: 'CHRP', operatorLabel: 'Chronopost', service: 'ChronoInternationalClassic', serviceLabel: 'Chrono Classic', base: 16, perKg: 2.2, days: 2, countries: ['BE', 'DE', 'DK', 'ES', 'IT', 'LU', 'NL', 'PL', 'PT', 'SI'] },
  { operator: 'CHRP', operatorLabel: 'Chronopost', service: 'ChronoInternationalColis', serviceLabel: 'Chrono Express', base: 26, perKg: 3, days: 1 },
]

const round2 = (value: number) => Math.round(value * 100) / 100

/** The offers quoted for a route: none unless the parcel leaves France. */
export function standInQuoteOffers(originCountry: string, destinationCountry: string): readonly StandInQuoteOffer[] {
  if (originCountry.toUpperCase() !== 'FR')
    return []
  const destination = destinationCountry.toUpperCase()
  return destination === 'FR'
    ? STAND_IN_DOMESTIC_OFFERS
    : STAND_IN_EUROPE_OFFERS.filter(offer => !offer.countries || offer.countries.includes(destination))
}

/**
 * The price the stand-in quotes for an offer, or undefined when it quotes no
 * such offer on the route. Amounts in EUR, major units, to the cent.
 */
export function standInQuotePrice(input: {
  operator: string
  service: string
  originCountry?: string
  destinationCountry: string
  destinationPostalCode: string
  weightKg: number
}): { taxExclusive: number, taxInclusive: number } | undefined {
  const offer = standInQuoteOffers(input.originCountry ?? 'FR', input.destinationCountry)
    .find(candidate => candidate.operator === input.operator && candidate.service === input.service)
  if (!offer)
    return undefined
  const prefix = Number.parseInt(input.destinationPostalCode.replace(/\D/g, '').slice(0, 2) || '0', 10)
  const taxExclusive = round2(offer.base + offer.perKg * input.weightKg + (prefix % 10) * 0.1)
  return { taxExclusive, taxInclusive: round2(taxExclusive * 1.2) }
}

const escape = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

/** Boxtal API v1's error document. */
export function quoteErrorXml(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<error><code>${escape(code)}</code><message>${escape(message)}</message></error>`
}

/** Boxtal API v1's 401 unauthorized XML document, confirmed against `test.envoimoinscher.com`. */
export function quoteUnauthorizedXml(): string {
  return '<UnauthorizedException><error>unauthorized</error><error_description>Full authentication is required to access this resource</error_description></UnauthorizedException>'
}

/**
 * Answers `GET /api/v1/cotation` from its query: 400 with an error document
 * when a required parameter is missing or wrong, else 200 with the offers
 * of the route (prices as child elements of `<price>`, as Boxtal's own PHP
 * library reads them).
 */
export function answerCotation(query: URLSearchParams, overrides: ReadonlyMap<string, StandInQuoteOverride> = new Map()): { status: number, xml: string } {
  const required = ['expediteur.pays', 'expediteur.code_postal', 'destinataire.pays', 'destinataire.code_postal', 'colis_1.poids', 'code_contenu']
  const missing = required.find(name => !query.get(name)?.trim())
  if (missing)
    return { status: 400, xml: quoteErrorXml('missing_parameter', `The parameter ${missing} is missing.`) }
  const weightKg = Number(query.get('colis_1.poids'))
  if (!Number.isFinite(weightKg) || weightKg <= 0)
    return { status: 400, xml: quoteErrorXml('invalid_parameter', 'The parameter colis_1.poids must be a positive number.') }

  const originCountry = query.get('expediteur.pays')!.trim().toUpperCase()
  const originPostalCode = query.get('expediteur.code_postal')!.trim()
  const destinationCountry = query.get('destinataire.pays')!.trim().toUpperCase()
  const destinationPostalCode = query.get('destinataire.code_postal')!.trim()
  // Confirmed against test.envoimoinscher.com: NL requires a full
  // 6-character postcode (`1012JS` or `1012 JS`), refusing 4-digit codes (`1012`).
  const nlPostcode = /^\d{4}\s?[A-Z]{2}$/i
  if (originCountry === 'NL' && !nlPostcode.test(originPostalCode))
    return { status: 400, xml: quoteErrorXml('invalid_parameter', 'Invalid NL postal code for expediteur.code_postal.') }
  if (destinationCountry === 'NL' && !nlPostcode.test(destinationPostalCode))
    return { status: 400, xml: quoteErrorXml('invalid_parameter', 'Invalid NL postal code for destinataire.code_postal.') }
  const asked = query.get('collecte')?.trim() ?? ''
  const collected = dayStart(asked) === undefined ? new Date().toISOString().slice(0, 10) : asked
  const operatorFilter = query.get('operator')?.trim().toUpperCase()
  const offers = standInQuoteOffers(originCountry, destinationCountry)
    .filter(offer => !operatorFilter || offer.operator.toUpperCase() === operatorFilter)
    .filter(offer => overrides.get(`${offer.operator}-${offer.service}`) !== null)
    .map((offer) => {
      const price = standInQuotePrice({ operator: offer.operator, service: offer.service, originCountry, destinationCountry, destinationPostalCode, weightKg })!
      const override = overrides.get(`${offer.operator}-${offer.service}`)
      if (override) {
        price.taxInclusive = override.taxInclusive
        price.taxExclusive = round2(override.taxInclusive / 1.2)
      }
      const delivered = new Date(Date.parse(`${collected}T00:00:00Z`) + (override?.days ?? offer.days) * 86_400_000).toISOString().slice(0, 10)
      return `<offer><mode>COM</mode><operator><code>${escape(offer.operator)}</code><label>${escape(offer.operatorLabel)}</label></operator>`
        + `<service><code>${escape(offer.service)}</code><label>${escape(offer.serviceLabel)}</label></service>`
        + `<price><currency>EUR</currency><tax-exclusive>${price.taxExclusive.toFixed(2)}</tax-exclusive><tax-inclusive>${price.taxInclusive.toFixed(2)}</tax-inclusive></price>`
        + `<collection><date>${collected}</date></collection><delivery><date>${delivered}</date></delivery></offer>`
    })
  return { status: 200, xml: `<?xml version="1.0" encoding="UTF-8"?>\n<cotation><shipment>${offers.join('')}</shipment></cotation>` }
}
