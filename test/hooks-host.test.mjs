// With `registerHooks: false` the plugin's module registers nothing on
// Medusa's workflow hooks, and a host registers its own handlers there,
// calling the plugin's exported ones inside. On the built output; its own
// process.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { StepResponse } = require('@medusajs/framework/workflows-sdk')
const { completeCartWorkflow, listShippingOptionsForCartWorkflow, listShippingOptionsForCartWithPricingWorkflow } = require('@medusajs/medusa/core-flows')
const { default: boxtalModule } = require('../.medusa/server/src/modules/boxtal/index.js')
const { boxtalShippingOptionsContext, validateCartForBoxtal } = require('../.medusa/server/src/workflows/index.js')

describe('the plugin\'s hooks, left to the host', () => {
  it('are not registered, so the host registers its own handlers and composes the plugin\'s', async () => {
    await Promise.all(boxtalModule.loaders.map(loader => loader({
      options: { enabled: false, registerHooks: false },
      container: {},
      logger: console,
    })))

    // The host's own handlers (in its src/workflows/hooks): no "Cannot define multiple hook handlers".
    listShippingOptionsForCartWorkflow.hooks.setShippingOptionsContext(async (_input, { container }) =>
      new StepResponse({
        ...boxtalShippingOptionsContext(container),
        host_rule: 'yes',
      }))
    listShippingOptionsForCartWithPricingWorkflow.hooks.setShippingOptionsContext(async (_input, { container }) =>
      new StepResponse({
        ...boxtalShippingOptionsContext(container),
        host_rule: 'yes',
      }))
    completeCartWorkflow.hooks.validate(async ({ cart }, { container }) => {
      await validateCartForBoxtal(container, cart)
    })

    // The plugin's functions, as the host's handlers call them.
    const container = (enabled, providers = []) => ({
      resolve: key => key === 'boxtal'
        ? {
            enabled: () => enabled,
            catalogue: () => [
              {
                code: 'MONR-DomicileFrance',
                deliveryType: 'home',
                carrier: 'Mondial Relay',
                service: 'Mondial Domicile France',
              },
            ],
          }
        : {
            listShippingOptions: async () => providers.map(provider_id => ({
              id: 'so_1',
              provider_id,
              data: { offer_code: 'MONR-DomicileFrance', delivery_type: 'home' },
            })),
          },
    })
    // What Medusa would list for the cart now (its own workflow by default): the cart's option.
    const offered = {
      offered: async (_container, _cartId, ids) => ids,
    }
    assert.deepEqual(boxtalShippingOptionsContext(container(true)), { boxtal_available: 'true' })
    assert.deepEqual(boxtalShippingOptionsContext(container(false)), {})
    const cart = {
      id: 'cart_1',
      shipping_address: { country_code: 'fr' },
      shipping_methods: [
        { shipping_option_id: 'so_1' },
      ],
    }
    await validateCartForBoxtal(container(true, ['boxtal_boxtal']), cart, offered)
    await assert.rejects(validateCartForBoxtal(container(false, ['boxtal_boxtal']), cart, offered), /no longer available/)
    await validateCartForBoxtal(container(false, ['manual_manual']), cart, offered)
  })
})
