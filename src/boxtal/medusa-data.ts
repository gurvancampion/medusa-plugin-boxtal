/**
 * The shapes this package stores in Medusa's native records, kept as plain
 * data so that the host, its seed and its tests can share them without
 * importing Medusa.
 */
import type { BoxtalDeliveryType, BoxtalOffer } from './catalogue'
import type { BoxtalTrackingData } from './tracking'

/** The fulfilment provider's id: identifier `boxtal`, registered with id `boxtal`. */
export const BOXTAL_PROVIDER_ID = 'boxtal_boxtal'

/**
 * A shipping option's `data`, as `getFulfillmentOptions` lists it and the
 * admin stores it. Either one catalogue offer (`offer_code`; `id` is the
 * offer code), or several offers of one delivery type (`offers`): pickup
 * offers the buyer chooses among by choosing a point (`id` is
 * `BOXTAL_PICKUP_POINTS_OPTION_ID`), or home offers of which the cheapest
 * quoted for the address is sold (`id` is `BOXTAL_HOME_OPTION_ID`).
 */
export interface BoxtalOptionData {
  id: string
  /** The option's one offer. Absent on an option with `offers`. */
  offer_code?: string
  delivery_type: BoxtalDeliveryType
  network?: string
  carrier: string
  service: string
  /**
   * The flat EUR price (major units) a calculated option charges when no
   * live price can be had (`liveRates`). Set by the host on the option it
   * creates; wins over the plugin's `liveRates.fallbackAmounts`. On an
   * option with `offers`, the fallback of an offer that has none of its own.
   */
  fallback_amount?: number
  /**
   * The destination countries the option's offer serves (lower case, two
   * letters): outside them the option has no price, so it is not offered.
   * Absent: every country of the option's service zone.
   */
  countries?: string[]
  /**
   * The offers of an option of several carriers, in the shop's order of
   * preference: in a country, the option is offered when one of the offers
   * serving it is. A pickup option's points are those of these offers, and
   * its price is the chosen point's offer's. A home option is sold at its
   * cheapest quoted offer, or, when no quotation could be had, at the first
   * one listed.
   */
  offers?: BoxtalOptionOffer[]
}

/** One offer of an option of several carriers (`BoxtalOptionData.offers`). */
export interface BoxtalOptionOffer {
  offer_code: string
  /** The offer's own fallback price; else the option's `fallback_amount`. */
  fallback_amount?: number
  /** The destination countries the offer serves (lower case); absent: every country of the zone. */
  countries?: string[]
}

/**
 * The fulfilment option of delivery to a pickup point of several networks:
 * a shipping option whose data has this `id` lists its pickup offers in
 * `offers`.
 */
export const BOXTAL_PICKUP_POINTS_OPTION_ID = 'boxtal-pickup-points'

/**
 * The fulfilment option of home delivery by one of several carriers: a
 * shipping option whose data has this `id` lists its home offers in `offers`.
 * A host makes one shipping option per tier it sells ("Standard", "Express").
 */
export const BOXTAL_HOME_OPTION_ID = 'boxtal-home'

export function toOptionData(offer: BoxtalOffer): BoxtalOptionData {
  return {
    id: offer.code,
    offer_code: offer.code,
    delivery_type: offer.deliveryType,
    ...(offer.network ? { network: offer.network } : {}),
    carrier: offer.carrier,
    service: offer.service,
  }
}

/** The multi-network pickup option's data, with every pickup offer of `catalogue` (an empty list when it has none). */
export function toPickupPointsOptionData(catalogue: readonly BoxtalOffer[]): BoxtalOptionData {
  return {
    id: BOXTAL_PICKUP_POINTS_OPTION_ID,
    delivery_type: 'pickup_point',
    carrier: 'Boxtal',
    service: 'Pickup point, every network',
    offers: catalogue.filter(offer => offer.deliveryType === 'pickup_point').map(offer => ({ offer_code: offer.code })),
  }
}

/** The several-carrier home option's data, with every home offer of `catalogue` (an empty list when it has none). */
export function toHomeOptionData(catalogue: readonly BoxtalOffer[]): BoxtalOptionData {
  return {
    id: BOXTAL_HOME_OPTION_ID,
    delivery_type: 'home',
    carrier: 'Boxtal',
    service: 'Home delivery, several carriers',
    offers: catalogue.filter(offer => offer.deliveryType === 'home').map(offer => ({ offer_code: offer.code })),
  }
}

