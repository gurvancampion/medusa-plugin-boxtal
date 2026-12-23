/**
 * The stand-in's answer to Boxtal's point search
 * (`GET /shipping/v3.2/parcel-point-by-shipping-offer`): made-up but
 * deterministic points, so that a test can compute the codes it expects
 * (`standInParcelPoints`). Not Boxtal's points: the names and the streets are
 * invented, around the centre of a real city.
 *
 * The pickup offers it knows, with their network and the countries it
 * pretends they serve: `STAND_IN_PICKUP_OFFERS`. An offer it does not know
 * as a pickup offer is refused (400, as Boxtal's test environment answers); a country
 * the offer does not serve answers no point. Eight points per place and
 * network, around a centre taken from the postcode (a few French
 * departments and European capitals; anything else from a hash), nearest
 * first; the networks' rings interleave, so that a search of several
 * networks mixes them. A street moves the place searched, never the points: it
 * lies next to one point of the innermost ring (`standInStreetIndex`), and a street
 * the stand-in does not know (`STAND_IN_UNKNOWN_STREET`) changes nothing, as
 * at Boxtal, which does not say so either. Austria has no point of any network (Boxtal's test
 * environment listed none there), Luxembourg Mondial Relay's only.
 */
import type { NearbyParcelPoint, OpeningPeriod, ParcelPointWeekday } from '../boxtal/types'

export interface StandInPickupOffer {
  network: string
  /** Upper-case country codes. */
  countries: readonly string[]
}

const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']

const EUROPE_WITHOUT_LU = ['BE', 'DE', 'ES', 'IT', 'NL', 'PL', 'PT']

export const STAND_IN_PICKUP_OFFERS: Readonly<Record<string, StandInPickupOffer>> = {
  'MONR-CpourToi': { network: 'MONR_NETWORK', countries: ['FR'] },
  'MONR-CpourToiEurope': { network: 'MONR_NETWORK', countries: ['BE', 'DE', 'ES', 'IT', 'LU', 'NL', 'PL', 'PT'] },
  'CHRP-Chrono2ShopDirect': { network: 'CHRP_SHOP_ONLY_NETWORK', countries: ['FR'] },
  'CHRP-Chrono2ShopEurope': { network: 'CHRP_SHOP_ONLY_NETWORK', countries: EUROPE_WITHOUT_LU },
  'POFR-ColissimoPickupStation': { network: 'POFR_NETWORK', countries: ['FR'] },
  'POFR-ColissimoPickupStationInternational': { network: 'POFR_NETWORK', countries: EUROPE_WITHOUT_LU },
  'UPSE-StandardAP': { network: 'UPSE_NETWORK', countries: EU },
}

/** The stand-in pickup offer of a code: an own entry only, so `constructor` or `toString` is no offer. */
export function standInPickupOffer(code: unknown): StandInPickupOffer | undefined {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(STAND_IN_PICKUP_OFFERS, code) ? STAND_IN_PICKUP_OFFERS[code] : undefined
}

/**
 * How each network's points differ: the letter before the point's number in
 * its code (`0` keeps the codes of the first stand-in, which served Mondial
 * Relay and UPS only), how much further its ring starts, and its shops' names.
 */
// `angleDeg` turns each network's ring so that no two networks' points sit on
// one spot of the map (a pin would hide another).
const NETWORK_STYLE: Record<string, { tag: string, offsetM: number, angleDeg: number, names?: readonly string[] }> = {
  MONR_NETWORK: { tag: '0', offsetM: 0, angleDeg: 0 },
  UPSE_NETWORK: { tag: '0', offsetM: 0, angleDeg: 0 },
  CHRP_SHOP_ONLY_NETWORK: { tag: 'C', offsetM: 70, angleDeg: 100, names: ['Relais imaginaire Alpha', 'Relais imaginaire Bravo', 'Relais imaginaire Charlie', 'Relais imaginaire Delta', 'Relais imaginaire Écho', 'Relais imaginaire Foxtrot', 'Relais imaginaire Golf', 'Relais imaginaire Hôtel'] },
  POFR_NETWORK: { tag: 'P', offsetM: 130, angleDeg: 250, names: ['Guichet fictif Un', 'Guichet fictif Deux', 'Guichet fictif Trois', 'Guichet fictif Quatre', 'Guichet fictif Cinq', 'Guichet fictif Six', 'Guichet fictif Sept', 'Guichet fictif Huit'] },
}
const styleOf = (network: string) => NETWORK_STYLE[network] ?? { tag: '0', offsetM: 0, angleDeg: 0 }

/** The postcode's digits, as codes and searches read it: an all-zero one (`00000`, `00-000`, `0000 AA`) is a placeholder with no point. */
function postcodeDigits(postalCode: string): string {
  return postalCode.replace(/\D/g, '')
}
const isPlaceholderPostcode = (postalCode: string) => /^0+$/.test(postcodeDigits(postalCode))

/** How many points a search answers. */
export const STAND_IN_POINTS_PER_SEARCH = 8

