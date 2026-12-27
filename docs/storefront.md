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

`POST /store/boxtal/pickup-points` lists the points nearest first:

```json
{ "cart_id": "cart_…", "shipping_option_id": "so_…", "street": "12 rue Imaginaire", "postal_code": "75001", "city": "Paris" }
```

`street`, `postal_code` and `city` are optional, and always in the country of the cart's shipping address:

| Sent | Searched around |
|---|---|
| none of them | the shipping address, street included |
| `postal_code`, `city` or both, with or without `street` | exactly that place |
| `street` alone | that street in the postcode of the shipping address, then in its whole town |

`street` is one line with the house number, as people write it (`12 bis rue Imaginaire`, `Rathausstraße 15`). The route changes nothing: it is a `POST` so that a buyer's address is never in a URL, which request logs keep. The street searched is sent to Boxtal.

```json
{
  "pickup_points": [{
    "code": "FR7500101", "name": "Bazar Imaginaire", "network": "MONR_NETWORK",
    "offer_code": "MONR-CpourToi", "carrier": "Mondial Relay", "service": "…", "amount": 5.52,
    "address": { "street": "2 rue Imaginaire", "city": "Paris", "postal_code": "75001", "country_code": "fr" },
    "latitude": 48.858217, "longitude": 2.3522,
    "opening_hours": [{ "day": "monday", "periods": [{ "opens": "09:00", "closes": "12:30" }] }],
    "distance_m": 30
  }],
  "search": { "country_code": "fr", "street": "12 rue Imaginaire", "postal_code": "75001", "city": "Paris" },
  "street_found": true,
  "offers": [{ "offer_code": "MONR-CpourToi", "carrier": "Mondial Relay", "service": "…", "network": "MONR_NETWORK", "amount": 5.52, "status": "ok", "points": 8 }]
}
```

`amount` is what the cart will be charged with that point. An offer whose `status` is `unavailable` (its search or price failed) or `not_offered` lists no point, without hiding the others'. No point at all means that no carrier has one there.

`street_found` is `false` when Boxtal does not know the street: the points are then those around the postcode and the city, so tell the buyer. Boxtal does not say it itself: the plugin compares with the same search without the street. The field is absent when no street was searched, or when it cannot be told.

Refusals are `{ type, code, message, retry_after? }`:

| Status | `code` |
|---|---|
| 400 | `invalid_search`, `not_a_pickup_option`, `no_shipping_address` |
| 404 | `cart_not_found` |
| 409 | `cart_completed`, `boxtal_disabled` |
| 429, 503 | `throttled`, `unavailable`, with `retry-after` |

The choice, with the point's own `offer_code`:

```json
{ "option_id": "so_…", "data": { "pickup_point_code": "FR7500101", "offer_code": "MONR-CpourToi", "pickup_point_search": { "country_code": "fr", "street": "12 rue Imaginaire", "postal_code": "75001", "city": "Paris" } } }
```

`pickup_point_search` is the `search` of the answer, **sent back unchanged**; without it, the point is looked for around the shipping address. Rebuilt from the postcode and the city alone, it may get the point refused: Boxtal lists other points around a town than around a street. The plugin asks Boxtal again and keeps the point only if it is still listed. The method's `data.pickup_point` then holds its name, address and opening hours, and `data.search` the place searched, street included.

A point belongs to the address it was chosen for: when the address changes, Medusa removes the method, and the buyer chooses again.

### A known limit of the search

Searches are limited per cart (`perCallerPerMinute`) and in all (`globalPerMinute`). A request counts once for its cart, twice when a street sent alone is looked for in the whole town; a cart with no search left for that gets the points around the postcode. In all, each offer asked of Boxtal counts, plus one search without the street, kept in memory for the next street of the same town.

Anybody can open many carts. One visitor who does can use up the search for all the others: they get `throttled`, for a minute at most once that visitor stops. The check made when a point is chosen has a count of its own with the same `globalPerMinute`, and can be used up the same way. If this matters to you, limit requests per address in front of `/store/`.

Labels are not concerned: the check made when your staff buy one counts in all, but is never refused.

## Completion

`POST /store/carts/:id/complete` answers 400 with this when the delivery can no longer be sold:

```json
{ "type": "not_allowed", "code": "boxtal_delivery_refused", "message": "…" }
```

Whatever the reason (option retired, country no longer served, stale point, offer no longer quoted, Boxtal switched off), send the buyer back to the delivery step. Test the code (`BOXTAL_DELIVERY_REFUSED_CODE`), never the message: it is English and may change. Medusa's JS SDK gives it as `code` on the error it throws (`FetchError`) from 2.24 on; with 2.23.2, read it from the response body yourself.

The order is not created and nothing is paid. When Boxtal merely quotes another price, or does not answer, the cart completes at the price the buyer agreed to. The check can cost one quotation request per Boxtal method.
