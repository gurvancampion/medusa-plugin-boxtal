/**
 * Read-backs: reading a fulfilment's Boxtal order, documents and tracking
 * back from Boxtal, for what an event did not bring (a lost event, an event
 * that named a purchase whose outcome was not saved yet), then bringing
 * Medusa's native records in line (`native.ts`). Run by "fetch again" (the
 * admin route), by the scheduled job, and after a webhook event.
 *
 * A read-back can never buy or cancel: it is given only the read-only client
 * (`BoxtalReader`: order, documents, tracking). Every write happens under the
 * order's lock, read-merge-write on the fulfilment's `data`.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalFulfillmentData, BoxtalReadBackStopReason, BoxtalReader, BoxtalSetAsideReason, PackageTracking } from '../../boxtal'
import type { NativeSyncResult } from './native'
import type { FulfillmentRecord, LinkedFulfillmentRecord } from './records'
import type { BoxtalFulfillmentView } from './view'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import {
  afterRefresh,
  BOXTAL_PROVIDER_ID,
  BoxtalActionError,
  BoxtalApiError,
  BoxtalTransportError,
  mergeDocuments,
  mergeTracking,
  readShippingDocuments,
  readShippingOrder,
  scheduleTrackingReadBack,
  setAside,
  trackingClosed,
} from '../../boxtal'
import { bindingProven, demoted, proven, sweepBoxtalOrder, sweepDuplicates } from './bindings'
import { shippingOrderData, verifyBoxtalOrder } from './boxtal-order'
import { nativeLabelOwed, nativeSyncDue, nativeWork, syncNativeLocked } from './native'
import { assertBoxtalEnabled, boxtalFulfillmentOf, boxtalModule, listBoxtalFulfillmentsToScan, loadOrder, pluginOptions, tryUnderOrderLock, underOrderLock, writeData } from './records'
import { fulfillmentView, lastAttempt } from './view'

/**
 * What a fulfilment waits for that only a read-back can bring: its
 * documents, the resolution of its purchase, or its tracking.
 */
export type ReadBackNeed = 'documents' | 'resolution' | 'tracking'

/** A booked parcel whose tracking may still change or confirm its binding. */
export function trackingOpen(fulfillment: Pick<FulfillmentRecord, 'canceled_at' | 'delivered_at'>, data: BoxtalFulfillmentData): boolean {
  return data.state === 'booked' && !!data.boxtal?.shipping_order_id && !fulfillment.canceled_at
    && (!bindingProven(data) || (!fulfillment.delivered_at && !trackingClosed(data.tracking)))
}

/**
 * Medusa's native label is owed (`nativeLabelOwed`) and Boxtal has not given
 * the tracking number and link it needs: the tracking is read back for them,
 * delivered or not, final or not.
 */
export function trackingNumberAwaited(orderId: string, fulfillment: Pick<FulfillmentRecord, 'id' | 'labels' | 'canceled_at'>, data: BoxtalFulfillmentData): boolean {
  return nativeLabelOwed(orderId, fulfillment, data) && !(data.tracking?.tracking_number && data.tracking?.tracking_url)
}

/**
 * Whether a fulfilment still waits for a read-back, and for what:
 * - a `booked` label whose documents are not known ready, or with a pending
 *   read-back: `documents`;
 * - a `booked` label ready, whose tracking is not final, or whose native
 *   label is owed without the tracking number it needs (delivered or not):
 *   `tracking` (read every `TRACKING_READ_BACK_INTERVAL_MS` while it may
 *   move, see `scheduleTrackingReadBack`, with the back-off for a number);
 * - an `unknown` (or `submitting`) purchase with a Boxtal order id learnt
 *   from a signed event or from the lost answer: `resolution`.
 * Nothing for a cancelled fulfilment, for a delivered one whose label is
 * known ready and written in Medusa, nor for an unknown purchase with no id
 * to read (Boxtal has no lookup by external id: the operator resolves it).
 */
export function readBackNeed(orderId: string, fulfillment: Pick<FulfillmentRecord, 'id' | 'labels' | 'canceled_at' | 'delivered_at'>, data: BoxtalFulfillmentData): ReadBackNeed | null {
  if (fulfillment.canceled_at)
    return null
  if (data.state === 'booked' && data.boxtal?.shipping_order_id) {
    // Delivered or not: a label Boxtal never said was ready is still owed.
    if (!data.documents?.label_ready || data.refresh?.pending)
      return 'documents'
    return trackingOpen(fulfillment, data) || trackingNumberAwaited(orderId, fulfillment, data) ? 'tracking' : null
  }
  if (fulfillment.delivered_at)
    return null
  if ((data.state === 'unknown' || data.state === 'submitting') && data.boxtal_order_id_hint)
    return 'resolution'
  return null
}