/** One offer of a shipping option, resolved against the catalogue. */
export interface ResolvedOptionOffer {
  offer: BoxtalOffer
  /** The offer's fallback price: its own, else the option's. */
  fallbackAmount?: number
  /** Lower case; undefined: every country of the zone. */
  countries?: string[]
}

const COUNTRY_CODE = /^[a-z]{2}$/

function countryList(value: unknown): string[] | undefined | null {
  if (value === undefined || value === null)
    return undefined
  if (!Array.isArray(value) || !value.length || value.some(country => typeof country !== 'string' || !COUNTRY_CODE.test(country.trim().toLowerCase())))
    return null
  return value.map(country => (country as string).trim().toLowerCase())
}

const amountOrUndefined = (value: unknown): number | undefined | null =>
  value === undefined || value === null ? undefined : typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/**
 * The offers a shipping option's data names, resolved against the catalogue:
 * its `offers` (offers of the catalogue, each listed once, all of one
 * delivery type), or its one `offer_code` (`id` for data the admin stored as
 * listed). Undefined when the data names no offer, an offer outside the
 * catalogue, home and pickup offers together, a malformed country list or
 * fallback.
 */
export function optionOffers(data: Record<string, unknown> | null | undefined, catalogue: readonly BoxtalOffer[]): ResolvedOptionOffer[] | undefined {
  if (!data || typeof data !== 'object')
    return undefined
  const optionFallback = amountOrUndefined(data.fallback_amount)
  if (optionFallback === null)
    return undefined
  const find = (code: unknown) => typeof code === 'string' ? catalogue.find(offer => offer.code === code) : undefined

  if (data.offers !== undefined) {
    if (!Array.isArray(data.offers) || !data.offers.length || data.offer_code !== undefined)
      return undefined
    const seen = new Set<string>()
    const resolved: ResolvedOptionOffer[] = []
    for (const entry of data.offers as unknown[]) {
      const record = (entry ?? {}) as Record<string, unknown>
      const offer = find(record.offer_code)
      const countries = countryList(record.countries)
      const fallback = amountOrUndefined(record.fallback_amount)
      if (!offer || offer.deliveryType !== (resolved[0]?.offer ?? offer).deliveryType || seen.has(offer.code) || countries === null || fallback === null)
        return undefined
      seen.add(offer.code)
      resolved.push({
        offer,
        ...(fallback ?? optionFallback) !== undefined ? { fallbackAmount: (fallback ?? optionFallback)! } : {},
        ...(countries ? { countries } : {}),
      })
    }
    return resolved
  }

  const offer = find(data.offer_code ?? data.id)
  const countries = countryList(data.countries)
  if (!offer || countries === null)
    return undefined
  return [{ offer, ...(optionFallback !== undefined ? { fallbackAmount: optionFallback } : {}), ...(countries ? { countries } : {}) }]
}

/** The offers of `offers` that serve a destination country (any case); all of them when the country is unknown. */
export function offersServing(offers: readonly ResolvedOptionOffer[], country: string | null | undefined): ResolvedOptionOffer[] {
  const code = country?.trim().toLowerCase()
  return code ? offers.filter(entry => !entry.countries || entry.countries.includes(code)) : [...offers]
}

/**
 * A home shipping method's `data`: built by the provider from the option and,
 * among its offers, the one the caller names.
 */
export interface BoxtalHomeMethodData {
  /** The offer priced and booked, whatever the option or the quotes become. */
  offer_code: string
  delivery_type: 'home'
  /**
   * The offer's carrier and service, for whoever shows the method. Only on a
   * method of an option of several offers, whose name does not say them.
   */
  carrier?: string
  service?: string
  /**
   * The buyer chose this offer among the option's, as the storefront said when
   * it named it; absent when the cheapest was taken. Kept for the storefront,
   * which may then follow the cheapest or not: the plugin never reads it.
   */
  offer_chosen?: true
}

/**
 * A Boxtal fulfilment's state, kept in its `data`:
 *
 * - `prepared`: "create fulfilment" ran; nothing at Boxtal. Buy or cancel.
 * - `submitting`: the purchase request is being sent; committed before it
 *   leaves. Blocks every other action. Left behind by a process that died
 *   mid-purchase: then it reads as "to check with Boxtal" (`stale`).
 * - `booked`: Boxtal answered with its shipping order. Cancel.
 * - `unknown`: no usable answer (time-out, broken connection, 5xx,
 *   malformed answer, failed save). Blocks every purchase; resolved by an
 *   operator with Boxtal's order id, or by a read-back of the order id a
 *   signed event named (`boxtal_order_id_hint`).
 * - `rejected`: Boxtal refused the request (nothing created). Buy again.
 * - `cancelled`: the Boxtal order is cancelled (or none is active); Medusa's
 *   native cancellation follows.
 */
