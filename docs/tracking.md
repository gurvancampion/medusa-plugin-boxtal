# Tracking

## The webhook

Boxtal posts its events to `POST /hooks/boxtal`. Subscribe that address, which must be public and in HTTPS, to the two event types, with the `webhookSecret` you gave the plugin. Through Boxtal's API:

```bash
for type in DOCUMENT_CREATED TRACKING_CHANGED; do
  curl -X POST https://api.boxtal.build/shipping/v3.1/subscription -u "$BOXTAL_ACCESS_KEY:$BOXTAL_SECRET_KEY" -H 'Content-Type: application/json' \
    -d "{ \"eventType\": \"$type\", \"callbackUrl\": \"https://<your Medusa>/hooks/boxtal\", \"webhookSecret\": \"$BOXTAL_WEBHOOK_SECRET\" }"
done
```

Medusa authenticates nothing on that route: the signature does. `x-bxt-signature` must be the HMAC-SHA256 of the exact bytes received, at most 64 KiB.

| Answer | When |
|---|---|
| 200 | Applied, already known, or set aside: the event names another Boxtal order, or a cancelled label. The panel lists events set aside |
| 401, 400, 413 | A wrong signature, not an event, too large |
| 404 | No such Boxtal fulfilment here |
| 503 | A purchase of this order is in flight, or Boxtal is switched off: Boxtal tries again later |

While Boxtal waits, the plugin only saves what the event says. Medusa's shipment and delivery come after the answer, or from the scheduled job if the process stops in between.

## What each status does

| Boxtal's status | Shown | In Medusa |
|---|---|---|
| `ANNOUNCED` | announced | Nothing: the carrier does not have the parcel yet |
| `SHIPPED`, `IN_TRANSIT` | in transit | The order becomes shipped, once |
| `OUT_FOR_DELIVERY` | out for delivery | Shipped, if it was missed |
| `REACHED_DELIVERY_PICKUP_POINT` | awaiting collection | Shipped, if it was missed. Not delivered |
| `EXCEPTION` | a warning, until later progress | Nothing |
| `FAILED_ATTEMPT` | a warning, until later progress | Shipped, if it was missed |
| `RETURNED` | a warning that stays | Shipped, if it was missed. A later `DELIVERED` is shown but not marked: it may be the return reaching you |
| `DELIVERED` | delivered | Shipped if it was missed, then delivered, once |
| Any other | | Recorded, nothing else |

Medusa's own label (tracking number, carrier's link, and the admin path of the PDF) is written once the label is ready and the number known. Labels you add by hand are kept.

Events may come twice, late or out of order. The plugin keeps the facts it heard and derives the state from all of them (`src/boxtal/tracking.ts`), so the order of arrival changes nothing and progress never goes back. One exception shows what cannot be undone: a parcel already delivered in Medusa stays so when a return is heard afterwards, with a warning on the panel (`returned_after_delivery`).

A native update that fails, for example because another action holds the order, is retried after five minutes, then less and less often.

## Read-backs

Events can be lost. "Fetch again" on the panel reads everything back now, and a job (`medusa-plugin-boxtal-read-back-labels`, every ten minutes) does so for the labels still waiting. Neither can buy or cancel.

- A label not ready yet is read after five minutes, doubling up to six hours. Once only the tracking is followed, every three hours per parcel, and each event pushes that back. Nothing more once the parcel is delivered.
- A run handles 25 fulfilments at most, and stops at Boxtal's first 429.
- After 30 days without any change, the job gives up, and says so on the panel (`read_back_stopped`) and in the log. "Fetch again" starts it over.
- After each start of the server, the job looks at every open Boxtal fulfilment, whatever its age.
