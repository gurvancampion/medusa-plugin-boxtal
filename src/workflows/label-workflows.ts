/**
 * The label actions as Medusa workflows, for hosts that run them from their
 * own code; the admin routes run the same ones.
 *
 * Each is one step with no compensation, on purpose: the step commits its
 * own writes (`submitting` before the request to Boxtal, the answer after),
 * and nothing may roll those back. A refusal is the step's result
 * (`{ error }`), not a thrown error, so that its code and status survive the
 * workflow engine.
 */
import type { BoxtalFulfillmentView } from './label/view'
import { createStep, createWorkflow, StepResponse, WorkflowResponse } from '@medusajs/framework/workflows-sdk'
import { BoxtalActionError } from '../boxtal'
import { cancelLabel, purchaseLabel, resolvePurchase, shipOrder } from './label/actions'

export interface BoxtalLabelResult {
  fulfillment?: BoxtalFulfillmentView
  error?: { code: string, message: string, status: number }
}

async function settle(run: () => Promise<BoxtalFulfillmentView>): Promise<BoxtalLabelResult> {
  try {
    return { fulfillment: await run() }
  }
  catch (error) {
    if (error instanceof BoxtalActionError)
      return { error: { code: error.code, message: error.message, status: error.status } }
    throw error
  }
}

export interface PurchaseBoxtalLabelInput {
  order_id: string
  fulfillment_id: string
  actor_id?: string
}

const purchaseBoxtalLabelStep = createStep(
  'purchase-boxtal-label',
  async (input: PurchaseBoxtalLabelInput, { container }) => new StepResponse(await settle(() =>
    purchaseLabel(container, { orderId: input.order_id, fulfillmentId: input.fulfillment_id, actorId: input.actor_id }))),
)

/** Buys the label of a prepared (or rejected) Boxtal fulfilment, once. */
export const purchaseBoxtalLabelWorkflow = createWorkflow('purchase-boxtal-label', function (input: PurchaseBoxtalLabelInput) {
  return new WorkflowResponse(purchaseBoxtalLabelStep(input))
})

export interface ShipBoxtalOrderInput {
  order_id: string
  actor_id?: string
}

const shipBoxtalOrderStep = createStep(
  'ship-boxtal-order',
  async (input: ShipBoxtalOrderInput, { container }) => new StepResponse(await settle(() =>
    shipOrder(container, { orderId: input.order_id, actorId: input.actor_id }))),
)

/**
 * "Ship this order": Medusa's `createOrderFulfillmentWorkflow` prepares the
 * fulfilment in a run of its own, then the label is bought.
 */
export const shipBoxtalOrderWorkflow = createWorkflow('ship-boxtal-order', function (input: ShipBoxtalOrderInput) {
  return new WorkflowResponse(shipBoxtalOrderStep(input))
})

export interface ResolveBoxtalPurchaseInput {
  order_id: string
  fulfillment_id: string
  /** Boxtal's shipping order id, read back from Boxtal before it is accepted. */
  boxtal_order_id?: string
  /** The operator states that Boxtal holds no order for this fulfilment. */
  not_created?: boolean
  actor_id?: string
}

const resolveBoxtalPurchaseStep = createStep(
  'resolve-boxtal-purchase',
  async (input: ResolveBoxtalPurchaseInput, { container }) => new StepResponse(await settle(() => {
    const common = { orderId: input.order_id, fulfillmentId: input.fulfillment_id, actorId: input.actor_id }
    if (input.not_created === true && !input.boxtal_order_id)
      return resolvePurchase(container, { ...common, notCreated: true })
    if (input.boxtal_order_id && !input.not_created)
      return resolvePurchase(container, { ...common, boxtalOrderId: input.boxtal_order_id })
    throw new BoxtalActionError('invalid_resolution', 'Give either boxtal_order_id or not_created: true.')
  })),
)

/** Settles a purchase of unknown outcome with Boxtal's order id, or with the operator's word that Boxtal has none. */
export const resolveBoxtalPurchaseWorkflow = createWorkflow('resolve-boxtal-purchase', function (input: ResolveBoxtalPurchaseInput) {
  return new WorkflowResponse(resolveBoxtalPurchaseStep(input))
})

export interface CancelBoxtalLabelInput {
  order_id: string
  fulfillment_id: string
  actor_id?: string
}

const cancelBoxtalLabelStep = createStep(
  'cancel-boxtal-label',
  async (input: CancelBoxtalLabelInput, { container }) => new StepResponse(await settle(() =>
    cancelLabel(container, { orderId: input.order_id, fulfillmentId: input.fulfillment_id, actorId: input.actor_id }))),
)

/** Cancels the label at Boxtal when there is one, then the fulfilment in Medusa. */
export const cancelBoxtalLabelWorkflow = createWorkflow('cancel-boxtal-label', function (input: CancelBoxtalLabelInput) {
  return new WorkflowResponse(cancelBoxtalLabelStep(input))
})
