// The scheduled job's full scan after a start stays on until one full scan
// has handled every outstanding record outside the recent window. On the
// built output (`pnpm build` first), against a fake container. Its own
// process: the job's "full scan pending" is per process.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { default: readBackBoxtalLabels } = require('../.medusa/server/src/jobs/read-back-boxtal-labels.js')

const DAY = 86_400_000

/** A delivered Boxtal fulfilment last written 40 days ago, whose label Boxtal never said was ready: outstanding. */
function oldOutstanding(id) {
  return {
    id,
    provider_id: 'boxtal_boxtal',
    order: { id: `order_${id}` },
    canceled_at: null,
    delivered_at: new Date(Date.now() - 40 * DAY).toISOString(),
    updated_at: new Date(Date.now() - 40 * DAY).toISOString(),
    labels: [],
    data: {
      state: 'booked',
      offer_code: 'X',
      delivery_type: 'home',
      method_data: {},
      boxtal: {
        shipping_order_id: `BX_${id}`,
        status: 'PENDING',
        read_at: 'x',
        source: 'purchase',
      },
      binding: { boxtal_order_id: `BX_${id}`, proof: 'purchase_answer', at: 'x' },
    },
  }
}

/** A container whose listings answer `rows` (the full scan) and whose Locking Module is always busy. */
function fakeContainer(rows) {
  const asked = []
  const services = {
    boxtal: {
      enabled: () => true,
    },
    query: {
      graph: async ({ filters, pagination }) => {
        asked.push(filters)
        const all = filters.delivered_at === undefined
        return {
          data: all && !pagination?.skip
            ? rows
            : [],
        }
      },
    },
    fulfillment: {
      listFulfillments: async () => [],
    },
    locking: {
      execute: async () => {
        throw new Error('Timed-out acquiring lock')
      },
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

function kind(filters) {
  return filters.delivered_at === undefined
    ? 'all'
    : 'open and recent'
}

describe('the full scan after a start', () => {
  it('stays on while an outstanding record outside the window was left (here: its order busy), and goes once none is', async () => {
    const busy = fakeContainer([
      oldOutstanding('ful_1'),
    ])
    await readBackBoxtalLabels(busy.container)
    assert.deepEqual(busy.asked.map(kind), ['all'])

    // The record was not handled: the next run scans everything again.
    const again = fakeContainer([
      oldOutstanding('ful_1'),
    ])
    await readBackBoxtalLabels(again.container)
    assert.deepEqual(again.asked.map(kind), ['all'])

    // A future retry is still outstanding, even if no work is due today.
    const waiting = oldOutstanding('ful_2')
    waiting.data.refresh = {
      pending: true,
      attempts: 1,
      next_attempt_at: new Date(Date.now() + DAY).toISOString(),
    }
    const deferred = fakeContainer([waiting])
    await readBackBoxtalLabels(deferred.container)
    assert.deepEqual(deferred.asked.map(kind), ['all'])

    // Nothing outstanding left outside the window: the full scan is done.
    const done = fakeContainer([])
    await readBackBoxtalLabels(done.container)
    assert.deepEqual(done.asked.map(kind), ['all'])
    const after = fakeContainer([])
    await readBackBoxtalLabels(after.container)
    assert.deepEqual(after.asked.map(kind), ['open and recent', 'open and recent'])
  })
})
