/**
 * One Boxtal order, one fulfilment: how each binding was proven, and what an
 * unproven one may do.
 *
 * A purchase answer, a signed event and Boxtal's tracking naming the
 * fulfilment are Boxtal's own word: the binding is proven, with every power
 * (cancel at Boxtal, Medusa's native label, shipment and delivery). An id
 * the shopkeeper entered that nothing at Boxtal tied to the fulfilment yet
 * (`operator_unverified`) is read-only (`bindingProven`): it shows Boxtal's
 * status and tracking and downloads the label, blocks a new purchase for its
 * order, and changes nothing else, so that being wrong about it costs
 * nothing to undo. It becomes proven when Boxtal names the fulfilment with
 * that id; it goes back to `unknown` when a proven holder of the same id
 * exists (`sweepBoxtalOrder`, and inline before a cancellation), when
 * Boxtal's tracking names another fulfilment, or when the order reads
 * cancelled at Boxtal.
 */
import type { MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalBindingProof, BoxtalDemotion, BoxtalFulfillmentData } from '../../boxtal'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { findFulfillmentWithOrder, listBoxtalFulfillments, tryUnderOrderLock, writeData } from './records'

/** How long the sweep waits for each holder's locks before leaving it to the scheduled job. */
const SWEEP_LOCK_WAIT_MS = 5000

/**
 * How the fulfilment's Boxtal order id was proven: the recorded `binding`,
 * else (data written before it existed) what the resolution checked, else
 * the purchase's answer when the last attempt booked; else the shopkeeper's
 * word. Undefined without a Boxtal order id.
 */
export function bindingProofOf(data: BoxtalFulfillmentData): BoxtalBindingProof | undefined {
  const id = data.boxtal?.shipping_order_id
  if (!id)
    return undefined
  if (data.binding?.boxtal_order_id === id)
    return data.binding.proof
  const resolution = data.resolution
  if (resolution?.boxtal_order_id === id)
    return proofOfChecks(resolution.checks)
  if (data.attempts?.[data.attempts.length - 1]?.outcome === 'booked')
    return 'purchase_answer'
  return 'operator_unverified'
}

/** The proof a resolution's checks give: Boxtal's tracking, else the id's source, else the shopkeeper's word. */
export function proofOfChecks(checks: readonly string[]): BoxtalBindingProof {
  if (checks.includes('tracking_names_this_fulfillment'))
    return 'tracking_external_id'
  if (checks.includes('named_by_purchase_answer'))
    return 'purchase_answer'
  if (checks.includes('named_by_signed_event'))
    return 'signed_event'
  return 'operator_unverified'
}

/**
 * The rule: whether the fulfilment's Boxtal order id rests on Boxtal's word.
 * Only a proven binding may cancel at Boxtal, drive Medusa's native label,
 * shipment and delivery, or be concluded `cancelled` from Boxtal's answer.
 */
export function bindingProven(data: BoxtalFulfillmentData): boolean {
  const proof = bindingProofOf(data)
  return !!proof && proof !== 'operator_unverified'
}

/** The same data with its Boxtal order id proven by `proof` (from Boxtal). */
export function proven(data: BoxtalFulfillmentData, proof: Exclude<BoxtalBindingProof, 'operator_unverified'>, at: string): BoxtalFulfillmentData {
  return { ...data, binding: { boxtal_order_id: data.boxtal!.shipping_order_id, proof, at } }
}

/** The data with its Boxtal order id taken from it: back to `unknown`, the reason kept. */
export function demoted(data: BoxtalFulfillmentData, input: { at: string, reason: BoxtalDemotion['reason'], byFulfillmentId?: string }): BoxtalFulfillmentData {
  const { boxtal, documents, tracking, binding: _binding, binding_conflict: _conflict, native_sync: _native, refresh: _refresh, ...rest } = data
  return {
    ...rest,
    state: 'unknown',
    demoted: {
      at: input.at,
      boxtal_order_id: boxtal!.shipping_order_id,
      reason: input.reason,
      ...(input.byFulfillmentId ? { by_fulfillment_id: input.byFulfillmentId } : {}),
      previous_state: data.state,
      previous_proof: bindingProofOf(data) ?? 'operator_unverified',
    },
  }
}

/** Whether a fulfilment holds this Boxtal order id as a booking (cancelled in Medusa or not). */
function holds(data: BoxtalFulfillmentData | null | undefined, boxtalOrderId: string): data is BoxtalFulfillmentData {
  return data?.state === 'booked' && data.boxtal?.shipping_order_id === boxtalOrderId
}

/**
 * Every Boxtal fulfilment holding this Boxtal order id: as a booking, or
 * (`anyState`) in any state (a cancelled label's id stays its own). Cancelled
 * in Medusa or not: a cancelled fulfilment may still hold a live label.
 */
