// The plugin's module registers its handlers on Medusa's three workflow
// hooks when it loads (option `registerHooks`, default true): a host can then
// register none of its own on them. On the built output (`pnpm build` first).
// Its own process (Node's test runner runs each file apart): the hooks are
// registered once per process.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { completeCartWorkflow, listShippingOptionsForCartWorkflow, listShippingOptionsForCartWithPricingWorkflow } = require('@medusajs/medusa/core-flows')
const { default: boxtalModule } = require('../.medusa/server/src/modules/boxtal/index.js')

const load = options => Promise.all(boxtalModule.loaders.map(loader => loader({ options, container: {}, logger: console })))
function taken(register) {
  try {
    register(async () => {})
    return false
  }
  catch (error) {
    assert.match(error.message, /Cannot define multiple hook handlers/)
    return true
  }
}

describe('the plugin\'s hooks, registered by default', () => {
  it('are registered when the module loads, once however many times it loads', async () => {
    await load({ enabled: false })
    await load({ enabled: false })
    assert.equal(taken(handler => completeCartWorkflow.hooks.validate(handler)), true)
    assert.equal(taken(handler => listShippingOptionsForCartWorkflow.hooks.setShippingOptionsContext(handler)), true)
    assert.equal(taken(handler => listShippingOptionsForCartWithPricingWorkflow.hooks.setShippingOptionsContext(handler)), true)
  })

  it('refuses an option that is not a boolean', async () => {
    await assert.rejects(load({ enabled: false, registerHooks: 'no' }), /registerHooks must be true or false/)
  })
})
