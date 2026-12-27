/**
 * Boxtal API v3 wire types, after Boxtal's OpenAPI document (version 3.1.0,
 * with the 3.2 point searches). Only what this package reads or sends.
 */

/** Every answer of the shipping API carries these. */
export interface BaseResponse {
  status: number
  timestamp: string
}

export interface Money {
  value: number
  currency: string
}

export type ShippingOrderStatus = 'PENDING' | 'REQUESTED' | 'CONFIRMED' | 'CANCELLED'

export interface ShippingOrder {
  id: string
  status: ShippingOrderStatus
  shipmentId?: string
  deliveryPriceExclTax?: Money | null
  insurancePriceExclTax?: Money | null
  estimatedDeliveryDate?: string
  expectedTakingOverDate?: string
}

export interface ShippingOrderResponse extends BaseResponse {
  content: ShippingOrder
}

export interface ShippingDocument {
  url: string
  type: 'LABEL' | 'PROFORMA' | 'CN23' | 'VOUCHER'
  format: 'PDF_A4' | 'PDF_10x15'
}

/**
 * Confirmed against Boxtal's test environment: the answer uses `content`
 * (`documents` stays typed as a fallback for the OpenAPI schema).
 */
export interface ShippingDocumentListResponse extends BaseResponse {
  content?: ShippingDocument[]
  documents?: ShippingDocument[]
}

export type PackageTrackingStatus
  = | 'ANNOUNCED'
    | 'SHIPPED'
    | 'IN_TRANSIT'
    | 'OUT_FOR_DELIVERY'
    | 'FAILED_ATTEMPT'
    | 'REACHED_DELIVERY_PICKUP_POINT'
    | 'DELIVERED'
    | 'RETURNED'
    | 'EXCEPTION'

export interface PackageTracking {
  status: PackageTrackingStatus
  packageId?: string
  packageExternalId?: string
  trackingNumber?: string
  packageTrackingUrl?: string
  trackingDateTime?: string
  isFinal?: boolean
  message?: string
  history?: unknown[]
}

export interface PackageTrackingListResponse extends BaseResponse {
  content: PackageTracking[]
}

/** `POST /iam/account-app/token`. */
export interface TokenResponse {
  accessToken: string
  tokenType: 'Bearer'
  expiresIn: number
}

/** The error body of a 4xx answer of the shipping API. */
export interface ErrorResponse extends BaseResponse {
  errors: {
    code: string
    parameters?: {
      code: string
      field?: string | null
      message?: string | null
      value?: string | number | boolean | null
      parameters?: string | string[] | null
    }[] | null
  }[]
}

/** `Contact`: Boxtal requires all four of first name, last name, email and phone. */
export interface Contact {
  firstName: string
  lastName: string
  email: string
  /** A mobile number, `+CCCNNNNNNN...` per Boxtal. */
  phone: string
  company?: string
}

/**
 * `Location`. Verified against Boxtal's test environment: `countryIsoCode`
 * is required (`country` is refused with 422 `ValidationException.NotBlank`).
 */
export interface Location {
  street: string
  number?: string
  city: string
  postalCode?: string
  countryIsoCode: string
  state?: string
}

export interface Address {
  type: 'RESIDENTIAL' | 'BUSINESS'
  contact: Contact
  location: Location
  additionalInformation?: string
}

export interface PackageContent {
  /** A content category id from `GET /content-category`. */
  id: string
  description: string
}

/** One parcel: kilograms to the gram, whole centimetres, longest side first. */
export interface Package {
  type: 'PARCEL'
  weight: number
  length: number
  width: number
  height: number
  value: Money
  /**
   * Verified against Boxtal's test environment: accepted on the package
   * (as well as on the shipment).
   */
  content: PackageContent
  externalId?: string
}

export interface Shipment {
  /** The caller's reference: this package sends the Medusa fulfilment id. */
  externalId: string
  fromAddress: Address
  toAddress: Address
  packages: Package[]
  pickupPointCode?: string
  dropoffPointCode?: string
}

/** `POST /shipping/v3.1/shipping-order`. */
export interface CreateShippingOrderRequest {
  shippingOfferCode: string
  shipment: Shipment
  labelType?: 'PDF_A4' | 'PDF_10x15'
  insured?: boolean
  expectedTakingOverDate?: string
}

/** `GET /shipping/v3.2/parcel-point-by-shipping-offer`: the points near a place where an offer delivers (`ARRIVAL`) or takes parcels (`DEPARTURE`). */
export interface ParcelPointByShippingOfferQuery {
  shippingOfferCode: string
  operationType: 'ARRIVAL' | 'DEPARTURE'
  /** Two letters. Required. */
  countryIsoCode: string
  /** Required where the country has postcodes. */
  postalCode?: string
  /** Required where the country has none. */
  city?: string
  /** The whole street line, house number included: Boxtal reads it there (`12 rue Imaginaire`, `Rathausstraße 15`). */
  street?: string
  /** Ignored by Boxtal's test environment, which then searches around the middle of the street: never sent. */
  number?: string
}

/** `OpeningPeriod`: `HH:MM` times. */
export interface OpeningPeriod {
  openingTime?: string
  closingTime?: string
}

export type ParcelPointWeekday = 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY'

/** `ParcelPointV2`. The schema types the code as a string with a number as its example, and the position's latitude and longitude as strings. */
export interface ParcelPoint {
  code: string | number
  name: string
  location: Partial<Location> & { position?: { latitude: string | number, longitude: string | number } }
  openingDays?: Partial<Record<ParcelPointWeekday, OpeningPeriod[]>>
  /** Boxtal's `ParcelPointNetworksEnum` values, such as `MONR_NETWORK`. */
  compatibleNetworks?: string[]
}

/** `NearbyParcelPointV2`. */
export interface NearbyParcelPoint {
  parcelPoint: ParcelPoint
  /** Metres from the place searched. */
  distanceFromSearchLocation?: number
}

/** `ParcelPointSearchResponseV2`. */
export interface ParcelPointSearchResponse extends BaseResponse {
  content: NearbyParcelPoint[]
}
