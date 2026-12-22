/**
 * Reading what a label action needs from Medusa's records, and writing a
 * Boxtal fulfilment's `data` back. Each write is its own committed write
 * through the Fulfillment Module: never inside a transaction or a workflow
 * compensation that a failed request to Boxtal would roll back.
 */
import type { IFulfillmentModuleService, MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalFulfillmentData, ValidatedBoxtalPluginOptions } from '../../boxtal'
import type BoxtalModuleService from '../../modules/boxtal/service'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { getLastPaymentStatus } from '@medusajs/medusa/core-flows'
import { BOXTAL_PROVIDER_ID, BoxtalActionError } from '../../boxtal'
import { KeyedGate } from '../../lib/keyed-gate'
import { BOXTAL_MODULE } from '../../modules/boxtal'

export interface OrderItemRecord {
  id: string
  title?: string | null
  quantity: number
  unit_price?: number | null
  variant?: { weight?: number | null, length?: number | null, width?: number | null, height?: number | null } | null
}

export interface FulfillmentRecord {
  id: string
  provider_id?: string | null
  location_id?: string | null
  shipping_option_id?: string | null
  data?: Record<string, unknown> | null
  canceled_at?: string | Date | null
  shipped_at?: string | Date | null
  delivered_at?: string | Date | null
  created_at?: string | Date | null
  updated_at?: string | Date | null
  items?: { line_item_id?: string | null, quantity: number }[]
  /** Medusa's native labels of the fulfilment. */
  labels?: NativeLabelRecord[]
}

export interface NativeLabelRecord {
  id: string
  tracking_number: string
  tracking_url: string
  label_url: string
}

export interface AddressRecord {
  first_name?: string | null
  last_name?: string | null
  phone?: string | null
  company?: string | null
  address_1?: string | null
  address_2?: string | null
  city?: string | null
  postal_code?: string | null
  country_code?: string | null
  province?: string | null
  metadata?: Record<string, unknown> | null
}

export interface OrderRecord {
  id: string
  status?: string | null
  email?: string | null
  currency_code: string
  item_total?: number | null
  items: OrderItemRecord[]
  shipping_address?: AddressRecord | null
  shipping_methods: { id: string, name?: string | null, shipping_option_id?: string | null, data?: Record<string, unknown> | null }[]
  fulfillments: FulfillmentRecord[]
  payment_collections: { status: string, amount: number, captured_amount?: number | null, refunded_amount?: number | null }[]
}

const ORDER_FIELDS = [
  'id',
  'status',
  'email',
  'currency_code',
  'item_total',
  'items.id',
  'items.title',
  'items.quantity',
  'items.unit_price',
  'items.variant.weight',
  'items.variant.length',
  'items.variant.width',
  'items.variant.height',
  'shipping_address.*',
  'shipping_methods.id',
  'shipping_methods.name',
  'shipping_methods.shipping_option_id',
  'shipping_methods.data',
  'fulfillments.id',
  'fulfillments.provider_id',
  'fulfillments.location_id',
  'fulfillments.shipping_option_id',
  'fulfillments.data',
  'fulfillments.canceled_at',
  'fulfillments.shipped_at',
  'fulfillments.delivered_at',
  'fulfillments.created_at',
  'fulfillments.items.line_item_id',
  'fulfillments.items.quantity',
  'fulfillments.labels.id',
  'fulfillments.labels.tracking_number',
  'fulfillments.labels.tracking_url',
  'fulfillments.labels.label_url',
  'payment_collections.status',
  'payment_collections.amount',
  'payment_collections.captured_amount',
  'payment_collections.refunded_amount',
]

