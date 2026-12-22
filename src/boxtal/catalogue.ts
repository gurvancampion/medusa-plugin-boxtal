/**
 * The curated catalogue of Boxtal offers a shop may sell. Each offer is one
 * Boxtal "shipping offer code" (Boxtal's public list: "Récupérer la liste des
 * codes d'offres de transport pour l'API v3") with how it delivers.
 */

/** How an offer reaches the buyer: to their address, or to a pickup point. */
export type BoxtalDeliveryType = 'home' | 'pickup_point'

export const DELIVERY_TYPES: readonly BoxtalDeliveryType[] = ['home', 'pickup_point']

export interface BoxtalOffer {
  /** Boxtal's shipping offer code, sent as `shippingOfferCode`. */
  code: string
  deliveryType: BoxtalDeliveryType
  /**
   * The pickup-point network the offer delivers to (Boxtal's
   * `ParcelPointNetworksEnum`, for example `MONR_NETWORK`). Pickup offers only.
   */
  network?: string
  /** Carrier and service, as Boxtal names them. Labels, not translated. */
  carrier: string
  service: string
  /**
   * The parcel limits of the offer, when the shop knows them. A purchase
   * whose parcel exceeds one is refused before anything is sent. Boxtal
   * publishes no machine-readable limits: the default catalogue declares
   * none.
   */
  limits?: BoxtalOfferLimits
}

/** Parcel limits of an offer, in Boxtal's units (kilograms, centimetres). */
export interface BoxtalOfferLimits {
  maxWeightKg?: number
  /** The longest side. */
  maxLengthCm?: number
  /** Length + width + height. */
  maxSumOfSidesCm?: number
}

const LIMIT_FIELDS = ['maxWeightKg', 'maxLengthCm', 'maxSumOfSidesCm'] as const

/**
 * The default catalogue: home and pickup offers that ship from France, each
 * quoted by Boxtal's test environment from Paris. Only offers
 * the sender drops off: the test environment also quotes offers the carrier
 * collects from the sender (Chronopost's "collecte", TNT, DHL, FedEx, UPS),
 * and the plugin's shipping order arranges no collection. Codes from
 * Boxtal's public offer code list. Networks: `MONR_NETWORK` and
 * `UPSE_NETWORK` as Boxtal's OpenAPI document names them;
 * `CHRP_SHOP_ONLY_NETWORK` and `POFR_NETWORK` as the test environment's
 * searches tag the Chrono2Shop and Colissimo points. Replace it with
 * the `catalogue` option.
 */
