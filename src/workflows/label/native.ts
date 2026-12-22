/**
 * Medusa's own records of a Boxtal parcel: the native label, the native
 * shipment and the native delivery, brought in line with what the plugin
 * learnt from Boxtal (`data.documents`, `data.tracking`).
 *
 * What is due is always derived from Medusa's records as they are now
 * (`labels`, `shipped_at`, `delivered_at`), never from a flag of the plugin:
 * a workflow that failed halfway, or a process that stopped between the
 * webhook's answer and this, is caught up by the next event, "fetch again" or
 * the scheduled job, and nothing is done twice.
 *
 * Runs under the order's lock (`boxtal:label:<order id>`). Medusa's
 * workflows called here never take that key: `createOrderShipmentWorkflow`
 * takes no lock at 2.23.2, `markOrderFulfillmentAsDeliveredWorkflow` takes
 * the order id's and the fulfilment id's own keys for two seconds at most.
 * So no deadlock, and the wait is bounded.
 */
import type { FulfillmentWorkflow, MedusaContainer } from '@medusajs/framework/types'
import type { BoxtalFulfillmentData } from '../../boxtal'
import type { FulfillmentRecord, NativeLabelRecord, OrderRecord } from './records'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { createOrderShipmentWorkflow, markOrderFulfillmentAsDeliveredWorkflow, updateFulfillmentWorkflow } from '@medusajs/medusa/core-flows'
import { deliveryDue, labelDownloadPath, nativeSyncFailed, shipmentDue } from '../../boxtal'
import { bindingProven } from './bindings'
import { boxtalFulfillmentOf, loadOrder, writeData } from './records'

/** A native update the fulfilment still needs. */
export type NativeWork = 'label' | 'shipment' | 'delivery'

/**
 * Whether the plugin writes Medusa's records for this fulfilment: a label
 * booked on a binding Boxtal proved (`bindingProven`). An id the shopkeeper
 * entered drives nothing native until Boxtal names the fulfilment with it,
 * so that a wrong entry never leaves a native label, shipment or delivery
 * to undo; the shopkeeper may still mark it shipped by hand.
 */
function drivesNative(data: BoxtalFulfillmentData): boolean {
  return data.state === 'booked' && bindingProven(data)
}

/** The native label the plugin writes, once the label is ready and the tracking number and link are known. */
export function desiredLabel(orderId: string, fulfillmentId: string, data: BoxtalFulfillmentData): Omit<NativeLabelRecord, 'id'> | null {
  const tracking = data.tracking
  if (!drivesNative(data) || !data.documents?.label_ready || !tracking?.tracking_number || !tracking.tracking_url)
    return null
  return { tracking_number: tracking.tracking_number, tracking_url: tracking.tracking_url, label_url: labelDownloadPath(orderId, fulfillmentId) }
}

/** The plugin's own label among the fulfilment's: the one whose link is the plugin's download path. */
export function ownLabel(orderId: string, fulfillment: Pick<FulfillmentRecord, 'id' | 'labels'>): NativeLabelRecord | undefined {
  const path = labelDownloadPath(orderId, fulfillment.id)
  return (fulfillment.labels ?? []).find(label => label?.label_url === path)
}

/**
 * "A native label is owed": the label is booked at Boxtal on a proven
 * binding and Medusa holds no label written by the plugin for this fulfilment (Medusa's records as they
 * are now), whatever else is known (delivered or not, document ready or not,
 * tracking number known or not). The one predicate behind the job's
 * selection (`readBackNeed`), "Fetch again" in the view (`actionsFor`) and
 * the read-back of the tracking: while it holds, the documents and the
 * tracking are read back (with the usual back-off and stop rule) until the
 * label can be written.
 */
export function nativeLabelOwed(orderId: string, fulfillment: Pick<FulfillmentRecord, 'id' | 'labels' | 'canceled_at'>, data: BoxtalFulfillmentData): boolean {
  return drivesNative(data) && !!data.boxtal?.shipping_order_id && !fulfillment.canceled_at && !ownLabel(orderId, fulfillment)
}

/** What the fulfilment still needs natively, from Medusa's records as they are now. */
export function nativeWork(orderId: string, fulfillment: FulfillmentRecord, data: BoxtalFulfillmentData): NativeWork[] {
  if (fulfillment.canceled_at || !drivesNative(data))
    return []
  const work: NativeWork[] = []
  const wanted = desiredLabel(orderId, fulfillment.id, data)
  const own = ownLabel(orderId, fulfillment)
  if (wanted && (!own || own.tracking_number !== wanted.tracking_number || own.tracking_url !== wanted.tracking_url))
    work.push('label')
  // A fulfilment marked delivered by hand is not shipped afterwards.
  if (shipmentDue(data.tracking) && !fulfillment.shipped_at && !fulfillment.delivered_at)
    work.push('shipment')
  if (deliveryDue(data.tracking) && !fulfillment.delivered_at)
    work.push('delivery')
  return work
}

/** Whether the scheduled job may retry a failed native update now. */
export function nativeSyncDue(data: BoxtalFulfillmentData, now = Date.now()): boolean {
  const next = data.native_sync?.next_attempt_at
  return !next || Date.parse(next) <= now
}

