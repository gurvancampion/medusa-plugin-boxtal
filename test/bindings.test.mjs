// How a fulfilment's Boxtal order id was proven, what an unproven one may
// do, and what the sweep does to two fulfilments holding one id. On the
// built output (`pnpm build` first).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { bindingProofOf, bindingProven, demoted, proofOfChecks, settleHolder } = require('../.medusa/server/src/workflows/label/bindings.js')
const { nativeWork } = require('../.medusa/server/src/workflows/label/native.js')
const { actionsFor } = require('../.medusa/server/src/workflows/label/view.js')

function booked(extra = {}) {
  return {
    state: 'booked',
    offer_code: 'X',
    delivery_type: 'HOME',
    method_data: {},
    boxtal: {
      shipping_order_id: 'BX1',
      status: 'PENDING',
      read_at: '2026-12-18T10:00:00.000Z',
      source: 'purchase',
    },
    ...extra,
  }
}

describe('the proof of a binding', () => {
  it('is the recorded one when it names the same id', () => {
    assert.equal(bindingProofOf(booked({
      binding: { boxtal_order_id: 'BX1', proof: 'operator_unverified', at: 'x' },
    })), 'operator_unverified')
    // A binding recorded for another id says nothing of this one.
    assert.equal(bindingProofOf(booked({
      binding: { boxtal_order_id: 'BX0', proof: 'operator_unverified', at: 'x' },
      attempts: [
        { outcome: 'booked' },
      ],
    })), 'purchase_answer')
  })

  it('is derived on older data: the resolution\'s checks, else the purchase\'s answer, else the weakest', () => {
    const resolved = checks => booked({
      resolution: {
        at: 'x',
        boxtal_order_id: 'BX1',
        state: 'booked',
        checks,
      },
    })
    assert.equal(bindingProofOf(resolved(['exists_at_boxtal', 'bound_to_no_other_fulfillment', 'tracking_names_this_fulfillment'])), 'tracking_external_id')
    assert.equal(bindingProofOf(resolved(['exists_at_boxtal', 'tracking_names_no_package', 'named_by_signed_event'])), 'signed_event')
    assert.equal(bindingProofOf(resolved(['exists_at_boxtal', 'tracking_names_no_package', 'named_by_purchase_answer'])), 'purchase_answer')
    assert.equal(bindingProofOf(resolved(['exists_at_boxtal', 'tracking_names_no_package'])), 'operator_unverified')
    assert.equal(bindingProofOf(resolved(['exists_at_boxtal', 'tracking_not_available', 'named_by_hint'])), 'operator_unverified')
    assert.equal(bindingProofOf(booked({
      attempts: [
        { outcome: 'unknown' },
        { outcome: 'booked' },
      ],
    })), 'purchase_answer')
    assert.equal(bindingProofOf(booked({
      attempts: [
        { outcome: 'unknown' },
      ],
    })), 'operator_unverified')
    assert.equal(bindingProofOf({ state: 'unknown' }), undefined)
  })

  it('from checks: Boxtal\'s tracking first', () => {
    assert.equal(proofOfChecks(['tracking_names_this_fulfillment', 'named_by_signed_event']), 'tracking_external_id')
    assert.equal(proofOfChecks([]), 'operator_unverified')
  })
})

