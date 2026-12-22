// The guard on Medusa's own fulfilment routes, in pieces that need no
// database: the in-process lock queue (`KeyedGate`), the hold until Medusa's
// handler has answered (`holdUntilHandled`, also on the Express that Medusa
// 2.23.2 runs, with a client that goes away), and the routes and workflow
// runs the guard recognises. On the built output (`pnpm build` first).
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { FULFILLMENT_WORKFLOWS, GUARDED_ROUTES, isFulfillmentWorkflow, stringsIn } = require('../.medusa/server/src/api/guarded-routes.js')
const { holdUntilHandled } = require('../.medusa/server/src/lib/hold-until-handled.js')
const { KeyedGate } = require('../.medusa/server/src/lib/keyed-gate.js')
// Medusa's own Express, as its HTTP layer loads it.
const express = require(require.resolve('express', {
  paths: [
    require.resolve('@medusajs/framework/http'),
  ],
}))

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

describe('the in-process lock queue', () => {
  it('hands a key to its waiters one at a time, in arrival order', async () => {
    const gate = new KeyedGate()
    const order = []
    const first = await gate.acquire(['k'], 1000)
    const waiting = [1, 2, 3].map(n => gate.acquire(['k'], 1000).then((release) => {
      order.push(n)
      return release
    }))
    await tick()
    assert.deepEqual(order, [])
    assert.equal(gate.size('k'), 4)
    first()
    const second = await waiting[0]
    await tick()
    assert.deepEqual(order, [1])
    second()
    ;(await waiting[1])()
    ;(await waiting[2])()
    assert.deepEqual(order, [1, 2, 3])
    assert.equal(gate.size('k'), 0)
  })

  it('lets a waiter give up at its time limit holding nothing, and never hands it the key later', async () => {
    const gate = new KeyedGate()
    const holder = await gate.acquire(['k'], 1000)
    const late = gate.acquire(['k'], 30)
    const patient = gate.acquire(['k'], 1000)
    assert.equal(await late, undefined)
    assert.equal(gate.size('k'), 2, 'the one that gave up left the queue')
    holder()
    const next = await patient
    assert.equal(typeof next, 'function')
    next()
    assert.equal(gate.size('k'), 0)
  })

  it('takes several keys together or none, and lets go of the first when the second does not come', async () => {
    const gate = new KeyedGate()
    const other = await gate.acquire(['b'], 1000)
    assert.equal(await gate.acquire(['a', 'b'], 30), undefined)
    assert.equal(gate.size('a'), 0)
    other()
    const both = await gate.acquire(['a', 'b'], 1000)
    assert.equal(gate.size('a') + gate.size('b'), 2)
    both()
    both() // Twice is once.
    assert.equal(gate.size('a') + gate.size('b'), 0)
  })

  it('releases when the job throws, and runs nothing when the key does not come', async () => {
    const gate = new KeyedGate()
    await assert.rejects(gate.run(['k'], 1000, async () => {
      throw new Error('boom')
    }), /boom/)
    assert.equal(gate.size('k'), 0)
    const holder = await gate.acquire(['k'], 1000)
    let ran = false
    assert.deepEqual(await gate.run(['k'], 20, async () => {
      ran = true
    }), { ran: false })
    assert.equal(ran, false)
    holder()
    assert.deepEqual(await gate.run(['k'], 20, async () => 7), { ran: true, value: 7 })
  })
})

/** A response as Express hands it: an emitter with `end`. */
function fakeResponse() {
  const res = new EventEmitter()
  res.ended = 0
  res.end = function () {
    this.ended += 1
    this.emit('finish')
    return this
  }
  return res
}