export const DEFAULT_CATALOGUE: readonly BoxtalOffer[] = [
  { code: 'MONR-DomicileFrance', deliveryType: 'home', carrier: 'Mondial Relay', service: 'Mondial Domicile France' },
  { code: 'MONR-DomicileEurope', deliveryType: 'home', carrier: 'Mondial Relay', service: 'Mondial Domicile Europe' },
  { code: 'POFR-ColissimoAccess', deliveryType: 'home', carrier: 'Colissimo', service: 'Colissimo Domicile - sans signature' },
  { code: 'POFR-ColissimoAccessInternational', deliveryType: 'home', carrier: 'Colissimo', service: 'Colissimo Access International' },
  { code: 'POFR-ColissimoExpertInternational', deliveryType: 'home', carrier: 'Colissimo', service: 'Colissimo Expert International' },
  { code: 'COPR-CoprRelaisDomicileNat', deliveryType: 'home', carrier: 'Colis Privé', service: 'Colis Privé Domicile' },
  { code: 'DLVG-DelivengoEasy', deliveryType: 'home', carrier: 'Delivengo', service: 'Delivengo easy' },
  { code: 'CHRP-Chrono18', deliveryType: 'home', carrier: 'Chronopost', service: 'Chrono18' },
  { code: 'CHRP-Chrono18BAL', deliveryType: 'home', carrier: 'Chronopost', service: 'Chrono18 boîte aux lettres' },
  { code: 'CHRP-Chrono13', deliveryType: 'home', carrier: 'Chronopost', service: 'Chrono13' },
  { code: 'CHRP-Chrono10', deliveryType: 'home', carrier: 'Chronopost', service: 'Chrono 10' },
  { code: 'CHRP-ChronoInternationalClassic', deliveryType: 'home', carrier: 'Chronopost', service: 'Chrono Classic' },
  { code: 'CHRP-ChronoInternationalColis', deliveryType: 'home', carrier: 'Chronopost', service: 'Chrono Express' },
  { code: 'MONR-CpourToi', deliveryType: 'pickup_point', network: 'MONR_NETWORK', carrier: 'Mondial Relay', service: 'Mondial Points Relais' },
  { code: 'MONR-CpourToiEurope', deliveryType: 'pickup_point', network: 'MONR_NETWORK', carrier: 'Mondial Relay', service: 'Mondial Points Relais - Europe' },
  { code: 'CHRP-Chrono2ShopDirect', deliveryType: 'pickup_point', network: 'CHRP_SHOP_ONLY_NETWORK', carrier: 'Chronopost', service: 'Chrono 2Shop Direct' },
  { code: 'CHRP-Chrono2ShopEurope', deliveryType: 'pickup_point', network: 'CHRP_SHOP_ONLY_NETWORK', carrier: 'Chronopost', service: 'Chrono 2Shop Europe' },
  { code: 'POFR-ColissimoPickupStation', deliveryType: 'pickup_point', network: 'POFR_NETWORK', carrier: 'Colissimo', service: 'Colissimo France Pickup' },
  { code: 'POFR-ColissimoPickupStationInternational', deliveryType: 'pickup_point', network: 'POFR_NETWORK', carrier: 'Colissimo', service: 'Colissimo International Pickup Station' },
  { code: 'UPSE-StandardAP', deliveryType: 'pickup_point', network: 'UPSE_NETWORK', carrier: 'UPS', service: 'UPS Standard Access Point' },
]

/**
 * Checks a catalogue and returns it, or throws a message naming the first
 * wrong entry: codes unique and non-empty, a known delivery type, a network
 * for pickup offers and none for home offers.
 */
export function validateCatalogue(catalogue: unknown): BoxtalOffer[] {
  if (!Array.isArray(catalogue) || catalogue.length === 0)
    throw new Error('the catalogue must be a non-empty array of offers')

  const seen = new Set<string>()
  return catalogue.map((entry: unknown, index) => {
    const offer = (entry ?? {}) as Partial<BoxtalOffer>
    const where = `catalogue entry ${index}`
    for (const field of ['code', 'carrier', 'service'] as const) {
      if (typeof offer[field] !== 'string' || !offer[field]!.trim())
        throw new Error(`${where} has no ${field}`)
    }
    if (seen.has(offer.code!))
      throw new Error(`${where} repeats the offer code ${offer.code}`)
    seen.add(offer.code!)
    if (!DELIVERY_TYPES.includes(offer.deliveryType as BoxtalDeliveryType))
      throw new Error(`${where} (${offer.code}) has deliveryType ${String(offer.deliveryType)}; expected one of ${DELIVERY_TYPES.join(', ')}`)
    if (offer.deliveryType === 'pickup_point' && (typeof offer.network !== 'string' || !offer.network.trim()))
      throw new Error(`${where} (${offer.code}) is a pickup_point offer without a network`)
    if (offer.deliveryType === 'home' && offer.network !== undefined)
      throw new Error(`${where} (${offer.code}) is a home offer with a network`)
    let limits: BoxtalOfferLimits | undefined
    if (offer.limits !== undefined) {
      if (!offer.limits || typeof offer.limits !== 'object')
        throw new Error(`${where} (${offer.code}) has limits that are not an object`)
      limits = {}
      for (const field of LIMIT_FIELDS) {
        const value = (offer.limits as Record<string, unknown>)[field]
        if (value === undefined)
          continue
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
          throw new Error(`${where} (${offer.code}) has a limit ${field} that is not a positive number`)
        limits[field] = value
      }
    }
    return {
      code: offer.code!,
      deliveryType: offer.deliveryType!,
      ...(offer.network ? { network: offer.network } : {}),
      carrier: offer.carrier!,
      service: offer.service!,
      ...(limits ? { limits } : {}),
    }
  })
}