/**
 * Whether the scheduled job's time for this read-back has come (it backs off
 * after a miss). Never once it stopped (`refresh.stopped`): the shopkeeper's
 * "fetch again" starts it over.
 */
export function readBackDue(data: BoxtalFulfillmentData, now = Date.now()): boolean {
  if (data.refresh?.stopped)
    return false
  const next = data.refresh?.next_attempt_at
  return !next || Date.parse(next) <= now
}

/** How long the scheduled read-back keeps trying for a label Boxtal has not made ready, or a tracking that does not move. */
export const READ_BACK_GIVE_UP_DAYS = 30

/** When the label was booked (bought, or resolved), as far as the data says. */
function bookedAt(data: BoxtalFulfillmentData): string | undefined {
  return data.resolution?.at ?? lastAttempt(data)?.answered_at ?? data.boxtal?.read_at
}

/** What a read-back still waits for, to tell whether it gives up. */
export interface ReadBackWait {
  /** Boxtal's label document is not ready. */
  labelAwaited: boolean
  /** The tracking may still move. */
  tracking: boolean
  /** Medusa's label is owed and Boxtal gave no tracking number. */
  numberAwaited: boolean
}

/**
 * Why the scheduled read-back gives up now, if it does: the label still not
 * ready `READ_BACK_GIVE_UP_DAYS` after the booking, the tracking not moved
 * for as long, or the tracking number Medusa's label needs not given for as
 * long. Each is measured from the latest of the last change and the
 * shopkeeper's last "fetch again" (`refresh.restarted_at`). Written on the
 * fulfilment (`refresh.stopped`) and shown, never dropped silently. A run of
 * failures gives up the same way (`readBackFailingTooLong`).
 */
export function readBackGivesUp(data: BoxtalFulfillmentData, wait: ReadBackWait, now: number): BoxtalReadBackStopReason | undefined {
  const since = (value: string | undefined) => tooLong(data, value, now)
  if (wait.labelAwaited)
    return since(bookedAt(data)) ? 'label_not_ready' : undefined
  if (wait.tracking)
    return since(data.tracking?.changed_at ?? bookedAt(data)) ? 'tracking_stalled' : undefined
  if (wait.numberAwaited)
    return since(data.tracking?.changed_at ?? bookedAt(data)) ? 'tracking_number_missing' : undefined
  return undefined
}

/** Whether `READ_BACK_GIVE_UP_DAYS` have passed since `value`, or since the last "fetch again" if that is later. */
function tooLong(data: BoxtalFulfillmentData, value: string | undefined, now: number): boolean {
  const times = [value, data.refresh?.restarted_at].map(time => (time ? Date.parse(time) : Number.NaN)).filter(Number.isFinite)
  return times.length > 0 && now - Math.max(...times) > READ_BACK_GIVE_UP_DAYS * 86_400_000
}

/** A run of failed read-backs that has lasted `READ_BACK_GIVE_UP_DAYS` (since its first failure, or the last "fetch again"). */
export function readBackFailingTooLong(refresh: BoxtalFulfillmentData['refresh'], now: number): boolean {
  return !!refresh?.failing_since && tooLong({ refresh } as BoxtalFulfillmentData, refresh.failing_since, now)
}

/** The schedule with the read-back stopped for `reason`, and the warning in the log. */
function stoppedRefresh(container: MedusaContainer, fulfillmentId: string, refresh: NonNullable<BoxtalFulfillmentData['refresh']>, reason: BoxtalReadBackStopReason, at: string): NonNullable<BoxtalFulfillmentData['refresh']> {
  logger(container).warn(`medusa-plugin-boxtal: the scheduled read-back of fulfilment ${fulfillmentId} stopped (${reason}): check it with Boxtal, then "fetch again".`)
  const { next_attempt_at: _next, ...rest } = refresh
  return { ...rest, pending: false, stopped: { at, reason } }
}

export type ReadBackTrigger = 'admin' | 'job' | 'event'