/** Everything a label action reads, fresh from Medusa: the order with its items, address, methods, fulfilments and payments. */
export async function loadOrder(container: MedusaContainer, orderId: string): Promise<OrderRecord> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: 'order', fields: ORDER_FIELDS, filters: { id: orderId } })
  if (!order)
    throw new BoxtalActionError('order_not_found', `There is no order ${orderId}.`, 404)
  const record = order as unknown as OrderRecord
  return {
    ...record,
    items: (record.items ?? []).filter(Boolean),
    shipping_methods: (record.shipping_methods ?? []).filter(Boolean),
    fulfillments: (record.fulfillments ?? []).filter(Boolean).map(fulfillment => ({ ...fulfillment, labels: (fulfillment.labels ?? []).filter(Boolean) })),
    payment_collections: (record.payment_collections ?? []).filter(Boolean),
  }
}

/** The order's fulfilment with this id, which must be a Boxtal one. */
export function boxtalFulfillmentOf(order: OrderRecord, fulfillmentId: string): FulfillmentRecord & { data: BoxtalFulfillmentData } {
  const fulfillment = order.fulfillments.find(candidate => candidate.id === fulfillmentId)
  if (!fulfillment)
    throw new BoxtalActionError('fulfillment_not_in_order', `The order ${order.id} has no fulfilment ${fulfillmentId}.`, 404)
  if (fulfillment.provider_id !== BOXTAL_PROVIDER_ID || typeof fulfillment.data?.state !== 'string')
    throw new BoxtalActionError('not_a_boxtal_fulfillment', `The fulfilment ${fulfillmentId} is not shipped through Boxtal.`, 400)
  return fulfillment as FulfillmentRecord & { data: BoxtalFulfillmentData }
}

/** The order's payment status, as Medusa's admin computes it (`captured`, `authorized`, `not_paid`...). */
export function paymentStatusOf(order: OrderRecord): string {
  return getLastPaymentStatus(order as never) as string
}

/**
 * The order's shipping methods made with a Boxtal option: those Medusa can
 * still make a fulfilment for (`usable`), and those whose option was deleted
 * since (`deleted`), for which it cannot.
 */
export async function boxtalMethods(container: MedusaContainer, order: OrderRecord): Promise<{ usable: OrderRecord['shipping_methods'], deleted: OrderRecord['shipping_methods'] }> {
  const ids = order.shipping_methods.map(method => method.shipping_option_id).filter((id): id is string => !!id)
  if (!ids.length)
    return { usable: [], deleted: [] }
  const fulfillments = container.resolve<IFulfillmentModuleService>(Modules.FULFILLMENT)
  const options = await fulfillments.listShippingOptions({ id: ids }, { select: ['id', 'provider_id', 'deleted_at'], withDeleted: true })
  const deletedAt = new Map(options.filter(option => option.provider_id === BOXTAL_PROVIDER_ID).map(option => [option.id, option.deleted_at]))
  const ours = order.shipping_methods.filter(method => !!method.shipping_option_id && deletedAt.has(method.shipping_option_id))
  return {
    usable: ours.filter(method => !deletedAt.get(method.shipping_option_id!)),
    deleted: ours.filter(method => !!deletedAt.get(method.shipping_option_id!)),
  }
}

export interface SenderRecord {
  name?: string | null
  address?: AddressRecord | null
}

/** The stock location the fulfilment ships from, with its address. */
export async function loadSender(container: MedusaContainer, locationId: string | null | undefined): Promise<SenderRecord> {
  if (!locationId)
    throw new BoxtalActionError('sender_incomplete', 'The fulfilment has no stock location, so there is no sender for the label.')
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [location] } = await query.graph({ entity: 'stock_location', fields: ['id', 'name', 'address.*'], filters: { id: locationId } })
  if (!location)
    throw new BoxtalActionError('sender_incomplete', `The stock location ${locationId} does not exist, so there is no sender for the label.`)
  return location as unknown as SenderRecord
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

/**
 * `next`, with an explicit `null` for every key that `current` has and `next`
 * lacks, recursively inside plain objects. The Fulfillment Module's update
 * deep-merges a JSON property into the stored one (MikroORM `assign` with
 * `mergeObjectProperties`, `@medusajs/utils` `mikro-orm-repository.js`
 * `update`): a key left out would keep its old value. Arrays are replaced
 * whole.
 */