export type BoxtalFulfillmentState = 'prepared' | 'submitting' | 'booked' | 'unknown' | 'rejected' | 'cancelled'

export const BOXTAL_FULFILLMENT_STATES: readonly BoxtalFulfillmentState[] = ['prepared', 'submitting', 'booked', 'unknown', 'rejected', 'cancelled']

/**
 * Why an attempt ended `unknown` or `rejected`:
 * `timeout`, `connection_lost`, `server_error` (5xx), `unexpected_status`
 * (a 4xx other than a 422 carrying Boxtal's error body: a status Boxtal does
 * not document for the purchase, or a body it does not document),
 * `malformed_answer` (2xx without a usable order), `save_failed` (Boxtal's
 * answer could not be saved), `unexpected_error` (anything else once the
 * request had left) for `unknown`; `refused` (422 with Boxtal's
 * documented error body) and `not_sent` (the connection was never opened) for `rejected`.
 */
export type BoxtalAttemptReason
  = | 'timeout'
    | 'connection_lost'
    | 'server_error'
    | 'unexpected_status'
    | 'malformed_answer'
    | 'save_failed'
    | 'unexpected_error'
    | 'refused'
    | 'not_sent'

/** One purchase request, as committed before it was sent and completed by its answer. */
export interface BoxtalPurchaseAttempt {
  /** 1 for the first attempt; a retry after `rejected` adds one. */
  number: number
  /** `sha256:<hex>` of the request body, keys sorted. */
  fingerprint: string
  /** The `shipment.externalId` sent: the fulfilment id. */
  external_id: string
  /** ISO time of the commit of `submitting`, just before the request left. */
  submitted_at: string
  /** Who asked: the admin user id, when known. */
  actor_id?: string
  /** ISO time the answer (or its absence) was recorded. */
  answered_at?: string
  outcome?: 'booked' | 'rejected' | 'unknown'
  reason?: BoxtalAttemptReason
  /** Boxtal's HTTP status, when it answered. */
  http_status?: number
  /** Boxtal's error codes on a refusal (`errors[].code`, `parameters[].code` and `field`). */
  errors?: { code: string, field?: string }[]
}

/** Boxtal's shipping order, as last read from Boxtal. */
export interface BoxtalShippingOrderData {
  /** Boxtal's shipping order id (`content.id`): the key of every later call. */
  shipping_order_id: string
  /** Boxtal's shipment id, kept apart from the order id. */
  shipment_id?: string
  /** `PENDING`, `REQUESTED`, `CONFIRMED` or `CANCELLED`. */
  status: string
  delivery_price_excl_tax?: { value: number, currency: string }
  estimated_delivery_date?: string
  expected_taking_over_date?: string
  /** ISO time this was read from Boxtal. */
  read_at: string
  /**
   * How it was learnt: the purchase's answer, an operator's resolution, a
   * cancellation read-back, or a read-back of "fetch again", the scheduled
   * job or a signed event (`refresh`).
   */
  source: 'purchase' | 'resolution' | 'cancellation' | 'refresh'
}

/** The resolution of an `unknown` (or stale `submitting`) purchase: by an operator, or by a read-back of a signed event's order id. */
export interface BoxtalResolution {
  at: string
  actor_id?: string
  /** `operator` (the resolve route) or `refresh` (a read-back of the Boxtal order id a signed event or the lost answer named). Absent: operator. */
  by?: 'operator' | 'refresh'
  /** The Boxtal order id given, or none for "Boxtal created nothing". */
  boxtal_order_id?: string
  /** What the resolution set. */
  state: 'booked' | 'cancelled' | 'rejected'
  /** What was checked before accepting it. */
  checks: string[]
}

/**
 * How a fulfilment's Boxtal order id was proven to be its own:
 * - `purchase_answer`: Boxtal's answer to this fulfilment's purchase named it
 *   (directly, or as the hint a lost save kept);
 * - `signed_event`: a signed Boxtal event for this fulfilment named it;
 * - `tracking_external_id`: Boxtal's tracking of the order names this
 *   fulfilment (`packageExternalId`);
 * - `operator_unverified`: entered by the shopkeeper, with nothing at Boxtal
 *   naming this fulfilment yet. Unproven, so read-only: no cancellation at
 *   Boxtal, no native label, shipment or delivery, never concluded
 *   cancelled; a proven holder of the same id takes it back.
 */