export interface ReadBackResult {
  /** `done`: nothing left to wait for but the tracking; `waiting`: read, no label yet; `failed`: Boxtal could not be read; `set_aside`: a hinted id failed its checks; `skipped`: no read due. */
  outcome: 'done' | 'waiting' | 'failed' | 'set_aside' | 'skipped'
  rateLimited?: boolean
  /** A Boxtal order id the read-back just bound or proved: the caller sweeps its other holders once the locks are let go (`sweepBoxtalOrder`). */
  bound?: string
  /** The native updates made afterwards, if any were due. */
  native?: NativeSyncResult
}

const SET_ASIDE_CODES = new Set<string>(['boxtal_order_not_found', 'boxtal_order_mismatch', 'boxtal_order_bound_elsewhere', 'boxtal_order_of_another_shipment', 'boxtal_order_cancelled_unproven'])

/** A short code for what a failed read-back met: never a link or a body. */
function failureCode(error: unknown): { code: string, rateLimited: boolean } | undefined {
  if (error instanceof BoxtalApiError) {
    if (error.status === 429)
      return { code: 'rate_limited', rateLimited: true }
    return { code: error.status >= 500 ? 'boxtal_error' : `boxtal_status_${error.status}`, rateLimited: false }
  }
  if (error instanceof BoxtalTransportError)
    return { code: error.kind === 'timeout' ? 'timeout' : 'unreachable', rateLimited: false }
  if (error instanceof BoxtalActionError && error.code === 'boxtal_unreachable')
    return { code: 'malformed_answer', rateLimited: false }
  return undefined
}

/**
 * One read-back, under the order's lock (the caller holds it): Boxtal when a
 * read is due, then Medusa's native records (`syncNativeLocked`). "Fetch
 * again" (`admin`) always reads Boxtal, refuses when there is nothing to
 * read and reports Boxtal's failures; the job and an event's follow-up read
 * Boxtal only when due (it backs off) and record failures for later.
 */
async function readBackLocked(container: MedusaContainer, orderId: string, fulfillmentId: string, trigger: ReadBackTrigger, dueAt = Date.now(), lockedHint?: string): Promise<ReadBackResult> {
  const order = await loadOrder(container, orderId)
  const fulfillment = boxtalFulfillmentOf(order, fulfillmentId)
  const data: BoxtalFulfillmentData = fulfillment.data
  const need = readBackNeed(orderId, fulfillment, data)
  let readBoxtal = true
  if (trigger === 'admin') {
    // Any booked label of an active fulfilment may be read again, delivered included.
    const bookedLabel = data.state === 'booked' && !!data.boxtal?.shipping_order_id && !fulfillment.canceled_at
    if (!need && !bookedLabel) {
      throw new BoxtalActionError('nothing_to_fetch', data.state === 'unknown' || data.state === 'submitting'
        ? 'No Boxtal order id is known for this purchase yet: check with Boxtal and enter its order id.'
        : `The fulfilment's label is ${data.state}: there is nothing to fetch from Boxtal.`, 409)
    }
  }
  else {
    readBoxtal = !!need && readBackDue(data, dueAt)
    const native = nativeWork(orderId, fulfillment, data).length > 0 && (trigger === 'event' || nativeSyncDue(data, dueAt))
    if (!readBoxtal && !native)
      return { outcome: 'skipped' }
  }

  const result: ReadBackResult = readBoxtal
    ? await readBoxtalLocked(container, orderId, fulfillment, need, trigger, trigger === 'job' ? dueAt : Date.now(), lockedHint)
    : { outcome: 'skipped' }
  if (result.outcome === 'set_aside')
    return result
  return { ...result, native: await syncNativeLocked(container, orderId, fulfillmentId) }
}