export function replacingPatch(current: unknown, next: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(next))
    patch[key] = isPlainObject(value) && isPlainObject((current as Record<string, unknown> | null)?.[key]) ? replacingPatch((current as Record<string, unknown>)[key], value) : value
  if (isPlainObject(current)) {
    for (const key of Object.keys(current)) {
      if (!(key in next) && current[key] !== null)
        patch[key] = null
    }
  }
  return patch
}

/**
 * Replaces the fulfilment's `data` with `data`: one committed write. Keys
 * the stored data has and `data` lacks are written as `null` (see
 * `replacingPatch`), so a removed key reads as absent.
 */
export async function writeData(container: MedusaContainer, fulfillmentId: string, data: BoxtalFulfillmentData): Promise<void> {
  const fulfillments = container.resolve<IFulfillmentModuleService>(Modules.FULFILLMENT)
  const current = await fulfillments.retrieveFulfillment(fulfillmentId, { select: ['id', 'data'] })
  await fulfillments.updateFulfillment(fulfillmentId, { data: replacingPatch(current.data, data as unknown as Record<string, unknown>) })
}

/** The fulfilment as stored now, read again after a write. */
export async function readFulfillment(container: MedusaContainer, fulfillmentId: string) {
  const fulfillments = container.resolve<IFulfillmentModuleService>(Modules.FULFILLMENT)
  return await fulfillments.retrieveFulfillment(fulfillmentId, { select: ['id', 'data', 'canceled_at', 'shipped_at', 'delivered_at'] })
}

/** Every Boxtal fulfilment's id and data: to make sure a Boxtal order is bound to one fulfilment only. */
export async function listBoxtalFulfillments(container: MedusaContainer): Promise<{ id: string, data: Record<string, unknown> | null }[]> {
  const fulfillments = container.resolve<IFulfillmentModuleService>(Modules.FULFILLMENT)
  const list = await fulfillments.listFulfillments({ provider_id: BOXTAL_PROVIDER_ID }, { select: ['id', 'data'], withDeleted: true })
  return list.map(fulfillment => ({ id: fulfillment.id, data: fulfillment.data ?? null }))
}

/** A fulfilment as the webhook finds it: by id, with its provider, data and the order it belongs to. */
export interface LinkedFulfillmentRecord extends FulfillmentRecord {
  order?: { id: string } | null
}

const LINKED_FULFILLMENT_FIELDS = [
  'id',
  'provider_id',
  'data',
  'canceled_at',
  'shipped_at',
  'delivered_at',
  'created_at',
  'updated_at',
  'order.id',
  'labels.id',
  'labels.tracking_number',
  'labels.tracking_url',
  'labels.label_url',
]

/** The fulfilment with this id and its order, or undefined when there is none. */
export async function findFulfillmentWithOrder(container: MedusaContainer, fulfillmentId: string): Promise<LinkedFulfillmentRecord | undefined> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [fulfillment] } = await query.graph({
    entity: 'fulfillment',
    fields: LINKED_FULFILLMENT_FIELDS,
    filters: { id: fulfillmentId },
  })
  return fulfillment as unknown as LinkedFulfillmentRecord | undefined
}

/**
 * The Boxtal fulfilments the scheduled read-back may still concern, never
 * cancelled ones (nothing is read back or written natively for them):
 * - `all`: every one, whatever its age;
 * - otherwise every one still open in Medusa (not delivered), whatever its
 *   age (the set bounds itself: fulfilments finish), and the delivered ones
 *   written since `recentSince` (`updated_at`).
 * Every page of `pageSize`, in id order; the whole list is read before the
 * caller writes anything. The fulfilment's `data` has no filter in Medusa's
 * typed API: the caller compares it in the application.
 */
export async function listBoxtalFulfillmentsToScan(
  container: MedusaContainer,
  input: { recentSince: Date, pageSize: number, all?: boolean },
): Promise<LinkedFulfillmentRecord[]> {
  const base = { provider_id: BOXTAL_PROVIDER_ID, canceled_at: null }
  if (input.all)
    return await listPages(container, base, input.pageSize)
  return [
    ...await listPages(container, { ...base, delivered_at: null }, input.pageSize),
    ...await listPages(container, { ...base, delivered_at: { $ne: null }, updated_at: { $gte: input.recentSince.toISOString() } }, input.pageSize),
  ]
}

