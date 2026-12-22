# Shipping options

You create the shipping options, with the provider `boxtal_boxtal`, in the admin, through the Admin API or in a script. The provider's `getFulfillmentOptions` lists what an option may hold.

## Offers

An offer is one Boxtal shipping service, named by its code. The default catalogue, for parcels sent from France and dropped off by the sender:

| | Offers |
|---|---|
| Home | `MONR-DomicileFrance`, `MONR-DomicileEurope`, `POFR-ColissimoAccess`, `POFR-ColissimoAccessInternational`, `POFR-ColissimoExpertInternational`, `COPR-CoprRelaisDomicileNat`, `DLVG-DelivengoEasy`, `CHRP-Chrono18`, `CHRP-Chrono18BAL`, `CHRP-Chrono13`, `CHRP-Chrono10`, `CHRP-ChronoInternationalClassic`, `CHRP-ChronoInternationalColis` |
| Pickup point | `MONR-CpourToi`, `MONR-CpourToiEurope`, `CHRP-Chrono2ShopDirect`, `CHRP-Chrono2ShopEurope`, `POFR-ColissimoPickupStation`, `POFR-ColissimoPickupStationInternational`, `UPSE-StandardAP` |

Which countries each serves, and its size and weight limits, are Boxtal's and depend on your account: check them before you sell.

The `catalogue` option replaces the list. An entry is `{ code, deliveryType: 'home' | 'pickup_point', network?, carrier, service, limits? }`. A pickup offer names its network (`MONR_NETWORK`, `UPSE_NETWORK`, `CHRP_SHOP_ONLY_NETWORK`, `POFR_NETWORK`): the search keeps that network's points only, so a wrong one lists none. `limits` (`{ maxWeightKg?, maxLengthCm?, maxSumOfSidesCm? }`) refuses a parcel before anything is sent. Offers the carrier collects from the sender are left out: the plugin arranges no collection.

## One option, several carriers

An option holds one offer, or several of the same kind. With several, a shop sells delivery by speed ("Standard", "Express") or one list of pickup points, not a carrier. This is the option's `data`:

```json
{
  "id": "boxtal-home",
  "delivery_type": "home",
  "carrier": "Boxtal",
  "service": "Home delivery, several carriers",
  "offers": [
    { "offer_code": "MONR-DomicileEurope", "fallback_amount": 16, "countries": ["at", "be", "es", "lu", "nl", "pt"] },
    { "offer_code": "POFR-ColissimoExpertInternational", "fallback_amount": 17, "countries": ["be", "de", "es", "it"] }
  ]
}
```

- `id` is `boxtal-home` or `boxtal-pickup-points` (with `"delivery_type": "pickup_point"`). For a single offer, copy its entry from the provider's list instead (`offer_code` in place of `offers`).
- `countries` says where an offer is sold; without it, everywhere in the option's zone. An option is offered where at least one of its offers is. Here Germany is sold by Colissimo only.
- `fallback_amount`, in euros, is charged when Boxtal does not answer. It may be set on the option for all its offers.

You change any of this later with `POST /admin/shipping-options/:id` and the new `data`: no code change. From code, call the Fulfillment Module's `validateFulfillmentOption('boxtal_boxtal', data)` first: Medusa does not.

## Creating one

```bash
curl -X POST http://localhost:9000/admin/shipping-options -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{
  "name": "Standard delivery",
  "service_zone_id": "serzo_…",
  "shipping_profile_id": "sp_…",
  "provider_id": "boxtal_boxtal",
  "price_type": "calculated",
  "prices": [],
  "type": { "label": "Standard", "description": "Home delivery", "code": "standard" },
  "data": { "id": "boxtal-home", "delivery_type": "home", "carrier": "Boxtal", "service": "Home delivery, several carriers",
            "offers": [{ "offer_code": "MONR-DomicileFrance", "fallback_amount": 7 }, { "offer_code": "POFR-ColissimoAccess", "fallback_amount": 8 }] },
  "rules": [
    { "attribute": "enabled_in_store", "operator": "eq", "value": "true" },
    { "attribute": "is_return", "operator": "eq", "value": "false" },
    { "attribute": "boxtal_available", "operator": "eq", "value": "true" }
  ]
}'
```

Rules, all optional but the first recommended on every Boxtal option:

| Rule | Effect |
|---|---|
| `boxtal_available` `eq` `true` (`BOXTAL_AVAILABLE_RULE`) | Offered only while the plugin is loaded and on. Medusa itself keeps listing an option whose provider has gone |
| `boxtal_available` `ne` `true` (`BOXTAL_UNAVAILABLE_RULE`) | For your other options that should show only while Boxtal is off, such as a flat rate |
| `boxtal_destination_country` `in` `["be", "lu"]` | The cart's country, in lower case |
| `boxtal_retired` `eq` `true` (`BOXTAL_RETIRED_RULE`) | Retires the option, below |

## Prices

`"price_type": "flat"` keeps the price you set. `"calculated"` asks Boxtal's API v1 for the cart, from the stock location to the buyer's address, tax included, in euros. Creating a calculated option needs a fallback price.

- **The parcel** is the cart as one parcel: weights added, the longest length and width, heights stacked, rounded up to 100 g and to the centimetre.
- **Which offer.** The one the buyer named; else the cheapest Boxtal quotes (the first listed among equals); else, when none could be quoted, the first listed, at its fallback price. List the offers in the order you want to fall back on. The offer is saved with the cart's shipping method: the price, the check at completion and the label all use that one.
- **The fallback** is for a failure to get an answer: no API v1 keys, a time-out, a server error, refused keys, an incomplete address. It is logged with its reason, never with a key or the address.
- **Not sold.** When Boxtal does answer, but without the offer, or refuses to quote the shipment, the offer has no price and cannot be chosen. A Dutch postcode without its two letters is not quoted either.
- **Kept for five minutes** in memory: one request per sender's day, route, parcel and carrier. Callers asking for the same one share it.

## Retiring an option

Never delete a shipping option that has orders to ship: Medusa needs it to create their fulfilment, and those orders can no longer be shipped with Boxtal (`shipping_option_deleted`). Retire it with a rule instead:

```
POST /admin/shipping-options/:id/rules/batch
{ "create": [{ "attribute": "boxtal_retired", "operator": "eq", "value": "true" }] }
```

No cart is offered it any more, and orders already placed are shipped as before. Remove the rule to sell it again.