/** The Boxtal part of a read-back: the order (resolving an unknown purchase), its documents, its tracking. */
async function readBoxtalLocked(
  container: MedusaContainer,
  orderId: string,
  fulfillment: FulfillmentRecord & { data: BoxtalFulfillmentData },
  need: ReadBackNeed | null,
  trigger: ReadBackTrigger,
  nowMs = Date.now(),
  lockedHint?: string,
): Promise<ReadBackResult> {
  let data: BoxtalFulfillmentData = fulfillment.data
  let bound: string | undefined
  const options = pluginOptions(container)
  const reader = boxtalModule(container).reader()
  const now = new Date(nowMs)
  const at = now.toISOString()
  if (trigger === 'admin') {
    // "Fetch again": the give-up clock starts over from now.
    const { stopped: _stopped, ...refresh } = data.refresh ?? { pending: false, attempts: 0 }
    data = { ...data, refresh: { ...refresh, restarted_at: at } }
  }
  try {
    if (data.state === 'unknown' || data.state === 'submitting') {
      const id = data.boxtal_order_id_hint!
      // Checked and bound under the id's own lock, taken with the order's by
      // the caller (`hintToBind`). A hint that changed since the locks were
      // chosen waits for the next read-back.
      if (id !== lockedHint) {
        if (trigger === 'admin')
          throw new BoxtalActionError('busy', 'The Boxtal order id named for this purchase just changed: fetch again.', 409)
        return { outcome: 'skipped' }
      }
      const { boxtal_order_id_hint: _hint, boxtal_order_id_hint_source: source, demoted: _demoted, ...rest } = data
      try {
        const verified = await verifyBoxtalOrder(container, reader, fulfillment.id, id, { rethrowTransient: true, ...(source ? { source } : {}) })
        const state = verified.shippingOrder.status === 'CANCELLED' ? 'cancelled' : 'booked'
        data = {
          ...rest,
          state,
          boxtal: shippingOrderData(verified.shippingOrder, 'refresh'),
          binding: { boxtal_order_id: id, proof: verified.proof, at },
          resolution: { at, by: 'refresh', boxtal_order_id: id, state, checks: [...verified.checks, `named_by_${source ?? 'hint'}`] },
        }
        await writeData(container, fulfillment.id, data)
        bound = id
      }
      catch (error) {
        if (!(error instanceof BoxtalActionError && SET_ASIDE_CODES.has(error.code)))
          throw error
        // The id fails its checks: set aside for the shopkeeper, never bound.
        // The purchase stays unknown, for the resolve route.
        data = setAside({ ...rest, refresh: afterRefresh(data.refresh, { done: true }, now) }, { at, reason: error.code as BoxtalSetAsideReason, boxtal_order_id: id })
        await writeData(container, fulfillment.id, data)
        logger(container).warn(`medusa-plugin-boxtal: the Boxtal order ${id} named for fulfilment ${fulfillment.id} (${source ?? 'hint'}) failed its checks (${error.code}); set aside for review.`)
        if (trigger === 'admin')
          throw error
        return { outcome: 'set_aside' }
      }
    }
    else if (need !== 'tracking' || trigger === 'admin' || !bindingProven(data)) {
      // A tracking-only read-back spares the order read: one request per
      // parcel. An unproven binding always reads its order.
      const id = data.boxtal!.shipping_order_id
      const shippingOrder = readShippingOrder(await reader.getShippingOrder(id))
      if (shippingOrder?.id === id)
        data = { ...data, boxtal: { ...data.boxtal!, ...shippingOrderData(shippingOrder, 'refresh') } }
      if (shippingOrder?.id === id && shippingOrder.status === 'CANCELLED' && !bindingProven(data) && id === lockedHint) {
        // Never concluded cancelled on the shopkeeper's word: back to unknown, for them to settle.
        await writeData(container, fulfillment.id, demoted(data, { at, reason: 'boxtal_order_cancelled' }))
        logger(container).warn(`medusa-plugin-boxtal: the Boxtal order ${id} entered for fulfilment ${fulfillment.id} reads cancelled at Boxtal, and nothing at Boxtal ties it to this fulfilment: ${fulfillment.id} is back to an unknown purchase, to resolve again.`)
        return { outcome: 'done' }
      }
    }

    if (data.state === 'booked' && !data.documents?.label_ready) {
      const documents = readShippingDocuments(await reader.getShippingDocuments(data.boxtal!.shipping_order_id))
      data = { ...data, documents: mergeDocuments(data.documents, documents, 'refresh', at, options.labelType) }
    }
    if (trackingOpen(fulfillment, data) || trackingNumberAwaited(orderId, fulfillment, data)) {
      const tracking = await readTracking(reader, data.boxtal!.shipping_order_id)
      const others = otherFulfillmentsNamed(tracking, fulfillment.id)
      if (!others.length && namesFulfillment(tracking, fulfillment.id) && !bindingProven(data) && data.boxtal!.shipping_order_id === lockedHint) {
        // Boxtal's tracking names this fulfilment: the shopkeeper's entry is proven.
        data = proven(data, 'tracking_external_id', at)
        bound = data.boxtal!.shipping_order_id
      }
      if (others.length && data.state === 'booked' && data.boxtal!.shipping_order_id === lockedHint) {
        // Boxtal's tracking names another fulfilment: an id the shopkeeper
        // entered is taken back; one Boxtal proved is flagged instead.
        if (!bindingProven(data)) {
          const id = data.boxtal!.shipping_order_id
          await writeData(container, fulfillment.id, demoted(data, { at, reason: 'tracking_names_another', byFulfillmentId: others[0] }))
          logger(container).warn(`medusa-plugin-boxtal: Boxtal's tracking of the order ${id} names the fulfilment ${others[0]}, not ${fulfillment.id}: ${fulfillment.id} is back to an unknown purchase, to resolve again.`)
          return { outcome: 'done' }
        }
        if (!data.binding_conflict) {
          data = { ...data, binding_conflict: { at, boxtal_order_id: data.boxtal!.shipping_order_id, fulfillment_ids: others } }
          logger(container).error(`medusa-plugin-boxtal: Boxtal's tracking of the order ${data.boxtal!.shipping_order_id} names the fulfilment ${others.join(', ')}, not ${fulfillment.id}, which Boxtal bound it to: its cancellation is held; check with Boxtal.`)
        }
      }
      data = { ...data, ...(tracking ? { tracking: mergeTracking(data.tracking, tracking, { fulfillmentId: fulfillment.id, at, source: 'refresh' }) ?? data.tracking } : {}) }
      if (!data.tracking)
        delete data.tracking
    }

    const wait: ReadBackWait = {
      labelAwaited: data.state === 'booked' && !data.documents?.label_ready,
      tracking: trackingOpen(fulfillment, data),
      numberAwaited: trackingNumberAwaited(orderId, fulfillment, data),
    }
    const labelAwaited = wait.labelAwaited
    let refresh = labelAwaited
      ? afterRefresh(data.refresh, { done: false }, now)
      : wait.tracking
        ? scheduleTrackingReadBack(data.refresh, now, true)
        : wait.numberAwaited
          ? afterRefresh(data.refresh, { done: false }, now)
          : afterRefresh(data.refresh, { done: true }, now)
    // The job gives up after a last read, saying why; "fetch again" starts over.
    const stop = trigger === 'admin' ? undefined : readBackGivesUp(data, wait, now.getTime())
    if (stop)
      refresh = stoppedRefresh(container, fulfillment.id, refresh, stop, at)
    data = { ...data, refresh }
    await writeData(container, fulfillment.id, data)
    return { outcome: labelAwaited ? 'waiting' : 'done', ...(bound ? { bound } : {}) }
  }
  catch (error) {
    const failure = failureCode(error)
    if (!failure)
      throw error
    // What was learnt before the failure is kept; the next read-back backs
    // off, and a run of failures gives up like a wait does.
    let refresh = afterRefresh(data.refresh, { done: false, error: failure.code }, now)
    if (trigger !== 'admin' && readBackFailingTooLong(refresh, now.getTime()))
      refresh = stoppedRefresh(container, fulfillment.id, refresh, 'read_failing', at)
    await writeData(container, fulfillment.id, { ...data, refresh })
    if (trigger === 'admin') {
      throw new BoxtalActionError('boxtal_unreachable', failure.rateLimited
        ? 'Boxtal asks to slow down: fetch again in a few minutes.'
        : 'Boxtal could not be read just now: fetch again in a moment.', 502)
    }
    return { outcome: 'failed', rateLimited: failure.rateLimited }
  }
}