describe('an unproven binding', () => {
  const unproven = (extra = {}) => booked({
    binding: { boxtal_order_id: 'BX1', proof: 'operator_unverified', at: 'x' },
    ...extra,
  })
  const ready = {
    documents: {
      label_ready: true,
      types: ['LABEL'],
      updated_at: 'x',
      source: 'event',
    },
    tracking: {
      status: 'DELIVERED',
      phase: 'delivered',
      progress_rank: 50,
      tracking_number: 'T1',
      tracking_url: 'https://t',
      is_final: true,
      scanned: true,
      delivered: true,
      returned: false,
      updated_at: 'x',
      source: 'refresh',
    },
  }

  it('is proven only on Boxtal\'s word', () => {
    assert.equal(bindingProven(unproven()), false)
    for (const proof of ['purchase_answer', 'signed_event', 'tracking_external_id']) {
      assert.equal(bindingProven(booked({
        binding: { boxtal_order_id: 'BX1', proof, at: 'x' },
      })), true)
    }
    assert.equal(bindingProven({ state: 'unknown' }), false)
  })

  it('drives nothing native, delivered included, and the same data proven drives all of it', () => {
    const fulfillment = { id: 'F', labels: [] }
    assert.deepEqual(nativeWork('O', fulfillment, unproven(ready)), [])
    assert.deepEqual(nativeWork('O', fulfillment, booked({
      ...ready,
      binding: { boxtal_order_id: 'BX1', proof: 'signed_event', at: 'x' },
    })), ['label', 'shipment', 'delivery'])
  })

  it('offers no cancel, and may be entered again, shipped or not', () => {
    assert.deepEqual(actionsFor({ id: 'F' }, unproven(ready), false), ['download_label', 'fetch', 'resolve'])
    assert.deepEqual(actionsFor({ id: 'F', shipped_at: 'x' }, unproven(ready), false), ['download_label', 'fetch', 'resolve'])
    assert.deepEqual(actionsFor({ id: 'F' }, booked({
      ...ready,
      binding: { boxtal_order_id: 'BX1', proof: 'purchase_answer', at: 'x' },
    }), false), ['download_label', 'fetch', 'cancel'])
  })

  it('a purchase of unknown outcome is resolvable whatever Medusa says of the fulfilment', () => {
    for (const dates of [
      {},
      { shipped_at: 'x' },
      { delivered_at: 'x' },
      { canceled_at: 'x' },
    ])
      assert.deepEqual(actionsFor({ id: 'F', ...dates }, { state: 'unknown' }, false), ['resolve'])
  })
})

describe('settling one holder of a Boxtal order id', () => {
  const holder = (id, proof, extra = {}) => ({
    id,
    data: booked({
      binding: { boxtal_order_id: 'BX1', proof, at: 'x' },
      ...extra,
    }),
  })

  it('sends an unproven holder back to unknown when a proven one holds the id', () => {
    for (const proof of ['purchase_answer', 'signed_event', 'tracking_external_id']) {
      const b = holder('B', 'operator_unverified')
      const next = settleHolder(b, [
        holder('A', proof),
        b,
      ], 'now')
      assert.equal(next.state, 'unknown')
      assert.deepEqual(next.demoted, {
        at: 'now',
        boxtal_order_id: 'BX1',
        reason: 'bound_elsewhere',
        by_fulfillment_id: 'A',
        previous_state: 'booked',
        previous_proof: 'operator_unverified',
      })
    }
  })

  it('leaves unproven holders alone among themselves, and a proven one alone with unproven ones', () => {
    const a = holder('A', 'operator_unverified')
    const b = holder('B', 'operator_unverified')
    assert.equal(settleHolder(a, [a, b], 'now'), undefined)
    const p = holder('P', 'purchase_answer')
    assert.equal(settleHolder(p, [p, b], 'now'), undefined)
    assert.equal(settleHolder(p, [p], 'now'), undefined)
  })

  it('flags two proven holders, once', () => {
    const a = holder('A', 'purchase_answer')
    const b = holder('B', 'signed_event')
    const flagged = settleHolder(a, [a, b], 'now')
    assert.deepEqual(flagged.binding_conflict, {
      at: 'now',
      boxtal_order_id: 'BX1',
      fulfillment_ids: ['B'],
    })
    assert.equal(flagged.state, 'booked')
    assert.equal(settleHolder({ id: 'A', data: flagged }, [
      { id: 'A', data: flagged },
      b,
    ], 'later'), undefined)
  })

  it('demotes to an unknown purchase, keeping the history and saying why', () => {
    const data = booked({
      binding: { boxtal_order_id: 'BX1', proof: 'operator_unverified', at: 'x' },
      attempts: [
        { outcome: 'unknown' },
      ],
      resolution: {
        at: 'x',
        boxtal_order_id: 'BX1',
        state: 'booked',
        checks: [],
      },
      documents: { label_ready: true },
      tracking: { status: 'ANNOUNCED' },
      refresh: { pending: false, attempts: 0 },
      binding_conflict: {
        at: 'x',
        boxtal_order_id: 'BX1',
        fulfillment_ids: ['A'],
      },
    })
    const next = demoted(data, { at: 'now', reason: 'bound_elsewhere', byFulfillmentId: 'A' })
    assert.equal(next.state, 'unknown')
    for (const key of [
      'boxtal',
      'documents',
      'tracking',
      'binding',
      'binding_conflict',
      'refresh',
    ])
      assert.equal(key in next, false, key)
    assert.deepEqual(next.demoted, {
      at: 'now',
      boxtal_order_id: 'BX1',
      reason: 'bound_elsewhere',
      by_fulfillment_id: 'A',
      previous_state: 'booked',
      previous_proof: 'operator_unverified',
    })
    assert.deepEqual(next.attempts, data.attempts)
    assert.deepEqual(next.resolution, data.resolution)
  })
})

