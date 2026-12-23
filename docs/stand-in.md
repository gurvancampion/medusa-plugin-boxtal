# The stand-in

A small HTTP server that plays Boxtal on your computer: no account, no cost, no network. It checks credentials, answers in the shape of Boxtal's API v3 and API v1, and signs its events. Everything it answers is invented: prices, points, labels, tracking numbers.

It is not Boxtal. It knows the offers of the default catalogue only in part, ships from France only, and is as faithful as the comparison made with Boxtal's test environment. Try yours there before going live.

## From the command line

`npx boxtal-stand-in` runs until Ctrl-C:

| Variable | |
|---|---|
| `BOXTAL_ACCESS_KEY`, `BOXTAL_SECRET_KEY` | Required: the credentials it accepts, any you make up |
| `BOXTAL_STAND_IN_PORT` | Default: a free port |
| `BOXTAL_WEBHOOK_SECRET`, `BOXTAL_STAND_IN_CALLBACK_URL` | The secret and address of its events |
| `BOXTAL_V1_ACCESS_KEY`, `BOXTAL_V1_SECRET_KEY` | For its quotation; default the two above |

Give the plugin `apiUrl: 'http://127.0.0.1:<port>'` and, for live prices, `liveRates.apiUrl: 'http://127.0.0.1:<port>/api/v1'`.

## A first order