/**
 * The parcel's tracking at Boxtal (`GET .../tracking`), or undefined while
 * there is none: Boxtal answers 422 (`NoPackageTrackingFoundException`)
 * until the carrier announces the parcel.
 */
async function readTracking(reader: BoxtalReader, id: string): Promise<PackageTracking[] | undefined> {
  try {
    const answer = await reader.getTracking(id)
    return Array.isArray(answer?.content) ? answer.content : undefined
  }
  catch (error) {
    if (error instanceof BoxtalApiError && (error.status === 404 || error.status === 422))
      return undefined
    throw error
  }
}

/**
 * The Boxtal order id whose lock a read-back takes with the order's: the id
 * it would bind (an unknown purchase's hint), or the booked one (a tracking
 * read may take it back, see `demoted`).
 */
function hintOf(data: BoxtalFulfillmentData): string | undefined {
  if (data.state === 'booked')
    return data.boxtal?.shipping_order_id
  return (data.state === 'unknown' || data.state === 'submitting') ? data.boxtal_order_id_hint ?? undefined : undefined
}

/** The fulfilment ids Boxtal's tracking names (`packageExternalId`). */
function fulfillmentsNamed(entries: PackageTracking[] | undefined): string[] {
  return [...new Set((entries ?? []).map(entry => entry?.packageExternalId).filter((value): value is string => typeof value === 'string' && !!value && value !== 'null'))]
}

