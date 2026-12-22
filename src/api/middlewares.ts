import { defineMiddlewares, validateAndTransformBody, validateAndTransformQuery } from '@medusajs/framework/http'
import { GUARDED_ROUTES } from './guarded-routes'
import { guardRoute } from './guards'
import { hideBoxtalFulfillmentData } from './store-orders'
import { EmptyBody, PickupPointsQuery, ResolveBoxtalPurchaseBody } from './validators'

// The plugin's admin routes. Medusa authenticates every /admin route (session,
// bearer token or secret API key) before these run. The webhook route is
// authenticated by its signature, over the raw bytes: Medusa's body parsers
// are off for it, and the route reads at most 64 KiB itself. Medusa's own
// routes that cancel, ship or deliver a fulfilment (guarded-routes.ts) wait
// for the order's label lock and refuse a shipment or delivery of a purchase
// in doubt, and a run of a fulfilment workflow naming a Boxtal fulfilment is
// refused (guards.ts); no Store API answer shows a Boxtal fulfilment's data
// (store-orders.ts).
// All of them stay on while Boxtal is switched off.
export default defineMiddlewares({
  routes: [
    {
      // Every Store API route, every method: Medusa answers an order from
      // `GET /store/orders(/:id)`, `POST /store/carts/:id/complete` and the
      // order transfer routes, and others may come. Without `method`, Medusa
      // 2.23.2 mounts it with `router.use`, which `toExpressPath` makes
      // `/store/{*splat0}`: any path under /store.
      matcher: '/store/*',
      middlewares: [hideBoxtalFulfillmentData],
    },
    // Every Medusa 2.23.2 route that can cancel, ship, mark delivered or
    // write a fulfilment (docs/guards.md),
    // each its own entry: Medusa's router matches it as it matches the
    // route's handler, and the entry knows what it guards.
    ...GUARDED_ROUTES.map(route => ({ matcher: route.matcher, method: ['POST' as const], middlewares: [guardRoute(route)] })),
    {
      // The pickup points of a cart's pickup option (the publishable key is
      // required, as on every Store API route).
      matcher: '/store/boxtal/pickup-points',
      method: ['GET'],
      middlewares: [validateAndTransformQuery(PickupPointsQuery, {})],
    },
    {
      matcher: '/hooks/boxtal',
      method: ['POST'],
      bodyParser: false,
    },
    {
      matcher: '/admin/boxtal/orders/:id/fulfillments/:fulfillment_id/fetch',
      method: ['POST'],
      middlewares: [validateAndTransformBody(EmptyBody)],
    },
    {
      matcher: '/admin/boxtal/orders/:id/ship',
      method: ['POST'],
      middlewares: [validateAndTransformBody(EmptyBody)],
    },
    {
      matcher: '/admin/boxtal/orders/:id/fulfillments/:fulfillment_id/purchase',
      method: ['POST'],
      middlewares: [validateAndTransformBody(EmptyBody)],
    },
    {
      matcher: '/admin/boxtal/orders/:id/fulfillments/:fulfillment_id/cancel',
      method: ['POST'],
      middlewares: [validateAndTransformBody(EmptyBody)],
    },
    {
      matcher: '/admin/boxtal/orders/:id/fulfillments/:fulfillment_id/resolve',
      method: ['POST'],
      middlewares: [validateAndTransformBody(ResolveBoxtalPurchaseBody)],
    },
  ],
})
