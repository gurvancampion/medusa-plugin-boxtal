/**
 * What the admin routes answer about a Boxtal fulfilment: its state, what is
 * known at Boxtal, and the actions valid now. The widget and an agent read
 * the same thing.
 */
import type { BoxtalAttemptReason, BoxtalBindingProof, BoxtalDemotion, BoxtalFulfillmentData, BoxtalFulfillmentState, BoxtalOffer, BoxtalPickupPoint, BoxtalPurchaseAttempt, BoxtalReadBackStopReason, BoxtalSetAsideReason, TrackingPhase, TrackingWarningStatus, ValidatedBoxtalSettings } from '../../boxtal'
import type { NativeWork } from './native'
import type { FulfillmentRecord, OrderRecord } from './records'
import { BOXTAL_PROVIDER_ID, readPickupMethodData, trackingClosed } from '../../boxtal'
import { bindingProofOf, bindingProven } from './bindings'
import { nativeLabelOwed, nativeWork, ownLabel } from './native'

/**
 * `download_label`: the label is known ready at Boxtal. `fetch`: "fetch
 * again" may read the order and documents back (a booked label, or an
 * unknown purchase with a Boxtal order id learnt from a signed event).
 */
export type BoxtalLabelAction = 'purchase' | 'cancel' | 'resolve' | 'fetch' | 'download_label'

/**
 * `check_with_boxtal`: the outcome of a purchase is unknown (`unknown`, or a
 * `submitting` left by a process that stopped): look the order up at Boxtal,
 * then resolve it. `label_on_cancelled_fulfillment`: Medusa cancelled the
 * fulfilment while its label was being bought; cancel the label at Boxtal.
 * `returned_after_delivery`: Medusa's fulfilment is delivered, and the
 * carrier reports the parcel going back to the sender. `read_back_stopped`:
 * the scheduled read-back gave up for the reason in `refresh.stopped`; check
 * with Boxtal, "fetch again" restarts it. `binding_conflict`: another
 * fulfilment holds the same Boxtal order on Boxtal's word too (or Boxtal's
 * tracking names another fulfilment): its cancellation is held until the
 * shopkeeper checks with Boxtal.
 */
export type BoxtalAttention = 'check_with_boxtal' | 'binding_conflict' | 'label_on_cancelled_fulfillment' | 'returned_after_delivery' | 'read_back_stopped'

/** The pickup point a buyer chose, as the shipping method holds it: where the parcel goes. */
export interface BoxtalPickupPointView {
  code: string
  name: string
  network: string
  /** The offer the buyer chose the point under, which the label is bought with, and its carrier and service (null when the catalogue no longer has it). */
  offer_code: string
  carrier: string | null
  service: string | null
  address: BoxtalPickupPoint['address']
  latitude: number | null
  longitude: number | null
  opening_hours: BoxtalPickupPoint['opening_hours']
  /** The place the buyer searched around. */
  search: { country_code: string, street: string | null, postal_code: string | null, city: string | null }
  /** When the point was found in Boxtal's answer at checkout. */
  verified_at: string
}

/**
 * The pickup point in a shipping method's `data` (or a fulfilment's
 * `method_data`), or null for a home delivery. `offer` finds the chosen
 * offer in the catalogue, for its carrier and service.
 */
export function pickupPointView(data: unknown, offer?: (code: string) => BoxtalOffer | undefined): BoxtalPickupPointView | null {
  const chosen = readPickupMethodData(data)
  if (!chosen)
    return null
  const point = chosen.pickup_point
  const listed = offer?.(chosen.offer_code)
  return {
    code: point.code,
    name: point.name,
    network: point.network,
    offer_code: chosen.offer_code,
    carrier: listed?.carrier ?? null,
    service: listed?.service ?? null,
    address: { ...point.address },
    latitude: point.latitude ?? null,
    longitude: point.longitude ?? null,
    opening_hours: (point.opening_hours ?? []).map(day => ({ day: day.day, periods: day.periods.map(period => ({ ...period })) })),
    search: { country_code: chosen.search.country_code, street: chosen.search.street ?? null, postal_code: chosen.search.postal_code ?? null, city: chosen.search.city ?? null },
    verified_at: chosen.verified_at,
  }
}

