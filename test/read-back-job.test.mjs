// The scheduled read-back's selection, on the built output (`pnpm build`
// first): which Boxtal fulfilments the job lists, run after run, against a
// fake container that records the filters it is asked for. Its own process
// (Node's test runner runs each file apart): the job's "first run after a
// start" is per process.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { default: readBackBoxtalLabels } = require('../.medusa/server/src/jobs/read-back-boxtal-labels.js')

function fakeContainer({ enabled }) {
  const asked = []
  const services = {
    boxtal: {
      enabled: () => enabled,
    },
    query: {
      graph: async ({ filters }) => {
        asked.push(filters)
        return { data: [] }
      },
    },
    // The sweep of duplicate bindings lists every Boxtal fulfilment.
    fulfillment: {
      listFulfillments: async () => [],
    },
    logger: {
      info() {},
      warn() {},
      error() {},
    },
  }
  return {
    asked,
    container: {
      resolve: key => services[key],
    },
  }
}

/** What a listing asked for, in words. */
function kind(filters) {
  assert.equal(filters.provider_id, 'boxtal_boxtal')
  assert.equal(filters.canceled_at, null)
  if (filters.delivered_at === null)
    return 'open, any age'
  if (filters.delivered_at && filters.updated_at?.$gte) {
    const days = (Date.now() - Date.parse(filters.updated_at.$gte)) / 86_400_000
    assert.ok(days > 29.9 && days < 30.1, `a 30-day window, not ${days}`)
    return 'delivered, recent'
  }
  assert.equal(filters.updated_at, undefined)
  assert.equal(filters.delivered_at, undefined)
  return 'all'
}

describe('the scheduled read-back\'s selection', () => {
  it('scans nothing while the plugin is switched off, and keeps its full scan for the first run switched on', async () => {
    const off = fakeContainer({ enabled: false })
    await readBackBoxtalLabels(off.container)
    assert.deepEqual(off.asked, [])

    const on = fakeContainer({ enabled: true })
    await readBackBoxtalLabels(on.container)
    assert.deepEqual(on.asked.map(kind), ['all'])
  })

  it('then scans every open fulfilment whatever its age, and the delivered ones of the last 30 days, run after run', async () => {
    for (let run = 0; run < 3; run += 1) {
      const on = fakeContainer({ enabled: true })
      await readBackBoxtalLabels(on.container)
      assert.deepEqual(on.asked.map(kind), ['open, any age', 'delivered, recent'])
    }
  })
})
