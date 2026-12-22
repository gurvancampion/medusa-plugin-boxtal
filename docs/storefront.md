# Storefront

Everything goes through Medusa's Store API with your publishable key.

## Prices

`POST /store/shipping-options/:id/calculate` with `{ "cart_id": "…" }` answers Medusa's shipping option. Beside the amount, `calculated_price` holds:

- `boxtal_offer`: the offer priced, `{ offer_code, carrier, service, delivery_days? }`;
- `boxtal_offers`: every offer Boxtal quoted for the address, the cheapest first for home delivery, each with its tax-inclusive `amount` on a home option. An offer at its fallback price is not in it, and the field is absent when none was quoted or the option has a single offer.

`delivery_days` is Boxtal's estimate in calendar days from the hand-over, not a promise. It may be absent.

For a pickup option, the price before a point is chosen is the cheapest: show it as "from".

An option that cannot be sold to this address has no price: do not offer it.

## Letting the buyer choose the carrier

`POST /store/carts/:id/shipping-methods`:

```json
{ "option_id": "so_…", "data": { "offer_code": "POFR-ColissimoAccess", "offer_chosen": true } }
```

Without `data`, the cheapest offer is taken. An offer the option does not have, that does not serve the country, or that Boxtal does not quote is refused (400) and the cart keeps its method. `offer_chosen` is only a note to yourself, kept on the method's `data`, to tell a choice from a default.

The offer is then fixed. If it can no longer be sold after the cart changes, Medusa drops the method and the buyer chooses again; nobody is charged for one carrier and shipped with another.

## Pickup points

`GET /store/boxtal/pickup-points?cart_id=…&shipping_option_id=…` searches around the cart's shipping address, nearest first. Add `postal_code` and `city` to search elsewhere in the same country.

```json
{
  "pickup_points": [{
    "code": "FR7500101", "name": "Bazar Imaginaire", "network": "MONR_NETWORK",
    "offer_code": "MONR-CpourToi", "carrier": "Mondial Relay", "service": "…", "amount": 5.52,
    "address": { "street": "2 rue Imaginaire", "city": "Paris", "postal_code": "75001", "country_code": "fr" },
    "latitude": 48.858217, "longitude": 2.3522,
    "opening_hours": [{ "day": "monday", "periods": [{ "opens": "09:00", "closes": "12:30" }] }],
    "distance_m": 180
  }],
  "search": { "country_code": "fr", "postal_code": "75001", "city": "Paris" },
  "offers": [{ "offer_code": "MONR-CpourToi", "carrier": "Mondial Relay", "service": "…", "network": "MONR_NETWORK", "amount": 5.52, "status": "ok", "points": 8 }]
}
```

`amount` is what the cart will be charged with that point. An offer whose `status` is `unavailable` (its search or price failed) or `not_offered` lists no point, without hiding the others'. No point at all means that no carrier has one there.

Refusals are `{ type, code, message, retry_after? }`:

| Status | `code` |
|---|---|
| 400 | `invalid_search`, `not_a_pickup_option`, `no_shipping_address` |
| 404 | `cart_not_found` |
| 409 | `cart_completed`, `boxtal_disabled` |
| 429, 503 | `throttled`, `unavailable`, with `retry-after` |

The choice, with the point's own `offer_code`:

```json
{ "option_id": "so_…", "data": { "pickup_point_code": "FR7500101", "offer_code": "MONR-CpourToi", "pickup_point_search": { "postal_code": "75001", "city": "Paris" } } }
```

Give `pickup_point_search` when the buyer searched elsewhere than their address. The plugin asks Boxtal again and keeps the point only if it is still listed. The method's `data.pickup_point` then holds its name, address and opening hours.

A point belongs to the address it was chosen for: when the address changes, Medusa removes the method, and the buyer chooses again.

### A known limit of the search

Searches are limited per cart (`perCallerPerMinute`) and in all (`globalPerMinute`), and anybody can open many carts. One visitor who does can use up the search for all the others: they get `throttled`, for a minute at most once that visitor stops. The check made when a point is chosen has a count of its own with the same `globalPerMinute`, and can be used up the same way. If this matters to you, limit requests per address in front of `/store/`.

Labels are not concerned: the check made when your staff buy one is outside these limits.

## Completion

`POST /store/carts/:id/complete` answers 400 with this when the delivery can no longer be sold:

```json
{ "type": "not_allowed", "code": "boxtal_delivery_refused", "message": "…" }
```

Whatever the reason (option retired, country no longer served, stale point, offer no longer quoted, Boxtal switched off), send the buyer back to the delivery step. Test the code (`BOXTAL_DELIVERY_REFUSED_CODE`), never the message: it is English and may change. Medusa's JS SDK keeps only an error's status and message, so read the code from the response body yourself.

The order is not created and nothing is paid. When Boxtal merely quotes another price, or does not answer, the cart completes at the price the buyer agreed to. The check can cost one quotation request per Boxtal method.
