import { z } from '@medusajs/framework/zod'

/** No body, or an empty one. */
export const EmptyBody = z.object({}).strict()

export const ResolveBoxtalPurchaseBody = z.union([
  z.object({
    boxtal_order_id: z.string().trim().min(1).max(128).regex(/^[\w-]+$/, 'A Boxtal order id holds letters, digits, - and _ only.'),
  }).strict(),
  z.object({
    not_created: z.literal(true),
  }).strict(),
])

export type ResolveBoxtalPurchaseBody = z.infer<typeof ResolveBoxtalPurchaseBody>

/** `GET /store/boxtal/pickup-points`. */
export const PickupPointsQuery = z.object({
  cart_id: z.string().trim().min(1).max(64).regex(/^[\w-]+$/),
  shipping_option_id: z.string().trim().min(1).max(64).regex(/^[\w-]+$/),
  postal_code: z.string().max(32).optional(),
  city: z.string().max(120).optional(),
}).strict()

export type PickupPointsQuery = z.infer<typeof PickupPointsQuery>
