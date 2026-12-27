# medusa-plugin-boxtal

Ship [Medusa](https://medusajs.com) v2 orders with [Boxtal](https://www.boxtal.com): home and pickup-point delivery at checkout, labels bought from the order page, tracking that moves the order to shipped and delivered.

> **Not made by Boxtal.** This is an independent plugin: Boxtal did not write, review or endorse it.
>
> **Not proven in production yet.** It was tried end to end against Boxtal's *test* environment only (quotations, pickup points, labels, signed events, simulated tracking, cancellation). No live label has been bought with it. Buy one yourself, and check it, before you rely on it.

## What it does

- **Checkout.** Home delivery and pickup points as Medusa shipping options, priced live by Boxtal for the cart, with a flat fallback price when Boxtal does not answer. One option can hold several carriers: the cheapest is sold, or the one the buyer picks.
- **Labels.** A "Boxtal shipping" panel on the order page (and Admin API routes) buys, cancels and downloads the label. A purchase is sent once and never repeated: when Boxtal's answer is lost, the order is marked "to check with Boxtal" instead of risking a second paid label.
- **Tracking.** Boxtal's signed events fill in the tracking number, then mark the order shipped at the first scan and delivered at delivery. A job reads back what an event missed.
- **Trying it for free.** A local stand-in for Boxtal's API comes with the package: develop and test without an account.

## What it does not do

- **One item per order.** A label is bought for an order of one item, quantity 1, in one parcel. An order of several items is accepted at checkout but must be shipped another way.
- No returns, no carrier collection (the sender drops the parcel off), no insurance, no customs documents.
- Euros only. The default list of offers ships from France, to France and the EU.
- The admin panel and the messages are in English.
- It creates no shipping option, no Boxtal account and no webhook subscription for you.

## What it needs

| | |
|---|---|
| Medusa | **2.23.2**, **2.25.2** or **2.25.5**: the versions it was tried on, and the only ones `peerDependencies` accept |
| Node | 24.15 or later in the 24 line |
| Database | Postgres, through Medusa's Postgres locking provider (below) |
| Boxtal | An API v3 application (access key, secret key). For live prices, API v1 keys too |

The plugin adds no table and has no migration. Medusa's locking provider has one.

## Install

In the folder of your Medusa application:

```bash
npm install medusa-plugin-boxtal
```

If Medusa then stops with `Cannot find module 'ajv/dist/core'`, run `npm install ajv@8`: in Medusa's starter project, npm removes that package whenever you add another one, this plugin or not.

In `medusa-config.ts`, the plugin and its fulfilment provider take the same options:

```ts
import type { BoxtalOptions } from 'medusa-plugin-boxtal/boxtal'
import { defineConfig, loadEnv } from '@medusajs/framework/utils'

loadEnv(process.env.NODE_ENV || 'development', process.cwd())

const boxtal: BoxtalOptions = process.env.BOXTAL_ENABLED === 'true'
  ? {
      enabled: true,
      accessKey: process.env.BOXTAL_ACCESS_KEY!,
      secretKey: process.env.BOXTAL_SECRET_KEY!,
      webhookSecret: process.env.BOXTAL_WEBHOOK_SECRET!,
      apiUrl: process.env.BOXTAL_API_URL!, // https://api.boxtal.build is Boxtal's test environment
      packageContent: { id: 'content:v1:...', description: 'What you sell' }, // needed to buy a label
      defaultParcel: { weightKg: 0.5, lengthCm: 30, widthCm: 20, heightCm: 5 }, // for a variant without its own
    }
  : { enabled: false }

module.exports = defineConfig({
  // projectConfig: ...
  plugins: [{ resolve: 'medusa-plugin-boxtal', options: boxtal }],
  modules: [
    {
      // Shared by every server process, so that two of them never buy the same label.
      resolve: '@medusajs/medusa/locking',
      options: {
        providers: [{ resolve: '@medusajs/medusa/locking-postgres', id: 'locking-postgres', is_default: true }],
      },
    },
    {
      // Declaring this module replaces Medusa's default list: keep the manual provider.
      resolve: '@medusajs/medusa/fulfillment',
      options: {
        providers: [
          { resolve: '@medusajs/medusa/fulfillment-manual', id: 'manual' },
          ...(boxtal.enabled ? [{ resolve: 'medusa-plugin-boxtal/providers/boxtal', id: 'boxtal', options: boxtal }] : []),
        ],
      },
    },
  ],
})
```

In `.env`, with made-up values that work with the stand-in below:

```bash
BOXTAL_ENABLED=true        # anything else leaves Boxtal off
BOXTAL_ACCESS_KEY=dev
BOXTAL_SECRET_KEY=dev
BOXTAL_WEBHOOK_SECRET=dev
BOXTAL_API_URL=http://127.0.0.1:9010
```

```bash
npx medusa db:migrate   # the locking provider's table
```

Then, in the shop:

1. **Sender.** On the stock location's address, set the street, postcode, city, country and phone, and in the address `metadata`: `boxtal_sender_first_name`, `boxtal_sender_last_name`, `boxtal_sender_email`.
2. **Provider.** Enable `boxtal_boxtal` on the stock location, beside the manual provider.
3. **Shipping options.** Create one per way you deliver, with the provider `boxtal_boxtal`: see [shipping options](docs/shipping-options.md).
4. **Weights and sizes.** Set the weight and the three dimensions on each variant (grams and centimetres by default): those of the product are not read. `defaultParcel` stands in for a variant without them; leave it out to have such a label refused instead.
5. **Webhook.** At Boxtal, subscribe `https://<your Medusa>/hooks/boxtal` to `DOCUMENT_CREATED` and `TRACKING_CHANGED`, with your `webhookSecret`: see [tracking](docs/tracking.md#the-webhook).

Boxtal's production addresses are refused unless you also set `allowProduction: true`. Every option is in [docs/options.md](docs/options.md).

## Try it without a Boxtal account

With the configuration and the `.env` above, start the stand-in in the folder of your Medusa application. It takes the same three values, webhook secret included:

```bash
BOXTAL_ACCESS_KEY=dev BOXTAL_SECRET_KEY=dev BOXTAL_WEBHOOK_SECRET=dev \
BOXTAL_STAND_IN_PORT=9010 BOXTAL_STAND_IN_CALLBACK_URL=http://localhost:9000/hooks/boxtal \
npx boxtal-stand-in
```

Then, with Medusa started (`npx medusa develop`):

1. Do steps 1 to 3 above: sender, provider, shipping option.
2. Place an order of one item with that option, and capture its payment.
3. Choose "Ship this order" on the order's page.

[A first order](docs/stand-in.md#a-first-order) has these three as commands to paste. At last, let the parcel travel:

```bash
curl http://127.0.0.1:9010/__stand-in/orders                              # the Boxtal order's id
curl -X POST http://127.0.0.1:9010/__stand-in/orders/<id>/simulate -d '{}' # label ready, then scans, then delivered
```

Its prices, points and labels are invented. It can also fail on purpose: [docs/stand-in.md](docs/stand-in.md).

## What a storefront calls

All of it is Medusa's Store API, plus one route for the points.

| Step | Request |
|---|---|
| List the options | `GET /store/shipping-options?cart_id=…` |
| Price one | `POST /store/shipping-options/:id/calculate` with `{ "cart_id" }`. The answer's `calculated_price` also names the offer (`boxtal_offer`) and the carriers quoted (`boxtal_offers`) |
| Find pickup points | `POST /store/boxtal/pickup-points` with `{ "cart_id", "shipping_option_id" }`: around the delivery address, or around the `street`, `postal_code` and `city` you add |
| Choose | `POST /store/carts/:id/shipping-methods` with `{ "option_id" }`; for a point, add `"data": { "pickup_point_code", "offer_code", "pickup_point_search" }`, the last being the `search` of the answer, unchanged |
| Complete | `POST /store/carts/:id/complete`. A 400 with `"code": "boxtal_delivery_refused"` means one thing: send the buyer back to choose a delivery. Medusa's JS SDK gives it as `code` on the error it throws, from 2.24 on |

The buyer's phone number is needed on the shipping address: Boxtal refuses a label without it. Details and answers: [docs/storefront.md](docs/storefront.md).

## More

- [Options](docs/options.md): every option, and switching Boxtal off
- [Shipping options](docs/shipping-options.md): offers, speeds, countries, live prices, retiring an option
- [Storefront](docs/storefront.md): prices, the buyer's choice of carrier, pickup points, refusals
- [Labels](docs/labels.md): Admin API, what each answer of Boxtal means, one Boxtal order per fulfilment
- [Tracking](docs/tracking.md): webhook, statuses, read-backs
- [What it changes in Medusa](docs/guards.md): workflow hooks, guarded routes, the Store API, locks
- [Stand-in](docs/stand-in.md)
- [Changelog](CHANGELOG.md), [contributing](CONTRIBUTING.md), [reporting a security problem](SECURITY.md)

## Licence

[MIT](LICENSE). "Boxtal" and the carriers' names belong to their owners.