/** The fulfilment ids Boxtal's tracking names when none is this one. */
function otherFulfillmentsNamed(entries: PackageTracking[] | undefined, fulfillmentId: string): string[] {
  const named = fulfillmentsNamed(entries)
  return named.includes(fulfillmentId) ? [] : named
}

/** Whether Boxtal's tracking names this fulfilment (`packageExternalId`): Boxtal's word that the order is its own. */
function namesFulfillment(entries: PackageTracking[] | undefined, fulfillmentId: string): boolean {
  return fulfillmentsNamed(entries).includes(fulfillmentId)
}

/** Sweeps the other holders of an id a read-back just bound; logged, never thrown. */
async function sweepBound(container: MedusaContainer, result: ReadBackResult | undefined): Promise<void> {
  if (!result?.bound)
    return
  try {
    await sweepBoxtalOrder(container, result.bound)
  }
  catch (error) {
    logger(container).warn(`medusa-plugin-boxtal: the sweep of the Boxtal order ${result.bound} failed (${(error as Error)?.name ?? 'error'}); the next run sweeps again.`)
  }
}

/**
 * Read before the locks are taken, to take the hinted id's lock with the
 * order's: the read-back checks under the locks that the hint is still the
 * same.
 */
async function hintToBind(container: MedusaContainer, orderId: string, fulfillmentId: string): Promise<string | undefined> {
  const order = await loadOrder(container, orderId)
  return hintOf(boxtalFulfillmentOf(order, fulfillmentId).data)
}

function logger(container: MedusaContainer) {
  return container.resolve(ContainerRegistrationKeys.LOGGER)
}

/**
 * "Fetch again": reads the fulfilment's Boxtal order and documents back now,
 * whatever the schedule, and answers its view. Refused (`nothing_to_fetch`)
 * when nothing can be read; `boxtal_unreachable` (502) when Boxtal could not
 * be read, with the next read-back scheduled. Never buys.
 */
export async function fetchLabelAgain(container: MedusaContainer, input: { orderId: string, fulfillmentId: string }): Promise<BoxtalFulfillmentView> {
  assertBoxtalEnabled(container)
  const hint = await hintToBind(container, input.orderId, input.fulfillmentId)
  await sweepBound(container, await underOrderLock(container, input.orderId, () => readBackLocked(container, input.orderId, input.fulfillmentId, 'admin', Date.now(), hint), { boxtalOrderId: hint }))
  const order = await loadOrder(container, input.orderId)
  const fulfillment = boxtalFulfillmentOf(order, input.fulfillmentId)
  return fulfillmentView(order, fulfillment, pluginOptions(container), boxtalModule(container).offer(fulfillment.data.offer_code))
}

/**
 * What a webhook event left to do, run right after the answer was sent: a
 * pending read-back, then the native label, shipment and delivery the event
 * made due. Best effort: both are derived from what is saved, so that if
 * this fails or the process stops, "fetch again" and the scheduled job do it.
 */
export async function followUpAfterEvent(container: MedusaContainer, input: { orderId: string, fulfillmentId: string, proved?: string }): Promise<void> {
  if (!boxtalModule(container).enabled())
    return
  try {
    const hint = await hintToBind(container, input.orderId, input.fulfillmentId)
    await sweepBound(container, await underOrderLock(container, input.orderId, () => readBackLocked(container, input.orderId, input.fulfillmentId, 'event', Date.now(), hint), { boxtalOrderId: hint }))
  }
  catch (error) {
    logger(container).warn(`medusa-plugin-boxtal: the follow-up of an event for fulfilment ${input.fulfillmentId} did not run (${error instanceof BoxtalActionError ? error.code : (error as Error)?.name ?? 'error'}); the scheduled job will.`)
  }
  // The event proved a binding: the unproven holders of the id elsewhere go back to unknown.
  if (input.proved)
    await sweepBound(container, { outcome: 'done', bound: input.proved })
}