async function listPages(container: MedusaContainer, filters: Record<string, unknown>, pageSize: number): Promise<LinkedFulfillmentRecord[]> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const rows: LinkedFulfillmentRecord[] = []
  for (let skip = 0; ; skip += pageSize) {
    const { data } = await query.graph({
      entity: 'fulfillment',
      fields: LINKED_FULFILLMENT_FIELDS,
      filters: filters as never,
      pagination: { skip, take: pageSize, order: { id: 'ASC' } },
    })
    rows.push(...(data as unknown as LinkedFulfillmentRecord[]))
    if (data.length < pageSize)
      break
  }
  return rows
}

/** The locks a label action takes beside its order's: Boxtal order ids it binds or holds, and other orders whose fulfilments it writes. */
export interface LockScope {
  /** A Boxtal order id (or several) whose key is taken too (see `shippingOrderLockKey`). */
  boxtalOrderId?: string | readonly (string | undefined)[]
  /** Other orders whose keys are taken too: their fulfilments are written under them. */
  otherOrderIds?: readonly string[]
}

/**
 * Runs `job` under the order's lock (and the other keys of `scope`) if the
 * locks come within `waitMs`; otherwise answers `{ ran: false }` at `waitMs`
 * and `job` never runs. The Locking Module's own time-out cannot promise
 * that: the Postgres provider rolls its transaction back on time-out, and
 * the rollback waits on the connection whose lock query still waits for the
 * holder, so the time-out is only reported once the holder releases the lock.
 */
export async function tryUnderOrderLock<T>(container: MedusaContainer, orderId: string, waitMs: number, job: () => Promise<T>, scope: LockScope = {}): Promise<{ ran: true, value: T } | { ran: false }> {
  return await tryUnderLock(container, orderLockKeys(orderId, scope), waitMs, job)
}

/** The keys a label action takes: the orders' (`boxtal:label:`), then the Boxtal order ids' (`boxtal:shipping-order:`). */
function orderLockKeys(orderId: string, scope: LockScope): string[] {
  const ids = (Array.isArray(scope.boxtalOrderId) ? scope.boxtalOrderId : [scope.boxtalOrderId]).filter((id): id is string => !!id)
  return [orderLockKey(orderId), ...(scope.otherOrderIds ?? []).map(orderLockKey), ...ids.map(shippingOrderLockKey)]
}

/**
 * The process's queue per lock key, in front of the Locking Module
 * (`KeyedGate`): a process asks the database for a key once at a time, and
 * a caller that gives up waiting holds no connection.
 */
export const LOCK_GATE = new KeyedGate()

/**
 * `tryUnderOrderLock` on any keys of the plugin's, taken together. The keys
 * are first taken in this process's queue (`LOCK_GATE`), then from the
 * Locking Module, within `waitMs` in all; the queue is let go only once the
 * Locking Module's call has settled, so that a caller that gave up while the
 * database still waits never leaves a second waiter behind it.
 */
export async function tryUnderLock<T>(container: MedusaContainer, keys: string | string[], waitMs: number, job: () => Promise<T>): Promise<{ ran: true, value: T } | { ran: false }> {
  const started = Date.now()
  // One order for every caller (orders' keys before Boxtal order ids', each
  // sorted): two callers sharing keys never wait on each other in a circle.
  keys = [...new Set(Array.isArray(keys) ? keys : [keys])].sort()
  const release = await LOCK_GATE.acquire(keys, waitMs)
  if (!release)
    return { ran: false }
  const remainingMs = Math.max(waitMs - (Date.now() - started), 1)
  let phase = 'waiting' as 'waiting' | 'started' | 'abandoned'
  const work = executeUnderLock(container, keys, async () => {
    if (phase === 'abandoned')
      return { ran: false } as const
    phase = 'started'
    return { ran: true, value: await job() } as const
  }, { timeoutSeconds: Math.max(remainingMs / 1000, 1) })
  work.then(release, release)
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), remainingMs)
  })
  try {
    const first = await Promise.race([work, late])
    if (first !== 'late')
      return first
    if (phase === 'started')
      return await work // The job got the lock just in time: let it finish.
    phase = 'abandoned'
    work.catch(() => {}) // Settles once the holder releases the lock.
    return { ran: false }
  }
  catch (error) {
    if (error instanceof BoxtalActionError && error.code === 'busy')
      return { ran: false }
    throw error
  }
  finally {
    clearTimeout(timer)
  }
}

