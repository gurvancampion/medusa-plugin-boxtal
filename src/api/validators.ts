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

/** `POST /store/boxtal/pickup-points`: a place in the body stays out of the URL, and so out of every request log. */
export const PickupPointsBody = z.object({
  cart_id: z.string().trim().min(1).max(64).regex(/^[\w-]+$/),
  shipping_option_id: z.string().trim().min(1).max(64).regex(/^[\w-]+$/),
  street: z.string().max(1000).optional(),
  postal_code: z.string().max(32).optional(),
  city: z.string().max(120).optional(),
}).strict()

export type PickupPointsBody = z.infer<typeof PickupPointsBody>