/**
 * The scheduled job's scan: every open Boxtal fulfilment, any age, and the
 * delivered ones written in the last `READ_BACK_WINDOW_DAYS` days (by
 * `updated_at`); everything once after each start (see
 * `refreshWaitingLabels`). And how much it does per run.
 */
export const READ_BACK_WINDOW_DAYS = 30
export const READ_BACK_PAGE_SIZE = 100
export const READ_BACK_MAX_PER_RUN = 25

export interface WaitingLabelsSummary {
  /** What was scanned: everything, the open and recent ones, or nothing (the plugin is switched off). */
  scope: 'all' | 'open_and_recent' | 'none'
  /** Boxtal fulfilments scanned. */
  scanned: number
  /** Those waiting for a read-back and due. */
  due: number
  done: number
  waiting: number
  failed: number
  set_aside: number
  /** Skipped because another label action held the order. */
  busy: number
  /** Fulfilments whose native label, shipment or delivery was updated. */
  native_synced: number
  /** Fulfilments whose native update failed (retried later). */
  native_failed: number
  /** True when Boxtal answered 429: the run stopped there. */
  rate_limited: boolean
  /**
   * Outstanding fulfilments outside the recent window (delivered, last
   * written more than `READ_BACK_WINDOW_DAYS` ago) that this run did not
   * handle: past the per-run limit, their order busy, after a 429, or not
   * recorded, including work whose retry is not yet due. Only a full scan lists them: the job keeps scanning everything
   * until a full scan leaves none.
   */
  left_behind: number
}

/**
 * The scheduled job's run: the Boxtal fulfilments still waiting for a
 * read-back (documents, a purchase's resolution, the tracking) or for a
 * native update (label, shipment, delivery), done one by one, never buying.
 *
 * Selection (no time window drops an outstanding record): Medusa's typed API
 * has no filter on the fulfilment's `data`, so the plugin lists, a page at a
 * time, every Boxtal fulfilment open in Medusa (not cancelled, not
 * delivered) whatever its age, and the delivered ones written in the last
 * `READ_BACK_WINDOW_DAYS` days (a label may still be owed); with `scanAll`
 * (the job after a start, so a long switch-off or outage always ends with a
 * full scan) every one not cancelled. Of those, the waiting ones
 * (`readBackNeed`) whose next attempt is due, and those Medusa's records lag
 * behind (`nativeWork`, retried with a growing delay after a failure) are
 * kept, oldest due first, at most `READ_BACK_MAX_PER_RUN` (`maxPerRun`, for
 * tests). `left_behind` counts those outside the window it did not handle:
 * the job keeps scanning everything while any is left. Before that, every
 * Boxtal order id two Boxtal fulfilments book, cancelled in Medusa or not,
 * is swept (`sweepDuplicates`).
 *
 * Stop rules, each written with its reason (`refresh.stopped`, shown in the
 * widget; "fetch again" clears it and restarts the clock): no label after
 * `READ_BACK_GIVE_UP_DAYS` (`label_not_ready`), no tracking change for as
 * long (`tracking_stalled`), no tracking number for the native label for as
 * long (`tracking_number_missing`), read-backs failing for as long
 * (`read_failing`); each measured from the latest of the last change and the
 * last "fetch again". Each read-back waits at most a second for the order's
 * lock (`tryUnderOrderLock`) and skips a busy order; a 429 from Boxtal stops
 * the run. `now` (for tests) moves what is due, not the window, which follows
 * the database's clock.
 */
