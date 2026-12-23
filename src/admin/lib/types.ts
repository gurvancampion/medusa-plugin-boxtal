// The answers of the plugin's admin routes, as the widget reads them
// (`src/workflows/label/view.ts` on the server).
export type BoxtalState = 'prepared' | 'submitting' | 'booked' | 'unknown' | 'rejected' | 'cancelled'
export type BoxtalAction = 'purchase' | 'cancel' | 'resolve' | 'fetch' | 'download_label'

/** The pickup point a buyer chose at checkout (`pickupPointView` on the server). */
export interface BoxtalPickupPoint {
  code: string
  name: string
  network: string
  offer_code: string
  carrier: string | null
  service: string | null
  address: { street: string, city: string, postal_code: string | null, country_code: string }
  latitude: number | null
  longitude: number | null
  opening_hours: { day: string, periods: { opens: string, closes: string }[] }[]
  search: { country_code: string, street: string | null, postal_code: string | null, city: string | null }
  verified_at: string
}

export interface BoxtalFulfillment {
  id: string
  state: BoxtalState
  stale: boolean
  attention: 'check_with_boxtal' | 'binding_conflict' | 'label_on_cancelled_fulfillment' | 'returned_after_delivery' | 'read_back_stopped' | null
  offer_code: string
  delivery_option: string | null
  carrier: string | null
  service: string | null
  pickup_point: BoxtalPickupPoint | null
  boxtal_order_id: string | null
  shipment_id: string | null
  boxtal_status: string | null
  boxtal_order_id_hint: string | null
  binding_proof: 'purchase_answer' | 'signed_event' | 'tracking_external_id' | 'operator_unverified' | null
  demoted: { at: string, boxtal_order_id: string, reason: 'bound_elsewhere' | 'tracking_names_another' | 'boxtal_order_cancelled', by_fulfillment_id: string | null } | null
  binding_conflict: { at: string, boxtal_order_id: string, fulfillment_ids: string[] } | null
  last_attempt: {
    number: number
    submitted_at: string
    outcome: string | null
    reason: string | null
    http_status: number | null
    errors: { code: string, field?: string }[]
  } | null
  documents: {
    label_ready: boolean
    label_format: string | null
    types: string[]
    ready_at: string | null
    updated_at: string
    source: 'event' | 'refresh'
  } | null
  refresh: {
    pending: boolean
    attempts: number
    last_attempt_at: string | null
    next_attempt_at: string | null
    last_error: string | null
    stopped: { at: string, reason: 'label_not_ready' | 'tracking_stalled' | 'tracking_number_missing' | 'read_failing' } | null
  } | null
  set_aside: {
    at: string
    reason: string
    event_id: string | null
    event_type: string | null
    boxtal_order_id: string
  }[]
  tracking: {
    status: string
    status_at: string | null
    message: string | null
    phase: 'announced' | 'in_transit' | 'out_for_delivery' | 'awaiting_collection' | 'delivered'
    tracking_number: string | null
    tracking_url: string | null
    warning: { status: 'EXCEPTION' | 'FAILED_ATTEMPT' | 'RETURNED', at: string | null, message: string | null } | null
    is_final: boolean
    updated_at: string
    source: 'event' | 'refresh'
  } | null
  native: {
    label: { tracking_number: string, tracking_url: string, label_url: string } | null
    pending: ('label' | 'shipment' | 'delivery')[]
    last_error: string | null
  }
  canceled_at: string | null
  /** When a booking was found to have landed on a fulfilment cancelled during its purchase. */
  cancelled_during_purchase_at: string | null
  shipped_at: string | null
  delivered_at: string | null
  actions: BoxtalAction[]
}

export interface BoxtalOrder {
  order_id: string
  /** False when Boxtal is switched off: shown as it was, with no action. */
  boxtal_enabled: boolean
  uses_boxtal: boolean
  can_ship: boolean
  ship_unavailable_reason: string | null
  pickup_point: BoxtalPickupPoint | null
  fulfillments: BoxtalFulfillment[]
}