const asLabelInput = (label: NativeLabelRecord) => ({ id: label.id, tracking_number: label.tracking_number, tracking_url: label.tracking_url, label_url: label.label_url })

function failure(errors: { error?: unknown }[] | undefined): string {
  const message = (errors?.[0]?.error as Error | undefined)?.message ?? 'no result'
  return String(message).split('\n')[0]!.slice(0, 200)
}

async function freshFulfillment(container: MedusaContainer, orderId: string, fulfillmentId: string): Promise<{ order: OrderRecord, fulfillment: FulfillmentRecord & { data: BoxtalFulfillmentData } }> {
  const order = await loadOrder(container, orderId)
  return { order, fulfillment: boxtalFulfillmentOf(order, fulfillmentId) }
}

export interface NativeSyncResult {
  /** What was done now. */
  done: NativeWork[]
  /** What failed, if anything (`label_failed`, `shipment_failed`, `delivery_failed`). */
  error?: string
}

/**
 * Brings the native records in line, under the order's lock (the caller
 * holds it), in this order:
 *
 * 1. The label: Medusa's label needs tracking number, tracking link and label
 *    link together; it is written once the label is ready and both tracking
 *    fields are known, whichever came last. `updateFulfillmentWorkflow` with
 *    the full retained set of labels, with their ids: Medusa removes a label
 *    left out of `labels`. The plugin's label is recognised by its link (the
 *    stable admin download path), so a replay never adds a second one.
 * 2. The shipment, once the carrier has the parcel:
 *    `createOrderShipmentWorkflow` with the fulfilment's line items and the
 *    current labels (left out, they would be replaced by none).
 * 3. The delivery: `markOrderFulfillmentAsDeliveredWorkflow`, after the
 *    shipment.
 *
 * A failure stops there, is recorded in `data.native_sync` (retried by the
 * job with a growing delay) and is never thrown: what Boxtal said is saved
 * already.
 */
export async function syncNativeLocked(container: MedusaContainer, orderId: string, fulfillmentId: string): Promise<NativeSyncResult> {
  let { order, fulfillment } = await freshFulfillment(container, orderId, fulfillmentId)
  const work = nativeWork(orderId, fulfillment, fulfillment.data)
  const done: NativeWork[] = []
  let error: string | undefined

  if (work.includes('label')) {
    const wanted = desiredLabel(orderId, fulfillment.id, fulfillment.data)!
    const own = ownLabel(orderId, fulfillment)
    const others = (fulfillment.labels ?? []).filter(label => label.id !== own?.id).map(asLabelInput)
    // The workflow's input type omits `labels` at 2.23.2, but its step hands
    // them to the module's `updateFulfillment` (Medusa's own shipment workflow
    // passes them the same way).
    const input = { id: fulfillment.id, labels: [...others, own ? { id: own.id, ...wanted } : wanted] }
    const { errors } = await updateFulfillmentWorkflow(container).run({
      input: input as FulfillmentWorkflow.UpdateFulfillmentWorkflowInput,
      throwOnError: false,
    })
    if (errors?.length)
      error = `label_failed: ${failure(errors)}`
    else
      done.push('label')
    ;({ order, fulfillment } = await freshFulfillment(container, orderId, fulfillmentId))
  }

  if (!error && nativeWork(orderId, fulfillment, fulfillment.data).includes('shipment')) {
    const quantities = new Map<string, number>()
    for (const item of fulfillment.items ?? []) {
      if (item.line_item_id)
        quantities.set(item.line_item_id, (quantities.get(item.line_item_id) ?? 0) + Number(item.quantity))
    }
    const { errors } = await createOrderShipmentWorkflow(container).run({
      input: {
        order_id: order.id,
        fulfillment_id: fulfillment.id,
        items: [...quantities].map(([id, quantity]) => ({ id, quantity })),
        // The current labels, or Medusa would leave the fulfilment with none.
        labels: (fulfillment.labels ?? []).map(asLabelInput),
      },
      throwOnError: false,
    })
    if (errors?.length)
      error = `shipment_failed: ${failure(errors)}`
    else
      done.push('shipment')
    ;({ order, fulfillment } = await freshFulfillment(container, orderId, fulfillmentId))
  }

  if (!error && nativeWork(orderId, fulfillment, fulfillment.data).includes('delivery')) {
    const { errors } = await markOrderFulfillmentAsDeliveredWorkflow(container).run({
      input: { orderId: order.id, fulfillmentId: fulfillment.id },
      throwOnError: false,
    })
    if (errors?.length)
      error = `delivery_failed: ${failure(errors)}`
    else
      done.push('delivery')
    ;({ fulfillment } = await freshFulfillment(container, orderId, fulfillmentId))
  }

  const data = fulfillment.data
  if (error) {
    await writeData(container, fulfillment.id, { ...data, native_sync: nativeSyncFailed(data.native_sync, error, new Date()) })
    container.resolve(ContainerRegistrationKeys.LOGGER).warn(`medusa-plugin-boxtal: the native update of fulfilment ${fulfillment.id} failed (${error}); the scheduled job retries it.`)
  }
  else if (data.native_sync) {
    const { native_sync: _done, ...rest } = data
    await writeData(container, fulfillment.id, rest)
  }
  return { done, ...(error ? { error } : {}) }
}