const CENTRES: Record<string, { latitude: number, longitude: number, city: string }> = {
  'FR-75': { latitude: 48.8566, longitude: 2.3522, city: 'Paris' },
  'FR-69': { latitude: 45.764, longitude: 4.8357, city: 'Lyon' },
  'FR-13': { latitude: 43.2965, longitude: 5.3698, city: 'Marseille' },
  'FR-33': { latitude: 44.8378, longitude: -0.5792, city: 'Bordeaux' },
  'FR-31': { latitude: 43.6047, longitude: 1.4442, city: 'Toulouse' },
  'FR-59': { latitude: 50.6292, longitude: 3.0573, city: 'Lille' },
  'FR-44': { latitude: 47.2184, longitude: -1.5536, city: 'Nantes' },
  'FR-67': { latitude: 48.5734, longitude: 7.7521, city: 'Strasbourg' },
  'FR-06': { latitude: 43.7102, longitude: 7.262, city: 'Nice' },
  'FR-35': { latitude: 48.1173, longitude: -1.6778, city: 'Rennes' },
  'FR-92': { latitude: 48.8924, longitude: 2.2069, city: 'Nanterre' },
  'BE': { latitude: 50.8503, longitude: 4.3517, city: 'Bruxelles' },
  'LU': { latitude: 49.6116, longitude: 6.1319, city: 'Luxembourg' },
  'NL': { latitude: 52.3676, longitude: 4.9041, city: 'Amsterdam' },
  'ES': { latitude: 40.4168, longitude: -3.7038, city: 'Madrid' },
  'PT': { latitude: 38.7223, longitude: -9.1393, city: 'Lisboa' },
  'DE': { latitude: 52.52, longitude: 13.405, city: 'Berlin' },
  'AT': { latitude: 48.2082, longitude: 16.3738, city: 'Wien' },
  'IT': { latitude: 41.9028, longitude: 12.4964, city: 'Roma' },
  'PL': { latitude: 52.2297, longitude: 21.0122, city: 'Warszawa' },
}

const NAMES = [
  'Bazar Imaginaire',
  'Kiosque Exemple',
  'Épicerie Centrale',
  'Pressing Fictif',
  'Librairie Inventée',
  'Fleuriste Témoin',
  'Café Factice',
  'Supérette Modèle',
]

const STREETS = ['rue Imaginaire', 'avenue de l\'Exemple', 'rue du Modèle', 'boulevard Fictif', 'rue des Essais', 'place Inventée', 'rue du Témoin', 'quai Factice']

const hash = (text: string) => {
  let value = 2166136261
  for (const char of text) {
    value ^= char.codePointAt(0)!
    value = Math.imul(value, 16777619) >>> 0
  }
  return value
}

/** The centre of a search: a known city of the postcode's department or of the country, else a point from a hash. */
function centreOf(country: string, postalCode: string, city: string | undefined) {
  const known = CENTRES[`${country}-${postalCode.slice(0, 2)}`] ?? (country !== 'FR' ? CENTRES[country] : undefined)
  if (known)
    return { ...known, city: city || known.city }
  const seed = hash(`${country}|${postalCode}|${(city ?? '').toLowerCase()}`)
  return {
    latitude: 43.5 + (seed % 6000) / 1000,
    longitude: -1 + ((seed >>> 13) % 8000) / 1000,
    city: city || 'Ville',
  }
}

const WEEKDAYS: readonly ParcelPointWeekday[] = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']

function openingDays(index: number): Partial<Record<ParcelPointWeekday, OpeningPeriod[]>> {
  const days: Partial<Record<ParcelPointWeekday, OpeningPeriod[]>> = {}
  for (const day of WEEKDAYS) {
    if (day === 'SUNDAY')
      days[day] = index % 3 === 0 ? [{ openingTime: '09:00', closingTime: '12:30' }] : []
    else if (day === 'SATURDAY')
      days[day] = [{ openingTime: '09:00', closingTime: '13:00' }]
    else if (index % 2 === 0)
      days[day] = [{ openingTime: '09:00', closingTime: '12:30' }, { openingTime: '14:00', closingTime: '19:00' }]
    else
      days[day] = [{ openingTime: '07:30', closingTime: '20:00' }]
  }
  return days
}

/**
 * The code of the `index`-th point (0 to 7) of a search: the country, the
 * postcode's digits, the network's letter (`0` for Mondial Relay and UPS,
 * `C` Chronopost, `P` Colissimo), the point's number.
 */
export function standInParcelPointCode(countryIsoCode: string, postalCode: string, index: number, city = '', network = 'MONR_NETWORK'): string {
  const digits = postcodeDigits(postalCode).slice(0, 5) || String(hash(city.toLowerCase()) % 100000).padStart(5, '0')
  return `${countryIsoCode.toUpperCase()}${digits}${styleOf(network).tag}${index + 1}`
}