export type BoxtalBindingProof = 'purchase_answer' | 'signed_event' | 'tracking_external_id' | 'operator_unverified'

/** How the Boxtal order id in `boxtal` was bound to this fulfilment. */
export interface BoxtalBinding {
  boxtal_order_id: string
  proof: BoxtalBindingProof
  at: string
}

/**
 * Why the Boxtal order this fulfilment held on the shopkeeper's word only
 * was taken from it: another fulfilment holds it on Boxtal's word
 * (`bound_elsewhere`), Boxtal's tracking names another fulfilment
 * (`tracking_names_another`), or the order reads cancelled at Boxtal while
 * nothing at Boxtal ties it to this fulfilment (`boxtal_order_cancelled`).
 * The purchase is back to `unknown`, to resolve again.
 */
export interface BoxtalDemotion {
  at: string
  boxtal_order_id: string
  reason: 'bound_elsewhere' | 'tracking_names_another' | 'boxtal_order_cancelled'
  /** The fulfilment that holds the order, when known. */
  by_fulfillment_id?: string
  previous_state: BoxtalFulfillmentState
  previous_proof: BoxtalBindingProof
}

/**
 * Two fulfilments hold one Boxtal order on Boxtal's word each (or the
 * tracking names another fulfilment than one proven by Boxtal), which should
 * never happen: neither may cancel it until the shopkeeper checks with Boxtal.
 */
export interface BoxtalBindingConflict {
  at: string
  boxtal_order_id: string
  /** The other fulfilments that hold it, or the one the tracking names. */
  fulfillment_ids: string[]
}

/** The cancellation of a booked label at Boxtal. */
export interface BoxtalCancellation {
  /** ISO time Boxtal's status was read back as `CANCELLED`. */
  confirmed_at: string
  actor_id?: string
}

/**
 * A Boxtal fulfilment's `data`. "Create fulfilment" writes the first five
 * fields (`prepared`); the label actions, the webhook and the read-backs add
 * the rest.
 */
export interface BoxtalFulfillmentData {
  state: BoxtalFulfillmentState
  offer_code: string
  delivery_type: BoxtalDeliveryType
  network?: string
  /** The shipping method's data when the fulfilment was prepared. */
  method_data: Record<string, unknown>
  /** Every purchase request sent for this fulfilment, oldest first. */
  attempts?: BoxtalPurchaseAttempt[]
  /** Boxtal's shipping order, once known. */
  boxtal?: BoxtalShippingOrderData
  resolution?: BoxtalResolution
  cancellation?: BoxtalCancellation
  /**
   * A Boxtal order id learnt while the purchase's outcome is unknown: the id
   * the purchase's answer held when it could not be saved
   * (`purchase_answer`), or the id a signed event named for this fulfilment
   * (`signed_event`). Never trusted as it is: the read-back (`fetch again`,
   * the scheduled job) checks it at Boxtal like the resolve route does.
   */
  boxtal_order_id_hint?: string
  boxtal_order_id_hint_source?: 'purchase_answer' | 'signed_event'
  /** What Boxtal said of the shipping documents, without their links. */
  documents?: BoxtalDocumentsData
  /** A read-back from Boxtal still to do: recorded so that nothing in memory has to remember it. */
  refresh?: BoxtalRefreshData
  /** The ids of the last `EVENT_IDS_KEPT` webhook events applied or recorded, oldest first: a redelivery is a no-op. */
  event_ids?: string[]
  /** The last `EVENTS_KEPT` webhook events and what was done with them, oldest first. */
  events?: BoxtalEventRecord[]
  /** Events that named this fulfilment but could not be bound to it, kept for review (the last `SET_ASIDE_KEPT`). */
  set_aside?: BoxtalSetAsideEvent[]
  /** What Boxtal said of the parcel (`mergeTracking`), from events and read-backs alike. */
  tracking?: BoxtalTrackingData
  /**
   * A native update (label, shipment, delivery) that failed and is retried by
   * the scheduled job. Absent when the native records match `tracking` and
   * `documents`. Whether one is due is always derived from Medusa's own
   * records (`labels`, `shipped_at`, `delivered_at`), never from this.
   */
  native_sync?: BoxtalNativeSyncData
  /**
   * Set when the purchase's answer was saved on a fulfilment that Medusa
   * cancelled meanwhile (a native cancellation outside the plugin's lock): the
   * label may be live at Boxtal for a cancelled fulfilment. Cancel it from
   * the plugin's cancel route; nothing is bought for the order until then.
   */
  cancelled_during_purchase?: { detected_at: string }
  /** How `boxtal.shipping_order_id` was proven this fulfilment's (absent on older data: see `bindingProofOf`). */
  binding?: BoxtalBinding
  /** Set when the Boxtal order this fulfilment held was taken from it. */
  demoted?: BoxtalDemotion
  /** Set when another fulfilment holds the same Boxtal order on Boxtal's word too (never expected). */
  binding_conflict?: BoxtalBindingConflict
}