export interface BoxtalFulfillmentView {
  id: string
  order_id: string
  state: BoxtalFulfillmentState
  /** A `submitting` older than the request time limit: its process stopped before recording the answer. */
  stale: boolean
  attention: BoxtalAttention | null
  offer_code: string
  delivery_type: string
  /** The name of the shipping method the buyer chose, such as "Express delivery"; null when the fulfilment's option and offer are no method's of the order. */
  delivery_option: string | null
  carrier: string | null
  service: string | null
  /** The buyer's pickup point, for a pickup offer: where the label sends the parcel. */
  pickup_point: BoxtalPickupPointView | null
  boxtal_order_id: string | null
  shipment_id: string | null
  boxtal_status: string | null
  /** A Boxtal order id the plugin saw but could not save (state `unknown` after a failed save): a lead for the operator. */
  boxtal_order_id_hint: string | null
  /** How the Boxtal order id was proven this fulfilment's (`purchase_answer`, `signed_event`, `tracking_external_id`), or `operator_unverified` (entered by hand, not confirmed by Boxtal: read-only), or null without one. */
  binding_proof: BoxtalBindingProof | null
  /** Why the Boxtal order this fulfilment held was taken from it (back to `unknown`), or null. */
  demoted: { at: string, boxtal_order_id: string, reason: BoxtalDemotion['reason'], by_fulfillment_id: string | null } | null
  /** Other fulfilments holding the same Boxtal order on Boxtal's word too, or null. */
  binding_conflict: { at: string, boxtal_order_id: string, fulfillment_ids: string[] } | null
  last_attempt: {
    number: number
    submitted_at: string
    answered_at: string | null
    outcome: 'booked' | 'rejected' | 'unknown' | null
    reason: BoxtalAttemptReason | null
    http_status: number | null
    errors: { code: string, field?: string }[]
  } | null
  attempts: number
  /** What Boxtal said of the documents (never their links), or null before anything was heard. */
  documents: {
    label_ready: boolean
    label_format: string | null
    types: string[]
    ready_at: string | null
    updated_at: string
    source: 'event' | 'refresh'
  } | null
  /** A read-back still to do or retried with a delay, or null. */
  refresh: {
    pending: boolean
    attempts: number
    last_attempt_at: string | null
    next_attempt_at: string | null
    last_error: string | null
    /** The scheduled read-back gave up, and why (`label_not_ready`, `tracking_stalled`): check with Boxtal, "fetch again" starts over. */
    stopped: { at: string, reason: BoxtalReadBackStopReason } | null
  } | null
  /** Events (or hinted ids) that named this fulfilment and could not be bound to it: for the shopkeeper's review. */
  set_aside: {
    at: string
    reason: BoxtalSetAsideReason
    event_id: string | null
    event_type: string | null
    boxtal_order_id: string
  }[]
  /** What Boxtal said of the parcel, or null before its tracking was heard. */
  tracking: {
    /** Boxtal's latest status applied (`PackageTrackingStatusEnum`). */
    status: string
    status_at: string | null
    message: string | null
    /** The progress shown: `announced`, `in_transit`, `out_for_delivery`, `awaiting_collection`, `delivered`. */
    phase: TrackingPhase
    tracking_number: string | null
    /** The carrier's public tracking page. */
    tracking_url: string | null
    /** `EXCEPTION`, `FAILED_ATTEMPT` or `RETURNED`, for the shopkeeper, until later progress supersedes it. */
    warning: { status: TrackingWarningStatus, at: string | null, message: string | null } | null
    is_final: boolean
    updated_at: string
    source: 'event' | 'refresh'
  } | null
  /** Medusa's own records: the plugin's native label, and what is still to update (`label`, `shipment`, `delivery`). */
  native: {
    label: { tracking_number: string, tracking_url: string, label_url: string } | null
    pending: NativeWork[]
    last_error: string | null
  }
  /** When the purchase's answer was found saved on a fulfilment Medusa had cancelled meanwhile (`data.cancelled_during_purchase`). */
  cancelled_during_purchase_at: string | null
  created_at: string | null
  canceled_at: string | null
  shipped_at: string | null
  delivered_at: string | null
  actions: BoxtalLabelAction[]
}

export interface BoxtalOrderView {
  order_id: string
  /** False when Boxtal is switched off: the fulfilments are shown as they were, with no action. */
  boxtal_enabled: boolean
  /** True when one of the order's shipping methods is a Boxtal option. */
  uses_boxtal: boolean
  /** True when "ship this order" may run: the order uses a Boxtal option and has no active fulfilment. */
  can_ship: boolean
  /** Why it may not, when it may not. */
  ship_unavailable_reason: string | null
  /** The pickup point the buyer chose at checkout, when the order's Boxtal shipping method is a pickup one. */
  pickup_point: BoxtalPickupPointView | null
  fulfillments: BoxtalFulfillmentView[]
}