describe('the sweep, under the locks', () => {
  const { sweepBoxtalOrder } = require('../.medusa/server/src/workflows/label/bindings.js')

  /**
   * A container whose Fulfillment Module lists `before` the first time (the
   * sweep's look before the locks) and `after` from then on (what is stored
   * once the locks are held), and records every write.
   */
  function fakeContainer(before, after) {
    let listed = 0
    const writes = []
    const current = () => (listed > 1
      ? after
      : before)
    const services = {
      fulfillment: {
        listFulfillments: async () => {
          listed += 1
          return current().map(({ id, data }) => ({ id, data }))
        },
        retrieveFulfillment: async id => ({ id, data: current().find(row => row.id === id).data }),
        updateFulfillment: async (id, update) => writes.push({ id, ...update }),
      },
      query: {
        graph: async ({ entity, filters }) => {
          const row = current().find(candidate => candidate.id === filters.id || `order_${candidate.id}` === filters.id)
          if (entity === 'fulfillment') {
            return {
              data: [
                {
                  id: row.id,
                  provider_id: 'boxtal_boxtal',
                  data: row.data,
                  order: { id: `order_${row.id}` },
                },
              ],
            }
          }
          return {
            data: [
              {
                id: `order_${row.id}`,
                items: [],
                shipping_methods: [],
                payment_collections: [],
                fulfillments: [
                  { id: row.id, provider_id: 'boxtal_boxtal', data: row.data },
                ],
              },
            ],
          }
        },
      },
      locking: {
        execute: async (_keys, job) => await job(),
      },
      logger: {
        info() {},
        warn() {},
        error() {},
      },
    }
    return {
      writes,
      container: {
        resolve: key => services[key],
      },
    }
  }

  it('demotes nobody when the proven holder it saw before the locks no longer holds the id under them', async () => {
    const a = {
      id: 'A',
      data: booked({
        binding: { boxtal_order_id: 'BX1', proof: 'purchase_answer', at: 'x' },
      }),
    }
    const b = {
      id: 'B',
      data: booked({
        binding: { boxtal_order_id: 'BX1', proof: 'operator_unverified', at: 'x' },
      }),
    }
    // Between the look and the locks, A no longer holds this Boxtal order id.
    const aDemoted = {
      id: 'A',
      data: { state: 'unknown' },
    }
    const { writes, container } = fakeContainer([a, b], [aDemoted, b])

    await sweepBoxtalOrder(container, 'BX1')

    assert.deepEqual(writes, [])
  })

  it('demotes the unproven holder when a proven one holds the order under the locks', async () => {
    const a = {
      id: 'A',
      data: booked({
        binding: { boxtal_order_id: 'BX1', proof: 'purchase_answer', at: 'x' },
      }),
    }
    const b = {
      id: 'B',
      data: booked({
        binding: { boxtal_order_id: 'BX1', proof: 'operator_unverified', at: 'x' },
      }),
    }
    const { writes, container } = fakeContainer([a, b], [a, b])

    await sweepBoxtalOrder(container, 'BX1')

    assert.deepEqual(writes.map(write => [write.id, write.data.state, write.data.demoted?.by_fulfillment_id]), [
      ['B', 'unknown', 'A'],
    ])
  })

  it('a cancelled proven label still owns its Boxtal order id', async () => {
    const a = {
      id: 'A',
      data: booked({
        state: 'cancelled',
        binding: { boxtal_order_id: 'BX1', proof: 'purchase_answer', at: 'x' },
      }),
    }
    const b = {
      id: 'B',
      data: booked({
        binding: { boxtal_order_id: 'BX1', proof: 'operator_unverified', at: 'x' },
      }),
    }
    const { writes, container } = fakeContainer([a, b], [a, b])

    await sweepBoxtalOrder(container, 'BX1')

    assert.deepEqual(writes.map(write => [write.id, write.data.state, write.data.demoted?.by_fulfillment_id]), [
      ['B', 'unknown', 'A'],
    ])
  })
})