For a new project of `create-medusa-app`, whose demo data has a region with France, a product and a stock location. It needs `curl` and `jq`, the stand-in and Medusa running as in the [README](../README.md#try-it-without-a-boxtal-account). Paste the blocks in one terminal, in the folder of the Medusa application.

```bash
npx medusa user -e admin@example.com -p supersecret
MEDUSA=http://localhost:9000
TOKEN=$(curl -s $MEDUSA/auth/user/emailpass -H 'Content-Type: application/json' -d '{"email":"admin@example.com","password":"supersecret"}' | jq -r .token)
admin() { curl -s "$MEDUSA/admin/$1" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "${@:2}"; }
KEY=$(admin 'api-keys?type=publishable' | jq -r '.api_keys[0].token')
store() { curl -s "$MEDUSA/store/$1" -H "x-publishable-api-key: $KEY" -H 'Content-Type: application/json' "${@:2}"; }
```

The sender, the provider and a home delivery at a calculated price (7 euros here, the fallback, without `liveRates`):

```bash
LOCATION=$(admin stock-locations | jq -r '.stock_locations[0].id')
admin "stock-locations/$LOCATION" -d '{ "address": {
  "address_1": "1 rue Imaginaire", "postal_code": "75001", "city": "Paris", "country_code": "fr", "phone": "+33100000000",
  "metadata": { "boxtal_sender_first_name": "Sample", "boxtal_sender_last_name": "Sender", "boxtal_sender_email": "sender@example.com" } } }' | jq .stock_location.id
admin "stock-locations/$LOCATION/fulfillment-providers" -d '{ "add": ["boxtal_boxtal"] }' | jq .stock_location.id
ZONE=$(admin "stock-locations/$LOCATION?fields=*fulfillment_sets.service_zones" | jq -r '.stock_location.fulfillment_sets[0].service_zones[0].id')
PROFILE=$(admin shipping-profiles | jq -r '.shipping_profiles[0].id')
OPTION=$(admin shipping-options -d '{
  "name": "Boxtal home delivery", "service_zone_id": "'$ZONE'", "shipping_profile_id": "'$PROFILE'",
  "provider_id": "boxtal_boxtal", "price_type": "calculated", "prices": [],
  "type": { "label": "Boxtal", "description": "Home delivery", "code": "boxtal-home" },
  "data": { "id": "boxtal-home", "delivery_type": "home", "carrier": "Boxtal", "service": "Home delivery", "offers": [{ "offer_code": "MONR-DomicileFrance", "fallback_amount": 7 }] },
  "rules": [{ "attribute": "enabled_in_store", "operator": "eq", "value": "true" }, { "attribute": "is_return", "operator": "eq", "value": "false" }]
}' | jq -r .shipping_option.id)
```

An order of one item, as a storefront places it, then its payment captured:

```bash
REGION=$(store regions | jq -r '[.regions[] | select(any(.countries[]; .iso_2 == "fr"))][0].id')
VARIANT=$(store products | jq -r '.products[0].variants[0].id')
CART=$(store carts -d '{ "region_id": "'$REGION'", "email": "buyer@example.com", "items": [{ "variant_id": "'$VARIANT'", "quantity": 1 }],
  "shipping_address": { "first_name": "Sample", "last_name": "Buyer", "address_1": "2 rue Imaginaire", "postal_code": "75001", "city": "Paris", "country_code": "fr", "phone": "+33600000000" } }' | jq -r .cart.id)
store "carts/$CART/shipping-methods" -d '{ "option_id": "'$OPTION'" }' | jq .cart.shipping_total
PAYMENTS=$(store payment-collections -d '{ "cart_id": "'$CART'" }' | jq -r .payment_collection.id)
store "payment-collections/$PAYMENTS/payment-sessions" -d '{ "provider_id": "pp_system_default" }' | jq .payment_collection.id
ORDER=$(store "carts/$CART/complete" -X POST | jq -r .order.id)
PAYMENT=$(admin "orders/$ORDER?fields=*payment_collections.payments" | jq -r '.order.payment_collections[0].payments[0].id')
admin "payments/$PAYMENT/capture" -X POST | jq .payment.captured_at
```

The label, which the button "Ship this order" buys too:

```bash
admin "boxtal/orders/$ORDER/ship" -X POST | jq '.fulfillment.state'     # "booked"
```

Let the parcel travel with the two `curl` of the README. Some fifteen seconds later the order is delivered:

```bash
admin "orders/$ORDER?fields=fulfillment_status" | jq .order.fulfillment_status
```

## Driving it

You drive it over HTTP, without credentials:

| Request | Does |
|---|---|
| `GET /__stand-in/orders` | The orders it holds |
| `GET`, `DELETE /__stand-in/calls` | The requests it received, without credentials; forgets them |
| `POST /__stand-in/orders/:id/simulate` | Walks the parcel to delivery with events, one every `stepMs` (2000). `{ "pickup": true }` for a pickup point |
| `POST /__stand-in/orders/:id/documents` | Makes the label ready without an event: a lost event |
| `POST /__stand-in/orders/:id/tracking` | Sets the status without an event: `{ "status": "SHIPPED" }` |
| `POST /__stand-in/events` | Sends one event: `{ "shippingOrderId", "type"?, "status"?, "signature"?: "wrong" }` |
| `POST /__stand-in/events/replay`, `GET /__stand-in/deliveries` | Sends an event again (`{ "eventId" }`); lists what was sent |
| `POST`, `DELETE /__stand-in/quotes` | Sets an offer's price (`{ "offer", "taxInclusive", "days"? }`) or leaves it out (`{ "offer", "quoted": false }`); forgets that |
| `POST /__stand-in/parcel-points/withdraw` | Closes a pickup point: `{ "code" }` |
| `POST`, `DELETE /__stand-in/script` | Makes the next matching request fail, below; forgets that |

## Streets

Its pickup points depend on the postcode only. A street changes the place searched, so the order and the distances of the points, never the points themselves. As at Boxtal, a street it does not know changes nothing, and it does not say so:

- a street with `introuvable` or `unknown` in it (`12 rue Introuvable`) is never known;
- one with `ailleurs` or `elsewhere` (`3 rue d'Ailleurs`) is known only in a search without a postcode, as a street of the town outside the postcode searched.

## Making it fail

```bash
curl -X POST http://127.0.0.1:9010/__stand-in/script \
  -d '{ "method": "POST", "path": "/shipping/v3.1/shipping-order", "behaviour": { "kind": "hang" } }'
```

The next purchase gets no answer, and becomes "to check with Boxtal". The kinds: `hang`, `drop` (closes the connection), `status` (`status`, `body`), `malformed`, `delay` (`ms`), `unsavable`; and for a label's link, `redirect`, `raw`, `oversized`. `hang`, `drop` and `malformed` create the order all the same, as a lost answer would: add `"create": false` for one that never arrived. `query` narrows the script to requests with those parameters.

## From your tests

```ts
import { startBoxtalStandIn } from 'medusa-plugin-boxtal/stand-in'

const standIn = await startBoxtalStandIn({ accessKey: 'test', secretKey: 'test', webhook: { secret: 'test' } })
// standIn.url, .calls(), .orders(), .script(), .sendEvent(), .simulateCarrier(), .setQuote(), .withdrawParcelPoint(), .reset(), .close()
```

`standInQuotePrice` and `standInParcelPointCode` compute the prices and point codes to expect, and `standInStreetIndex` which point is nearest to a street. The types say the rest. `integration-tests/` in the repository is a full example.