/** A failed native update, retried with a growing delay. */
export interface BoxtalNativeSyncData {
  attempts: number
  last_attempt_at: string
  next_attempt_at: string
  /** `label_failed`, `shipment_failed` or `delivery_failed`, with Medusa's message cut short. */
  last_error: string
}

/** How many event ids, event records and set-aside events a fulfilment keeps. */
export const EVENT_IDS_KEPT = 50
export const EVENTS_KEPT = 20
export const SET_ASIDE_KEPT = 10

/**
 * What Boxtal said of the fulfilment's shipping documents, from a
 * `DOCUMENT_CREATED` event or a read-back. Never the links: they are signed,
 * expire, and must not sit in data other routes may show. The label is
 * downloaded through the admin route (`labelDownloadPath`), which asks Boxtal
 * for a current link each time.
 */
export interface BoxtalDocumentsData {
  /** True once Boxtal reported a `LABEL` document. */
  label_ready: boolean
  /** The label's format (`PDF_A4`, `PDF_10x15`), when reported. */
  label_format?: string
  /** The document types Boxtal reported (`LABEL`, `PROFORMA`...). */
  types: string[]
  /** ISO time the label was first known to be ready. */
  ready_at?: string
  /** ISO time the documents were last learnt, and how. */
  updated_at: string
  source: 'event' | 'refresh'
}

/**
 * Why a read-back is pending: a signed event named an order whose purchase
 * outcome is not saved yet (`event_on_unresolved_purchase`).
 */
export type BoxtalRefreshReason = 'event_on_unresolved_purchase'

/**
 * A read-back from Boxtal (the order, its documents) still to do or to try
 * again. `pending` is set by an event that could not be applied at once and
 * cleared by a read-back that succeeded. `attempts` counts the read-backs in
 * a row that failed or found no label yet; `next_attempt_at` is when the
 * scheduled job tries again (it backs off).
 */
export interface BoxtalRefreshData {
  pending: boolean
  reasons?: BoxtalRefreshReason[]
  requested_at?: string
  attempts: number
  last_attempt_at?: string
  next_attempt_at?: string
  /** What the last failed read-back met: `rate_limited`, `boxtal_error`, `unreachable`... Never a link or a body. */
  last_error?: string
  /**
   * The scheduled read-back gave up, and why: `label_not_ready` (Boxtal has
   * had no label for `READ_BACK_GIVE_UP_DAYS` since the booking),
   * `tracking_stalled` (the tracking has not moved for as long),
   * `tracking_number_missing` (Medusa's label is owed and Boxtal gave no
   * tracking number for as long), `read_failing` (every read-back failed for
   * as long). Each measured from the latest of the last change and the last
   * "fetch again". Shown to the shopkeeper; "fetch again" reads it back and
   * starts over.
   */
  stopped?: { at: string, reason: BoxtalReadBackStopReason }
  /** ISO time of the shopkeeper's last "fetch again": the give-up clock starts over from it. */
  restarted_at?: string
  /** ISO time of the first failure of the read-backs failing in a row; absent once one succeeds. */
  failing_since?: string
}

export type BoxtalReadBackStopReason = 'label_not_ready' | 'tracking_stalled' | 'tracking_number_missing' | 'read_failing'

/** What was done with a webhook event. */
export type BoxtalEventOutcome = 'applied' | 'pending_refresh' | 'set_aside' | 'ignored'

export interface BoxtalEventRecord {
  id: string
  type: string
  received_at: string
  outcome: BoxtalEventOutcome
}

/**
 * Why an event could not be bound to the fulfilment it named:
 * `boxtal_order_mismatch` (another Boxtal order than the one stored or
 * hinted), `fulfillment_cancelled`, `label_rejected` (the purchase was
 * refused, nothing should exist), `no_purchase` (nothing was ever sent),
 * `boxtal_order_not_found`, `boxtal_order_bound_elsewhere` or
 * `boxtal_order_of_another_shipment` (the read-back of a hinted id failed
 * its checks).
 */