/** How long after its commit a `submitting` counts as stale: the request time limit and a margin. */
export function staleAfterMs(options: Pick<ValidatedBoxtalSettings, 'requestTimeoutMs'>): number {
  return options.requestTimeoutMs + 30_000
}

/** The latest purchase attempt, if any. */
export function lastAttempt(data: Pick<BoxtalFulfillmentData, 'attempts'>): BoxtalPurchaseAttempt | undefined {
  return data.attempts?.[data.attempts.length - 1]
}

const iso = (value: string | Date | null | undefined) => (value ? new Date(value).toISOString() : null)

export function isStale(data: BoxtalFulfillmentData, options: Pick<ValidatedBoxtalSettings, 'requestTimeoutMs'>, now = Date.now()): boolean {
  if (data.state !== 'submitting')
    return false
  const submitted = lastAttempt(data)?.submitted_at
  return !submitted || now - new Date(submitted).getTime() > staleAfterMs(options)
}

/**
 * The actions valid for a fulfilment now. `owed`: Medusa's native label is
 * owed (`nativeLabelOwed`), which keeps "Fetch again" on a shipped or
 * delivered fulfilment until it is written. A purchase of unknown outcome is
 * resolvable whatever Medusa says of the fulfilment; a booking Boxtal has not
 * proven may be entered again (`resolve`), never cancelled from here.
 */
export function actionsFor(fulfillment: FulfillmentRecord, data: BoxtalFulfillmentData, stale: boolean, owed = false): BoxtalLabelAction[] {
  const canceled = !!fulfillment.canceled_at
  if (data.state === 'unknown' || (data.state === 'submitting' && stale))
    return data.boxtal_order_id_hint ? ['fetch', 'resolve'] : ['resolve']
  const unproven = data.state === 'booked' && !bindingProven(data)
  if (fulfillment.shipped_at || fulfillment.delivered_at) {
    // Shipped: the label stays downloadable, and fetchable while the tracking
    // may change or the label is still owed (delivered before Boxtal's
    // document was heard, for one); nothing else.
    if (data.state !== 'booked' || canceled)
      return []
    return [
      ...(data.documents?.label_ready ? ['download_label' as const] : []),
      ...(unproven || (!fulfillment.delivered_at && !trackingClosed(data.tracking)) || owed || !data.documents?.label_ready || data.refresh?.stopped ? ['fetch' as const] : []),
      ...(unproven ? ['resolve' as const] : []),
    ]
  }
  switch (data.state) {
    case 'prepared':
    case 'rejected':
      return canceled ? [] : ['purchase', 'cancel']
    case 'booked':
      // A label on a cancelled fulfilment is still live at Boxtal: cancel it
      // there. Only on Boxtal's word, and not while another fulfilment holds
      // it on Boxtal's word too.
      return [
        ...(data.documents?.label_ready ? ['download_label' as const] : []),
        ...(canceled ? [] : ['fetch' as const]),
        ...(unproven ? ['resolve' as const] : data.binding_conflict ? [] : ['cancel' as const]),
      ]
    case 'cancelled':
      return canceled ? [] : ['cancel']
    default:
      return []
  }
}