export async function holdersOf(container: MedusaContainer, boxtalOrderId: string, options: { anyState?: boolean } = {}): Promise<{ id: string, data: BoxtalFulfillmentData }[]> {
  return (await listBoxtalFulfillments(container)).flatMap((candidate) => {
    const data = candidate.data as BoxtalFulfillmentData | null
    const held = options.anyState ? data?.boxtal?.shipping_order_id === boxtalOrderId : holds(data, boxtalOrderId)
    return held ? [{ id: candidate.id, data: data! }] : []
  })
}

/**
 * What one holder of a Boxtal order id becomes, given every holder as stored
 * now: an unproven holder goes back to `unknown` when a proven one exists; a
 * proven one is flagged (`binding_conflict`) when another proven one exists
 * (which should never happen: neither may then cancel). Undefined: nothing
 * to change.
 */
export function settleHolder(self: { id: string, data: BoxtalFulfillmentData }, holders: readonly { id: string, data: BoxtalFulfillmentData }[], at: string): BoxtalFulfillmentData | undefined {
  if (self.data.state !== 'booked')
    return undefined
  const id = self.data.boxtal!.shipping_order_id
  const others = holders.filter(holder => holder.id !== self.id && bindingProven(holder.data)).map(holder => holder.id)
  if (!others.length)
    return undefined
  if (!bindingProven(self.data))
    return demoted(self.data, { at, reason: 'bound_elsewhere', byFulfillmentId: others[0] })
  if (self.data.binding_conflict?.boxtal_order_id === id && others.every(other => self.data.binding_conflict!.fulfillment_ids.includes(other)))
    return undefined
  return { ...self.data, binding_conflict: { at, boxtal_order_id: id, fulfillment_ids: others } }
}

export interface SweepResult {
  demoted: string[]
  conflicts: string[]
  /** Holders whose locks did not come: the scheduled job sweeps again. */
  busy: string[]
}

/**
 * Settles the holders of the Boxtal order `boxtalOrderId` (`settleHolder`),
 * after a binding is proven (a purchase's answer, a signed event, a tracking
 * read, a resolution) and in the scheduled job. Each holder is settled under
 * its order's lock and the id's lock, its decision computed there from every
 * holder as stored then, never from what was read before the locks. A holder
 * whose locks do not come is left to the job's next sweep. The caller holds
 * no lock (the Postgres provider cannot nest them).
 */
export async function sweepBoxtalOrder(container: MedusaContainer, boxtalOrderId: string): Promise<SweepResult> {
  const result: SweepResult = { demoted: [], conflicts: [], busy: [] }
  const seen = await holdersOf(container, boxtalOrderId, { anyState: true })
  if (seen.length < 2)
    return result
  const log = container.resolve(ContainerRegistrationKeys.LOGGER)
  const at = new Date().toISOString()

  for (const { id } of seen) {
    const found = await findFulfillmentWithOrder(container, id)
    if (!found?.order?.id)
      continue
    const locked = await tryUnderOrderLock(container, found.order.id, SWEEP_LOCK_WAIT_MS, async () => {
      const holders = await holdersOf(container, boxtalOrderId, { anyState: true })
      const self = holders.find(holder => holder.id === id)
      const next = self ? settleHolder(self, holders, at) : undefined
      if (next)
        await writeData(container, id, next)
      return next
    }, { boxtalOrderId })
    if (!locked.ran) {
      result.busy.push(id)
      continue
    }
    if (locked.value?.state === 'unknown') {
      result.demoted.push(id)
      log.warn(`medusa-plugin-boxtal: the Boxtal order ${boxtalOrderId} entered for fulfilment ${id} belongs to fulfilment ${locked.value.demoted?.by_fulfillment_id}; ${id} is back to an unknown purchase, to resolve again.`)
    }
    else if (locked.value) {
      result.conflicts.push(id)
      log.error(`medusa-plugin-boxtal: the Boxtal order ${boxtalOrderId} is held by the fulfilments ${[id, ...locked.value.binding_conflict!.fulfillment_ids].join(', ')} on Boxtal's word each: neither may cancel it; check with Boxtal.`)
    }
  }
  return result
}

/**
 * The scheduled job's sweep: every Boxtal order id held by more than one
 * Boxtal fulfilment, cancelled in Medusa or not, is swept (a process that
 * stopped between a write and its sweep converges here).
 */
export async function sweepDuplicates(container: MedusaContainer): Promise<number> {
  const count = new Map<string, number>()
  for (const row of await listBoxtalFulfillments(container)) {
    const data = row.data as BoxtalFulfillmentData | null
    const id = data?.boxtal?.shipping_order_id
    if (id)
      count.set(id, (count.get(id) ?? 0) + 1)
  }
  let swept = 0
  for (const [id, holders] of count) {
    if (holders < 2)
      continue
    try {
      await sweepBoxtalOrder(container, id)
      swept += 1
    }
    catch (error) {
      container.resolve(ContainerRegistrationKeys.LOGGER).warn(`medusa-plugin-boxtal: the sweep of the Boxtal order ${id} failed (${(error as Error)?.name ?? 'error'}); the next run tries again.`)
    }
  }
  return swept
}