export function boxtalModule(container: MedusaContainer): BoxtalModuleService {
  return container.resolve<BoxtalModuleService>(BOXTAL_MODULE)
}

/** The plugin's checked options, Boxtal on or off (no credential when off). */
export function pluginOptions(container: MedusaContainer): ValidatedBoxtalPluginOptions {
  return boxtalModule(container).options()
}

/** Throws `boxtal_disabled` (409) when Boxtal is switched off: the first check of every label action. */
export function assertBoxtalEnabled(container: MedusaContainer): void {
  boxtalModule(container).enabledOptions()
}

/**
 * The key of the lock every label action on an order takes. The `boxtal:label:`
 * namespace keeps it apart from Medusa's own keys, which are bare record ids
 * (an order, a cart, a fulfilment or an inventory item id).
 */
export function orderLockKey(orderId: string): string {
  return `boxtal:label:${orderId}`
}

/**
 * The key of the lock taken to bind a Boxtal shipping order to a fulfilment
 * (operator resolution, read-back of a hinted id): two orders, each under its
 * own order lock, cannot both bind the same Boxtal order. Taken with the
 * order's lock, in one call and after it (`underOrderLock` with
 * `boxtalOrderId`), never nested inside it: the Postgres provider runs each
 * call in a transaction, and a call inside another's job would nest them.
 */
export function shippingOrderLockKey(boxtalOrderId: string): string {
  return `boxtal:shipping-order:${boxtalOrderId}`
}

/**
 * Runs `job` under the order's lock, through the Locking Module's public
 * interface, so that any provider the host configures is used. Only a
 * provider shared by every process (Postgres, Redis) keeps two processes from
 * buying the same label: the default in-memory one covers one process.
 *
 * The wait is bounded (`lockTimeoutSeconds`, or `timeoutSeconds`): past it,
 * `busy` (409) at once, whatever the provider (see `tryUnderOrderLock`), and
 * the job never runs. A second purchase that comes while the first one holds
 * the lock waits for it, then finds its booking. The keys of `scope` (Boxtal
 * order ids, other orders) are taken too, in the same call.
 */
export async function underOrderLock<T>(container: MedusaContainer, orderId: string, job: () => Promise<T>, options: LockScope & { timeoutSeconds?: number } = {}): Promise<T> {
  const { timeoutSeconds, ...scope } = options
  const seconds = timeoutSeconds ?? pluginOptions(container).lockTimeoutSeconds
  const locked = await tryUnderOrderLock(container, orderId, seconds * 1000, job, scope)
  if (!locked.ran)
    throw new BoxtalActionError('busy', 'Another Boxtal action on this order is still running: try again in a moment.', 409)
  return locked.value
}

/** The Locking Module's `execute` on a key; its time-out is reported as `busy`, late with the Postgres provider. */
async function executeUnderLock<T>(container: MedusaContainer, keys: string | string[], job: () => Promise<T>, options: { timeoutSeconds: number }): Promise<T> {
  const locking = container.resolve(Modules.LOCKING)
  let started = false
  try {
    return await locking.execute(keys, async () => {
      started = true
      return await job()
    }, { timeout: options.timeoutSeconds })
  }
  catch (error) {
    if (!started && /timed[- ]out|timeout/i.test((error as Error)?.message ?? ''))
      throw new BoxtalActionError('busy', 'Another Boxtal action on this order is still running: try again in a moment.', 409)
    throw error
  }
}