describe('holding the lock until Medusa\'s handler has answered', () => {
  it('keeps holding when the client goes away before the handler answers, and lets go when it does', async () => {
    const res = fakeResponse()
    let settled
    const hold = holdUntilHandled(res, () => {}, {
      maxHoldMs: 10_000,
      onCap: () => assert.fail('capped'),
    }).then((how) => {
      settled = how
    })
    res.emit('close') // The client left.
    await tick(20)
    assert.equal(settled, undefined)
    res.end('{}') // Medusa's handler (or its error handler) answers.
    await hold
    assert.equal(settled, 'ended')
    assert.equal(res.ended, 1)
  })

  it('lets go at the cap for a handler that never answers, and says so', async () => {
    const res = fakeResponse()
    const logged = []
    const how = await holdUntilHandled(res, () => {}, {
      maxHoldMs: 30,
      onCap: () => logged.push('capped'),
    })
    assert.equal(how, 'capped')
    assert.deepEqual(logged, ['capped'])
    res.end() // A late answer still goes out.
    assert.equal(res.ended, 1)
  })

  it('runs the handler inside the hold', async () => {
    const res = fakeResponse()
    let ran = false
    await holdUntilHandled(res, () => {
      ran = true
      res.end()
    }, {
      maxHoldMs: 1000,
      onCap: () => {},
    })
    assert.equal(ran, true)
  })

  it('on Medusa\'s Express: a client that aborts mid-handler does not end the hold; the handler\'s answer does', async () => {
    const app = express()
    let finishHandler
    const handlerMayFinish = new Promise((resolve) => {
      finishHandler = resolve
    })
    const events = []
    let hold
    app.post('/admin/orders/:id/fulfillments/:fulfillment_id/shipments', (req, res, next) => {
      res.on('close', () => events.push('close'))
      res.on('finish', () => events.push('finish'))
      hold = holdUntilHandled(res, next, {
        maxHoldMs: 10_000,
        onCap: () => events.push('capped'),
      }).then((how) => {
        events.push(`released:${how}`)
      })
    }, async (_req, res) => {
      events.push('handler started')
      await handlerMayFinish // Medusa's workflow, still writing after the client left.
      events.push('handler answers')
      res.status(200).json({ ok: true })
    })
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
    try {
      const client = request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/admin/orders/o/fulfillments/f/shipments',
      })
      client.on('error', () => {})
      client.end()
      while (!events.includes('handler started'))
        await tick()
      client.destroy() // The client goes away.
      while (!events.includes('close'))
        await tick()
      await tick(30)
      assert.deepEqual(events, ['handler started', 'close'], 'released before the handler answered')
      finishHandler()
      await hold
      assert.deepEqual(events.filter(event => event !== 'finish'), [
        'handler started',
        'close',
        'handler answers',
        'released:ended',
      ])
    }
    finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('the routes the guard recognises', () => {
  it('lists every Medusa 2.23.2 route that can cancel, ship, deliver or write a fulfilment, with what each guards', () => {
    assert.deepEqual(GUARDED_ROUTES.map(route => [
      route.matcher,
      route.guard.kind === 'native'
        ? `${route.guard.action} of :${route.guard.param}`
        : 'workflow run',
    ]).sort(), [
      ['/admin/fulfillments/:id/cancel', 'cancel of :id'],
      ['/admin/fulfillments/:id/shipment', 'shipment of :id'],
      ['/admin/orders/:id/fulfillments/:fulfillment_id/cancel', 'cancel of :fulfillment_id'],
      ['/admin/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered', 'delivery of :fulfillment_id'],
      ['/admin/orders/:id/fulfillments/:fulfillment_id/shipments', 'shipment of :fulfillment_id'],
      ['/admin/workflows-executions/:workflow_id/run', 'workflow run'],
    ])
    assert.deepEqual([...FULFILLMENT_WORKFLOWS].sort(), [
      'cancel-fulfillment-workflow',
      'cancel-order-fulfillment',
      'create-order-shipment',
      'create-shipment-workflow',
      'mark-fulfillment-as-delivered-workflow',
      'mark-order-fulfillment-as-delivered-workflow',
      'update-fulfillment-workflow',
    ])
    assert.equal(isFulfillmentWorkflow('Create-Shipment-Workflow'), true)
    assert.equal(isFulfillmentWorkflow('create-products-workflow'), false)
    assert.equal(isFulfillmentWorkflow('toString'), false)
  })

  it('finds every string of a workflow run\'s body, at any depth, keys included', () => {
    assert.deepEqual([
      ...stringsIn({
        input: {
          id: 'f1',
          nested: [
            {
              deep: { x: 'f2' },
            },
            'f3',
            4,
            null,
          ],
          f4: true,
        },
      }),
    ].sort(), [
      'deep',
      'f1',
      'f2',
      'f3',
      'f4',
      'id',
      'input',
      'nested',
      'x',
    ])
    assert.deepEqual([
      ...stringsIn(undefined),
    ], [])
    assert.equal(stringsIn({
      input: 'x'.repeat(300),
    }).has('x'.repeat(300)), false)
  })

  it('on Medusa\'s Express, a route entry gets its params for every spelling the router matches the handler with', async () => {
    const app = express()
    const seen = []
    for (const route of GUARDED_ROUTES) {
      app.post(route.matcher, (req, _res, next) => {
        seen.push({ ...req.params })
        next()
      }, (_req, res) => res.json({ ok: true }))
    }
    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
    })
    const post = path => new Promise((resolve, reject) => {
      const client = request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path,
      }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      client.on('error', reject)
      client.end()
    })
    try {
      for (const path of [
        '/admin/fulfillments/f1/SHIPMENT',
        '/admin/fulfillments/f1/shipment/',
        '/ADMIN/orders/o1/fulfillments/f1/Cancel',
        '/admin/workflows-executions/create%2Dshipment%2Dworkflow/RUN/',
      ])
        assert.equal(await post(path), 200, path)
      assert.deepEqual(seen, [
        { id: 'f1' },
        { id: 'f1' },
        { id: 'o1', fulfillment_id: 'f1' },
        { workflow_id: 'create-shipment-workflow' },
      ])
    }
    finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})
