/**
 * The plugin's handlers on Medusa's workflow hooks, registered by the
 * plugin's module when it loads (`modules/boxtal/loaders/hooks.ts`), unless
 * the option `registerHooks` is false. Nothing registers at import time: a
 * host that sets `registerHooks: false` registers its own handlers on these
 * hooks and calls `boxtalShippingOptionsContext` and `validateCartForBoxtal`
 * inside them (Medusa 2.23.2 takes one handler per hook: "Cannot define
 * multiple hook handlers").
 *
 * - `listShippingOptionsForCartWorkflow` and
 *   `listShippingOptionsForCartWithPricingWorkflow`,
 *   `setShippingOptionsContext`: Medusa keeps listing a shipping option
 *   after its provider has left the configuration. While Boxtal is on, a
 *   cart's option lists carry `boxtal_available: 'true'`; a Boxtal option
 *   carries the matching rule (`BOXTAL_AVAILABLE_RULE`). With Boxtal off
 *   Medusa leaves the option out, of the list and of the options a cart may
 *   add.
 *   The context also holds the cart's destination country
 *   (`BOXTAL_DESTINATION_COUNTRY_ATTRIBUTE`), for options offered in some
 *   countries of their zone only.
 * - `completeCartWorkflow`, `validate`: Medusa's cart completion reads the
 *   cart's shipping options by id, without their rules: a Boxtal method
 *   chosen while Boxtal was on is refused once it is off; a pickup method
 *   whose point is missing or was chosen for another address is refused.
 */
import { StepResponse } from '@medusajs/framework/workflows-sdk'
import {
  completeCartWorkflow,
  listShippingOptionsForCartWithPricingWorkflow,
  listShippingOptionsForCartWorkflow,
} from '@medusajs/medusa/core-flows'
import { boxtalShippingOptionsContext, validateCartForBoxtal } from './handlers'

/** Workflows whose hooks this process has already given the plugin's handlers (a loader run twice registers once). */
const registered = new WeakSet<object>()

function once(workflow: object, register: () => void): void {
  if (registered.has(workflow))
    return
  register()
  registered.add(workflow)
}

/**
 * Registers the plugin's three hook handlers on the `@medusajs/medusa`
 * instance this package resolves (the host's own: a peer dependency). Safe to
 * call more than once in a process.
 */
export function registerBoxtalHooks(): void {
  once(listShippingOptionsForCartWorkflow, () => listShippingOptionsForCartWorkflow.hooks.setShippingOptionsContext(
    async ({ cart }, { container }) => new StepResponse(boxtalShippingOptionsContext(container, cart as never)),
  ))
  once(listShippingOptionsForCartWithPricingWorkflow, () => listShippingOptionsForCartWithPricingWorkflow.hooks.setShippingOptionsContext(
    async ({ cart }, { container }) => new StepResponse(boxtalShippingOptionsContext(container, cart as never)),
  ))
  once(completeCartWorkflow, () => completeCartWorkflow.hooks.validate(async ({ cart }, { container }) => {
    await validateCartForBoxtal(container, cart as never)
  }))
}