/**
 * Whether `code` is a pickup point code the stand-in can list (a generated
 * code `<CC><digits>01..08`, excluding empty all-zero postcodes such as
 * `00000`, and in a country the offer serves when `shippingOfferCode` is a
 * stand-in pickup offer, with that offer's network letter; false for any other
 * offer code). Used by `POST /shipping-order` to refuse never-listed
 * codes like `999999` independently of `withdrawParcelPoint`.
 */
export function isStandInParcelPointCode(code: string, shippingOfferCode?: string): boolean {
  const match = code.match(/^([A-Z]{2})(\d{1,5})([0CP])([1-8])$/)
  if (!match)
    return false
  const [, country, digits, tag] = match
  if (/^0+$/.test(digits!))
    return false
  const offer = shippingOfferCode === undefined ? undefined : standInPickupOffer(shippingOfferCode)
  // A point with an offer that is no stand-in pickup offer (a home offer, a malformed code): refused, never thrown.
  if (shippingOfferCode !== undefined && !offer)
    return false
  if (offer)
    return offer.countries.includes(country!) && styleOf(offer.network).tag === tag
  return true
}

/** A street the stand-in does not know, by a word in it: `12 rue Introuvable`. */
export const STAND_IN_UNKNOWN_STREET = /introuvable|unknown/i
/** A street of the town outside any postcode searched, by a word in it: known in a search without a postcode only, as Boxtal looks for a street inside the postcode it is given. */
export const STAND_IN_OTHER_POSTCODE_STREET = /ailleurs|elsewhere/i

/** Which point (0 to 7) of the innermost ring (Mondial Relay's and UPS's) a street line is next to: house number included, without case or extra spaces. */
export function standInStreetIndex(street: string): number {
  return hash(street.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()) % STAND_IN_POINTS_PER_SEARCH
}

/** Where the `index`-th point of a ring sits, in metres north and east of the centre: each a little further, 180 m, 330 m... */
function ringPosition(index: number, style: { offsetM: number, angleDeg: number }) {
  const distance = 180 + style.offsetM + index * 150
  const angle = ((index * 137.5 + style.angleDeg) * Math.PI) / 180
  return { distance, north: distance * Math.cos(angle), east: distance * Math.sin(angle) }
}

/**
 * The points the stand-in answers for a search, nearest first; `withdrawn`
 * codes are left out (a point that closed). Returns `[]` for an unserved
 * country or an all-zero bogus postcode (`00000`, as Boxtal's test environment).
 * Undefined when the offer is not one of `STAND_IN_PICKUP_OFFERS`.
 */
export function standInParcelPoints(input: {
  shippingOfferCode: string
  countryIsoCode: string
  postalCode?: string
  city?: string
  /** The street line. Boxtal's `number` is not read, as at Boxtal. */
  street?: string
  withdrawn?: ReadonlySet<string>
}): NearbyParcelPoint[] | undefined {
  const offer = standInPickupOffer(input.shippingOfferCode)
  if (!offer)
    return undefined
  const country = input.countryIsoCode.toUpperCase()
  if (!offer.countries.includes(country))
    return []
  const postalCode = (input.postalCode ?? '').trim()
  if (postalCode && isPlaceholderPostcode(postalCode))
    return []
  const centre = centreOf(country, postalCode, input.city?.trim())
  const style = styleOf(offer.network)
  const street = input.street?.trim()
  // 30 m further out than its point, so that no other network's point is closer.
  const known = !!street && !STAND_IN_UNKNOWN_STREET.test(street) && !(postalCode && STAND_IN_OTHER_POSTCODE_STREET.test(street))
  const door = known ? ringPosition(standInStreetIndex(street), { offsetM: 30, angleDeg: 0 }) : undefined
  const points: NearbyParcelPoint[] = []
  for (let index = 0; index < STAND_IN_POINTS_PER_SEARCH; index++) {
    const code = standInParcelPointCode(country, postalCode, index, input.city, offer.network)
    if (input.withdrawn?.has(code))
      continue
    // Each network's ring starts a little further and turns a little.
    const { distance, north, east } = ringPosition(index, style)
    const latitude = centre.latitude + north / 111_320
    const longitude = centre.longitude + east / (111_320 * Math.cos((centre.latitude * Math.PI) / 180))
    points.push({
      parcelPoint: {
        code,
        name: `${(style.names ?? NAMES)[index % NAMES.length]}`,
        location: {
          street: `${2 + index * 7} ${STREETS[index % STREETS.length]!}`,
          city: centre.city,
          postalCode: postalCode || undefined,
          countryIsoCode: country,
          position: { latitude: Math.round(latitude * 1e6) / 1e6, longitude: Math.round(longitude * 1e6) / 1e6 },
        },
        openingDays: openingDays(index),
        compatibleNetworks: [offer.network],
      },
      distanceFromSearchLocation: door ? Math.round(Math.hypot(north - door.north, east - door.east)) : distance,
    })
  }
  return points.sort((a, b) => a.distanceFromSearchLocation! - b.distanceFromSearchLocation!)
}