export function fulfillmentView(
  order: Pick<OrderRecord, 'id'> & Partial<Pick<OrderRecord, 'shipping_methods'>>,
  fulfillment: FulfillmentRecord,
  options: Pick<ValidatedBoxtalSettings, 'requestTimeoutMs'> & { enabled?: boolean },
  offer: BoxtalOffer | undefined,
): BoxtalFulfillmentView {
  const data = (fulfillment.data ?? {}) as unknown as BoxtalFulfillmentData
  const stale = isStale(data, options)
  const last = lastAttempt(data)
  const own = ownLabel(order.id, fulfillment)
  const pending = nativeWork(order.id, fulfillment, data)
  const attention: BoxtalAttention | null = data.state === 'unknown' || stale
    ? 'check_with_boxtal'
    : data.state === 'booked' && data.binding_conflict
      ? 'binding_conflict'
      : data.state === 'booked' && fulfillment.canceled_at
        ? 'label_on_cancelled_fulfillment'
        : data.state === 'booked' && fulfillment.delivered_at && data.tracking?.returned
          ? 'returned_after_delivery'
          : data.state === 'booked' && data.refresh?.stopped
            ? 'read_back_stopped'
            : null
  return {
    id: fulfillment.id,
    order_id: order.id,
    state: data.state,
    stale,
    attention,
    offer_code: data.offer_code,
    delivery_type: data.delivery_type,
    delivery_option: order.shipping_methods?.find(method =>
      method.shipping_option_id === fulfillment.shipping_option_id && method.data?.offer_code === data.offer_code)?.name ?? null,
    carrier: offer?.carrier ?? null,
    service: offer?.service ?? null,
    pickup_point: pickupPointView(data.method_data, code => code === offer?.code ? offer : undefined),
    boxtal_order_id: data.boxtal?.shipping_order_id ?? null,
    shipment_id: data.boxtal?.shipment_id ?? null,
    boxtal_status: data.boxtal?.status ?? null,
    boxtal_order_id_hint: data.state === 'unknown' || data.state === 'submitting' ? data.boxtal_order_id_hint ?? null : null,
    binding_proof: bindingProofOf(data) ?? null,
    demoted: data.demoted && data.state === 'unknown'
      ? { at: data.demoted.at, boxtal_order_id: data.demoted.boxtal_order_id, reason: data.demoted.reason, by_fulfillment_id: data.demoted.by_fulfillment_id ?? null }
      : null,
    binding_conflict: data.binding_conflict && data.state === 'booked'
      ? { at: data.binding_conflict.at, boxtal_order_id: data.binding_conflict.boxtal_order_id, fulfillment_ids: [...data.binding_conflict.fulfillment_ids] }
      : null,
    last_attempt: last
      ? {
          number: last.number,
          submitted_at: last.submitted_at,
          answered_at: last.answered_at ?? null,
          outcome: last.outcome ?? null,
          reason: last.reason ?? null,
          http_status: last.http_status ?? null,
          errors: last.errors ?? [],
        }
      : null,
    attempts: data.attempts?.length ?? 0,
    documents: data.documents
      ? {
          label_ready: data.documents.label_ready,
          label_format: data.documents.label_format ?? null,
          types: data.documents.types ?? [],
          ready_at: data.documents.ready_at ?? null,
          updated_at: data.documents.updated_at,
          source: data.documents.source,
        }
      : null,
    refresh: data.refresh
      ? {
          pending: data.refresh.pending,
          attempts: data.refresh.attempts,
          last_attempt_at: data.refresh.last_attempt_at ?? null,
          next_attempt_at: data.refresh.next_attempt_at ?? null,
          last_error: data.refresh.last_error ?? null,
          stopped: data.refresh.stopped ? { at: data.refresh.stopped.at, reason: data.refresh.stopped.reason } : null,
        }
      : null,
    set_aside: (data.set_aside ?? []).map(entry => ({
      at: entry.at,
      reason: entry.reason,
      event_id: entry.event_id ?? null,
      event_type: entry.event_type ?? null,
      boxtal_order_id: entry.boxtal_order_id,
    })),
    tracking: data.tracking
      ? {
          status: data.tracking.status,
          status_at: data.tracking.status_at ?? null,
          message: data.tracking.message ?? null,
          phase: data.tracking.phase,
          tracking_number: data.tracking.tracking_number ?? null,
          tracking_url: data.tracking.tracking_url ?? null,
          warning: data.tracking.warning
            ? { status: data.tracking.warning.status, at: data.tracking.warning.at ?? null, message: data.tracking.warning.message ?? null }
            : null,
          is_final: !!data.tracking.is_final,
          updated_at: data.tracking.updated_at,
          source: data.tracking.source,
        }
      : null,
    native: {
      label: own ? { tracking_number: own.tracking_number, tracking_url: own.tracking_url, label_url: own.label_url } : null,
      pending,
      last_error: data.native_sync?.last_error ?? null,
    },
    cancelled_during_purchase_at: data.cancelled_during_purchase?.detected_at ?? null,
    created_at: iso(fulfillment.created_at),
    canceled_at: iso(fulfillment.canceled_at),
    shipped_at: iso(fulfillment.shipped_at),
    delivered_at: iso(fulfillment.delivered_at),
    // Boxtal switched off: shown as it was, nothing to do from here.
    actions: options.enabled === false ? [] : actionsFor(fulfillment, data, stale, nativeLabelOwed(order.id, fulfillment, data)),
  }
}

/** The order's Boxtal fulfilments, newest first. */
export function boxtalFulfillments(order: OrderRecord): FulfillmentRecord[] {
  return order.fulfillments
    .filter(fulfillment => fulfillment.provider_id === BOXTAL_PROVIDER_ID && typeof fulfillment.data?.state === 'string')
    .sort((a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime())
}