export type BoxtalSetAsideReason
  = | 'boxtal_order_mismatch'
    | 'fulfillment_cancelled'
    | 'label_rejected'
    | 'no_purchase'
    | 'boxtal_order_not_found'
    | 'boxtal_order_bound_elsewhere'
    | 'boxtal_order_of_another_shipment'
    | 'boxtal_order_cancelled_unproven'

/** An event (or a hinted id) set aside for the shopkeeper's review: nothing was guessed or overwritten. */
export interface BoxtalSetAsideEvent {
  at: string
  reason: BoxtalSetAsideReason
  /** The event, when one was set aside (absent for a hinted id refused at read-back). */
  event_id?: string
  event_type?: string
  /** The Boxtal order id the event (or the hint) named. */
  boxtal_order_id: string
}

/**
 * The stable admin path that downloads a fulfilment's label: the plugin's
 * route asks Boxtal for a current link each time and streams the PDF. Use it
 * as a native label's `label_url`; it needs an admin session.
 */
export function labelDownloadPath(orderId: string, fulfillmentId: string): string {
  return `/admin/boxtal/orders/${encodeURIComponent(orderId)}/fulfillments/${encodeURIComponent(fulfillmentId)}/label`
}

/**
 * The shipping-options context the plugin adds to a cart's option lists
 * (`src/workflows/hooks`), and the rule a Boxtal shipping option carries so
 * that it is offered only while the plugin is loaded. Medusa lists an option
 * whose provider is no longer registered: without this rule a store that
 * turned Boxtal off would still offer its options.
 */
export const BOXTAL_AVAILABLE_CONTEXT = { boxtal_available: 'true' } as const
export const BOXTAL_AVAILABLE_RULE = { attribute: 'boxtal_available', operator: 'eq', value: 'true' } as const

/**
 * The opposite rule, for a host's own options that stand in for Boxtal (a
 * manual flat rate): offered only while Boxtal is off. Medusa compares a
 * missing context attribute as the text `undefined`, which is not `true`.
 */
export const BOXTAL_UNAVAILABLE_RULE = { attribute: 'boxtal_available', operator: 'ne', value: 'true' } as const

/**
 * The rule that retires a shipping option: nothing ever puts
 * `boxtal_retired` in the shipping-options context, so the option is offered
 * to no cart, Boxtal on or off, and refused at completion for a cart that
 * chose it before. It stays in the database, where Medusa needs it to make
 * the fulfilment of an order placed with it: an option with unfulfilled
 * orders is retired, never deleted.
 */
export const BOXTAL_RETIRED_RULE = { attribute: 'boxtal_retired', operator: 'eq', value: 'true' } as const

/**
 * The `code` of every refusal of a cart's delivery at completion
 * (`validateCartForBoxtal`): `POST /store/carts/:id/complete` answers 400 with
 * `{ type: 'not_allowed', code, message }`. The messages may be reworded or
 * more may be added; the code stays, and means "choose the delivery again".
 */
export const BOXTAL_DELIVERY_REFUSED_CODE = 'boxtal_delivery_refused'

/** Whether an option's rules (Medusa's `rules` of the option) retire it. */
export function isRetiredOption(rules: readonly { attribute?: unknown, operator?: unknown, value?: unknown }[] | null | undefined): boolean {
  return !!rules?.some(rule => rule.attribute === BOXTAL_RETIRED_RULE.attribute
    && rule.operator === BOXTAL_RETIRED_RULE.operator
    && rule.value === BOXTAL_RETIRED_RULE.value)
}

/**
 * The shipping-options context attribute that holds the cart's destination
 * country (lower case) while Boxtal is on, so that a host can offer an option
 * in some countries of a zone only: a pickup option whose network serves a
 * few countries of a wider zone carries
 * `{ attribute: BOXTAL_DESTINATION_COUNTRY_ATTRIBUTE, operator: 'in', value: [...] }`.
 */
export const BOXTAL_DESTINATION_COUNTRY_ATTRIBUTE = 'boxtal_destination_country'

/**
 * Where the provider reads the sender's contact on the stock location: the
 * address holds street, postcode, city, country and phone natively; the
 * contact's names and email go in the address's `metadata` under these keys.
 */
export const SENDER_METADATA_KEYS = {
  firstName: 'boxtal_sender_first_name',
  lastName: 'boxtal_sender_last_name',
  email: 'boxtal_sender_email',
} as const
