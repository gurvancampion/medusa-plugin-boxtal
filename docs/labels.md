# Labels

One label per order: one item of quantity 1, one Medusa fulfilment, one Boxtal shipping order, one parcel. The state lives in the fulfilment's `data` (`BoxtalFulfillmentData`, documented in `src/boxtal/medusa-data.ts`), in no table of its own.

| State | Meaning |
|---|---|
| `prepared` | The fulfilment exists, nothing was bought |
| `submitting` | A purchase is on its way |
| `booked` | Boxtal has the order |
| `rejected` | Boxtal refused, or was never reached: it can be bought again |
| `unknown` | Boxtal may or may not have the order: check with Boxtal. No later purchase or cancel until this is settled |
| `cancelled` | Cancelled at Boxtal |

## Admin API

The order page's panel calls these routes, under Medusa's admin authentication. `:base` is `/admin/boxtal/orders/:id`.

| Route | Does |
|---|---|
| `GET :base` | `{ order }`: whether it can be shipped (or why not), the pickup point, and each Boxtal fulfilment with its state, tracking and the `actions` possible now |
| `POST :base/ship` | Creates the fulfilment, or takes the one there is, and buys its label |
| `POST :base/fulfillments/:fulfillment_id/purchase` | Buys the label of a `prepared` or `rejected` fulfilment. For a `booked` one, answers its booking and sends nothing |
| `POST …/resolve` | Settles an `unknown` purchase: `{ "boxtal_order_id": "…" }`, read back and checked at Boxtal, or `{ "not_created": true }` when Boxtal has none |
| `POST …/cancel` | Cancels at Boxtal, checks, then cancels Medusa's fulfilment. For a `prepared` one, calls nobody |
| `POST …/fetch` | "Fetch again": reads the order, documents and tracking back. Never buys |
| `GET …/label` | The label PDF, as an attachment, never cached |

**Who may do it.** Every member of staff who can sign in to the admin can buy, cancel and download labels, and a secret API key can too. The routes check no permission: with Medusa's licensed roles module (RBAC), a role that may not touch orders can still call them. If your roles must limit who spends money at Boxtal, do not rely on them here; keep the paths under `/admin/boxtal/` closed to those people another way, such as a middleware of your own.

A refusal is `{ type, code, message }` with 400, 404, 409 or 502. The message is for the shopkeeper, and says what to do. The codes to expect:

| About | Codes |
|---|---|
| The order | `order_not_found`, `not_a_boxtal_order`, `several_pieces`, `partial_fulfillment`, `another_active_fulfillment`, `already_fulfilled`, `not_paid`, `order_canceled`, `shipping_method_changed`, `shipping_option_deleted`, `offer_unknown`, `currency_not_supported`, `prepare_failed` |
| The fulfilment | `fulfillment_not_in_order`, `not_a_boxtal_fulfillment`, `fulfillment_canceled`, `fulfillment_label_cancelled`, `fulfillment_shipped` |
| The parcel | `no_weight`, `no_dimensions`, `parcel_too_heavy`, `parcel_too_long`, `parcel_too_large`, `no_package_content` |
| The parties | `sender_incomplete`, `recipient_incomplete` (the message names the missing fields, such as the buyer's phone) |
| The pickup point | `pickup_point_missing`, `pickup_point_gone`, `pickup_point_not_expected`, `pickup_point_unverified` (Boxtal could not be asked: try again) |
| Another action | `busy`, `purchase_in_progress`, `purchase_outcome_unknown`, `label_still_live` |
| Settling a purchase | `invalid_resolution`, `nothing_to_resolve` (nothing is in doubt, or the purchase is still waiting for its answer), `boxtal_order_not_found`, `boxtal_order_mismatch`, `boxtal_order_of_another_shipment`, `boxtal_order_bound_elsewhere`, `boxtal_order_cancelled_unproven` |
| Cancelling | `binding_unproven`, `binding_conflict`, `already_cancelled`, `boxtal_refused_cancellation`, `cancellation_not_confirmed`, `native_cancel_failed` |
| Reading back, the PDF | `nothing_to_fetch`, `no_boxtal_order`, `boxtal_unreachable`, `label_not_ready`, `label_not_available`, `label_fetch_failed` and other `label_fetch_…` |
| Switched off | `boxtal_disabled` |

## The purchase

Boxtal accepts the same external id twice and has no search by it: sending a purchase again could buy a second label. So, under a lock on the order:

1. the order is read again and checked; for a pickup offer, the point is searched again at Boxtal, from the same street if it was found from one, whatever limit the visitors' searches have reached;
2. `submitting` is saved before anything is sent;
3. **one** request is sent, never retried;
4. the answer is saved. Only a proven refusal allows another purchase.

| Boxtal's answer | State |
|---|---|
| 2xx with a shipping order | `booked` |
| 422 with Boxtal's documented error body and a known code | `rejected` |
| The connection never opened (the name lookup or the connection itself failed) | `rejected` |
| Any other 4xx, a 422 with another body, a 5xx, a time-out, a dropped connection, an answer that cannot be read or saved | `unknown` |

The known codes are `ValidationException` and `RequestValidationException` (seen as answers to a purchase in Boxtal's test environment), `InvalidRequestException` (seen on the cancellation route) and `InvalidShippingOfferException` (not seen: accepted for its name). Boxtal does not publish the list, so it is this plugin's choice; a code outside it is `unknown`, the safe side.

An `unknown` purchase settles itself when an event or a kept answer names Boxtal's order. Otherwise, look for the order in Boxtal's dashboard, then use "Check with Boxtal" or "Boxtal has no order" on the panel.

## One Boxtal order, one fulfilment

An id typed by hand could be the wrong one. The plugin records how it knows that a Boxtal order is this fulfilment's (`binding.proof`): Boxtal's answer to the purchase, a signed event, or Boxtal's tracking naming the fulfilment. An id nothing at Boxtal has confirmed yet is **unproven**, and read-only: its status and label are shown, but it cannot be cancelled at Boxtal and it moves nothing in Medusa. It becomes proven at the first event or tracking that names the fulfilment.

When a proven fulfilment holds the same Boxtal order, the unproven one gives it up and goes back to `unknown`, and the panel says why. Two proven holders should never happen: both are flagged (`binding_conflict`), and neither can be cancelled.

## The PDF

Each download asks Boxtal for a fresh link, then fetches the PDF from `documentHosts` only, over HTTPS, at most three redirects each checked again, 10 MiB at most, with no credential sent. The link is signed, so it is never stored, logged or answered. In Boxtal's test environment a link lasts 31 days and a new one is given at each request; whether the PDF itself is kept longer than that was not checked. Download the labels you want to keep.

## From your own code

`medusa-plugin-boxtal/workflows` exports the workflows behind these routes and the read functions; `medusa-plugin-boxtal/boxtal` the types, the catalogue and the pure functions. The module is registered as `boxtal` (`BOXTAL_MODULE`).