export async function refreshWaitingLabels(container: MedusaContainer, input: { now?: Date, scanAll?: boolean, maxPerRun?: number } = {}): Promise<WaitingLabelsSummary> {
  const now = input.now ?? new Date()
  if (!boxtalModule(container).enabled())
    return { scope: 'none', scanned: 0, due: 0, done: 0, waiting: 0, failed: 0, set_aside: 0, busy: 0, native_synced: 0, native_failed: 0, rate_limited: false, left_behind: 0 }
  const recentSince = new Date(Date.now() - READ_BACK_WINDOW_DAYS * 86_400_000)
  const rows = await listBoxtalFulfillmentsToScan(container, {
    recentSince,
    pageSize: READ_BACK_PAGE_SIZE,
    all: input.scanAll,
  })
  // Two fulfilments holding one Boxtal order (a crash between a binding's
  // write and its sweep), among every Boxtal fulfilment: settled first.
  await sweepDuplicates(container)
  const summary: WaitingLabelsSummary = { scope: input.scanAll ? 'all' : 'open_and_recent', scanned: rows.length, due: 0, done: 0, waiting: 0, failed: 0, set_aside: 0, busy: 0, native_synced: 0, native_failed: 0, rate_limited: false, left_behind: 0 }
  const dataOf = (row: LinkedFulfillmentRecord) => row.data as unknown as BoxtalFulfillmentData | null
  const outstanding = rows
    .filter((row): row is LinkedFulfillmentRecord & { order: { id: string } } => {
      const data = dataOf(row)
      if (row.provider_id !== BOXTAL_PROVIDER_ID || !row.order?.id || typeof data?.state !== 'string')
        return false
      return (!!readBackNeed(row.order.id, row, data) && !data.refresh?.stopped)
        || nativeWork(row.order.id, row, data).length > 0
    })
    .sort((a, b) => Date.parse(dataOf(a)?.refresh?.next_attempt_at ?? '1970-01-01') - Date.parse(dataOf(b)?.refresh?.next_attempt_at ?? '1970-01-01'))
  const due = outstanding.filter((row) => {
    const data = dataOf(row)!
    return (!!readBackNeed(row.order.id, row, data) && readBackDue(data, now.getTime()))
      || (nativeWork(row.order.id, row, data).length > 0 && nativeSyncDue(data, now.getTime()))
  }).slice(0, input.maxPerRun ?? READ_BACK_MAX_PER_RUN)
  summary.due = due.length
  // Read back, or written with its failure and next attempt, or its native
  // update run: a write makes it recent, so later runs keep seeing it.
  const handled = new Set<string>()

  for (const row of due) {
    let result: ReadBackResult
    try {
      const hint = hintOf(dataOf(row)!)
      const locked = await tryUnderOrderLock(container, row.order.id, 1000, () => readBackLocked(container, row.order.id, row.id, 'job', now.getTime(), hint), { boxtalOrderId: hint })
      if (!locked.ran) {
        summary.busy += 1
        continue
      }
      result = locked.value
      if (result.outcome !== 'skipped' || result.native)
        handled.add(row.id)
      await sweepBound(container, result)
    }
    catch (error) {
      const code = error instanceof BoxtalActionError ? error.code : (error as Error)?.name ?? 'error'
      logger(container).warn(`medusa-plugin-boxtal: the read-back of fulfilment ${row.id} failed (${code}).`)
      summary.failed += 1
      if (await recordUnexpectedFailure(container, row.order.id, row.id, now))
        handled.add(row.id)
      continue
    }
    if (result.outcome !== 'skipped')
      summary[result.outcome] += 1
    if (result.native?.done.length)
      summary.native_synced += 1
    if (result.native?.error)
      summary.native_failed += 1
    if (result.rateLimited) {
      summary.rate_limited = true
      break
    }
  }
  summary.left_behind = outstanding.filter(row => !handled.has(row.id) && outsideWindow(row, recentSince)).length
  return summary
}

/** A fulfilment only a full scan lists: delivered, and last written before the recent window. */
function outsideWindow(row: LinkedFulfillmentRecord, recentSince: Date): boolean {
  const written = row.updated_at ? new Date(row.updated_at).getTime() : Number.NaN
  return !!row.delivered_at && !(written >= recentSince.getTime())
}

/**
 * A read-back that failed in a way the read-back itself could not record:
 * written as `unexpected_error` with the usual back-off, so that the
 * fulfilment stays in the scan and the widget shows it. Best effort.
 */
async function recordUnexpectedFailure(container: MedusaContainer, orderId: string, fulfillmentId: string, now: Date): Promise<boolean> {
  try {
    const locked = await tryUnderOrderLock(container, orderId, 1000, async () => {
      const order = await loadOrder(container, orderId)
      const data = boxtalFulfillmentOf(order, fulfillmentId).data
      let refresh = afterRefresh(data.refresh, { done: false, error: 'unexpected_error' }, now)
      if (readBackFailingTooLong(refresh, now.getTime()))
        refresh = stoppedRefresh(container, fulfillmentId, refresh, 'read_failing', now.toISOString())
      await writeData(container, fulfillmentId, { ...data, refresh })
    })
    return locked.ran
  }
  catch {
    return false // The next run tries again.
  }
}
