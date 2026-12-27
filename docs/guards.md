# What the plugin changes in Medusa

## Workflow hooks

Medusa lets one handler consume a workflow hook. By default the plugin takes three:

| Hook | Why |
|---|---|
| `listShippingOptionsForCartWorkflow` and `listShippingOptionsForCartWithPricingWorkflow`, `setShippingOptionsContext` | Adds `boxtal_available` and `boxtal_destination_country`, which your options' [rules](shipping-options.md#creating-one) read |
| `completeCartWorkflow`, `validate` | Refuses a cart whose delivery can no longer be sold |

The last one looks at **every** shipping method of the cart, Boxtal's or not: Medusa's completion does not apply an option's rules again, so an option chosen before it was withdrawn would go through.

If you need one of these hooks too, set `registerHooks: false` (otherwise Medusa stops with "Cannot define multiple hook handlers") and call the plugin's handlers from yours:

```ts
import { completeCartWorkflow, listShippingOptionsForCartWithPricingWorkflow, listShippingOptionsForCartWorkflow } from '@medusajs/medusa/core-flows'
import { boxtalShippingOptionsContext, validateCartForBoxtal } from 'medusa-plugin-boxtal/workflows'

for (const workflow of [listShippingOptionsForCartWorkflow, listShippingOptionsForCartWithPricingWorkflow]) {
  workflow.hooks.setShippingOptionsContext(async ({ cart }, { container }) => ({
    ...await boxtalShippingOptionsContext(container, cart),
    // your own context
  }))
}

completeCartWorkflow.hooks.validate(async ({ cart }, { container }) => {
  await validateCartForBoxtal(container, cart)
  // your own checks
})
```

## Medusa routes the plugin guards

Medusa's own buttons and routes can cancel, ship or deliver a fulfilment while its label is being bought. For a Boxtal fulfilment, these wait for the label action under way (409 `busy` past `lockTimeoutSeconds`), then check:

| Route | Refused |
|---|---|
| `POST /admin/orders/:id/fulfillments/:fulfillment_id/cancel`, `POST /admin/fulfillments/:id/cancel` | While a label is booked, on its way or unknown: cancel it from the plugin's panel, which cancels at Boxtal first |
| `POST /admin/orders/:id/fulfillments/:fulfillment_id/shipments`, `POST /admin/fulfillments/:id/shipment` | While the purchase is on its way or unknown |
| `POST /admin/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered` | The same |
| `POST /admin/workflows-executions/:workflow_id/run` | For the seven workflows that write a fulfilment, whenever the body names a Boxtal one (409 `boxtal_fulfillment_protected`) |

These are every route of Medusa 2.23.2 that reaches a fulfilment's cancellation, shipment or delivery, and the same list holds in 2.25.2 and 2.25.5. The two routes 2.25.3 added, `POST /admin/workflows-executions/:workflow_id/cancel` and `…/compensation/retry`, act on a stored execution, and Medusa stores none of those seven workflows. Other fulfilments go through untouched.

This protects from accidents, not from an administrator who means harm, nor from your own code: a script or a subscriber that runs those workflows directly is not guarded. Even then the provider refuses to cancel a label that is live, and no second label is bought while one is.

## The Store API

Medusa lets a storefront ask for an order's `fulfillments` with every field. The plugin empties a Boxtal fulfilment's `data` in every `/store/*` answer that holds an `order` or `orders`, whether Boxtal is on or off, so that no Boxtal id or event reaches a buyer.

## Locks

The plugin takes Medusa's Locking Module with keys of its own: `boxtal:label:<order id>`, and `boxtal:shipping-order:<Boxtal order id>` when it ties a Boxtal order to a fulfilment. **Use a provider shared by all your server processes**, such as `@medusajs/medusa/locking-postgres`: Medusa's default works inside one process only, and two processes could then buy the same label.

Every wait is bounded, and the waiters of one process queue in memory, so that they never use up the database connections.

Medusa's own order workflows lock the order's id instead, for two seconds at most: the delivery on every version, the creation, cancellation and shipment of a fulfilment too since 2.25. When another action holds that lock, the plugin's shipment or delivery fails, is noted on the panel, and the job does it later.
