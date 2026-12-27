# Boxtal on Medusa's own records, and a label is never bought twice by a retry

This plugin connects Boxtal to any Medusa v2 shop (the README names the versions tried) through what Medusa already has for shipping: a fulfilment provider, shipping options, and the `data` of shipping methods and fulfilments. It adds no table: the pickup point is in the shipping method's `data`, the label and its tracking in the fulfilment's `data`. Medusa then stays the one place that knows an order's state, and the plugin can be added to a shop without a migration of its own.

A label costs money, and Boxtal accepts the same external id twice and offers no search by it. So buying is a step of its own, after Medusa has created the fulfilment: under a lock on the order, the plugin saves that a purchase is on its way, sends one request, and never retries it. Unless the outcome is proven, no other purchase is possible until an event from Boxtal or a person settles it. We prefer an order that waits for a person to a second paid label.

Not here: one shop's prices, countries, texts or rules. They arrive as options, or in the shipping options the shop creates.

## Considered Options

- **Buying the label inside Medusa's "create fulfilment".** Turned down: Medusa deletes the fulfilment when its provider throws. After a time-out nothing would remember the purchase, and the next try could buy a second label.

## Consequences

- Medusa's own "create fulfilment" prepares a parcel and buys nothing.
- The database does not enforce that one Boxtal order belongs to one fulfilment. The plugin checks it under locks, which need a locking provider shared by every server process, such as Medusa's Postgres one.
- Medusa's own routes could cancel or ship a fulfilment while its label is being bought, so the plugin guards them. Each new Medusa version must be checked for new ones.
