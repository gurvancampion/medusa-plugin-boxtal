# Options

The plugin and its provider take the same object, `BoxtalOptions` (from `medusa-plugin-boxtal/boxtal`). A wrong option stops Medusa at start with a message that names it and never prints a value (`BoxtalOptionsError`, with `option` and `reason`, so that you can name your own environment variable instead). The plugin reads no environment variable itself.

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` switches Boxtal off, see below. Then no credential is needed |
| `accessKey`, `secretKey` | required | The API v3 application's keys |
| `webhookSecret` | required | The secret of your webhook subscriptions |
| `apiUrl` | required | A loopback `http` address (the stand-in), `https://api.boxtal.build` (Boxtal's test environment), or `https://api.boxtal.com` with `allowProduction`. Anything else is refused |
| `allowProduction` | `false` | Allows Boxtal's production hosts: API v3, which bills labels, and API v1. Pass `true` in your production process only |
| `packageContent` | none | `{ id, description }`: Boxtal's content category (`content:v1:…`, from `GET /shipping/v3.1/content-category`) and a description. A label is refused without it |
| `defaultParcel` | none | `{ weightKg, lengthCm, widthCm, heightCm }` for a variant without a weight or without its three dimensions. Without it, such a label is refused |
| `weightUnit`, `dimensionUnit` | `g`, `cm` | The units of your variants: `g`, `kg`, `lb`, `oz`; `mm`, `cm`, `m`, `in` |
| `labelType` | Boxtal's account setting | `PDF_A4` or `PDF_10x15` |
| `requireCapturedPayment` | `true` | `false` also buys labels for an authorised payment |
| `catalogue` | `DEFAULT_CATALOGUE` | The Boxtal offers you may sell, see [shipping options](shipping-options.md#offers) |
| `liveRates` | none | Live checkout prices, below |
| `pickupPoints` | below | Cache and limits of the point search |
| `requestTimeoutMs` | `15000` | Time limit of one request to Boxtal (100 to 120000) |
| `lockTimeoutSeconds` | request limit + 10 s | How long a label action waits for another one on the same order (1 to 600) |
| `documentHosts` | `document.boxtal.com`, `document.boxtal.build` | Where the label PDF may be fetched from, over HTTPS (`*.example.com` for subdomains). Not used with the stand-in: only its own address is |
| `registerHooks` | `true` | `false` leaves three Medusa workflow hooks to you, see [what it changes in Medusa](guards.md#workflow-hooks) |

## `liveRates`

Boxtal's API v3 has no quotation, its API v1 does, with its own keys. Without them, every Boxtal option charges its fallback price.

| Field | Default | Meaning |
|---|---|---|
| `accessKey`, `secretKey` | none | The API v1 keys, both or neither |
| `apiUrl` | required with the keys | The path included: `<stand-in>/api/v1`, `https://test.envoimoinscher.com/api/v1`, or `https://www.envoimoinscher.com/api/v1` with `allowProduction` |
| `contentCode` | required with the keys | Boxtal's content code of your parcels: `40110` when `packageContent.id` is `content:v1:40110` |
| `defaultItem` | 0.5 kg, 30 × 20 × 5 cm | The measures of an item without its own |
| `senderType`, `recipientType` | `entreprise`, `particulier` | Boxtal's party types |
| `fallbackAmounts` | none | `{ [offer code]: EUR }` for an option without its own `fallback_amount` |
| `offers` | the code's two halves | `{ [offer code]: { operator, service } }` where API v1 names an offer otherwise |
| `timeZone` | `Europe/Paris` | The sender's, for the day of the hand-over |
| `timeoutMs` | `4000` | Time limit of one quotation (100 to 60000) |
| `cacheTtlMs`, `failureTtlMs`, `cacheMaxEntries` | `300000`, `30000`, `500` | How long a quotation, then a failure, is kept in memory, and how many |

## `pickupPoints`

| Field | Default | Meaning |
|---|---|---|
| `cacheTtlMs`, `cacheMaxEntries` | `120000`, `200` | How long a search is kept in memory, and how many |
| `maxResults` | `20` | Points answered at most (1 to 100) |
| `perCallerPerMinute`, `globalPerMinute` | `12`, `120` | Searches per cart, and in all, per server process. See the [known limit](storefront.md#a-known-limit-of-the-search) |
| `backOffMs` | `15000` | The first wait after Boxtal refuses or fails, doubled at each failure in a row up to five minutes |

## Switching Boxtal off

Keep the plugin registered with `{ enabled: false }` rather than removing it, and leave its provider out. What Boxtal already did then stays safe and visible:

- Boxtal options are neither listed nor accepted on a cart, and a cart that already holds one cannot be completed (the buyer chooses again);
- the order page shows the labels as they were, with no action; every action route answers 409 `boxtal_disabled`;
- the webhook answers 503 and writes nothing, so that Boxtal retries later; the scheduled job does nothing.

Switched on again, every label is where it was.
