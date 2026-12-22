// The tracking reducer (one fold for events and read-backs), its status
// table, and the stand-in's tracking: on the built output (`pnpm build`
// first). Loopback only.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { after, before, beforeEach, describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const {
  BoxtalClient,
  carrierTime,
  deliveryDue,
  mergeTracking,
  parseBoxtalEvent,
  safeTrackingUrl,
  shipmentDue,
  TRACKING_FACTS_KEPT,
  TRACKING_STATUS_RULES,
  trackingClosed,
  trackingOf,
  verifyBoxtalSignature,
} = require('../.medusa/server/src/boxtal/index.js')
const { startBoxtalStandIn } = require('../.medusa/server/src/stand-in/index.js')

const FULFILLMENT = 'ful_01TRACKED'
const AT = '2026-12-18T10:00:00.000Z'
function event(status, trackingDateTime, extra = {}) {
  return {
    status,
    trackingDateTime,
    packageExternalId: FULFILLMENT,
    trackingNumber: 'TEST0000000001',
    packageTrackingUrl: 'https://carrier.example/tracking?number=TEST0000000001',
    ...extra,
  }
}
const fold = (previous, entries, source = 'event', at = AT) => mergeTracking(previous, entries, { fulfillmentId: FULFILLMENT, at, source })
/** The tracking without when and how it was learnt, and without the facts kept: what an event and a read-back of the same facts share. */
const facts = ({ updated_at: _at, source: _source, changed_at: _changed, facts: _facts, ...rest }) => rest
/** What the reducer derives from the set of facts alone (the parcel's numbers aside). */
const derived = ({ tracking_number: _n, tracking_url: _u, package_id: _p, ...rest }) => facts(rest)

/** Every order of a list. */
function permutations(list) {
  if (list.length <= 1)
    return [list]
  return list.flatMap((item, index) => permutations([
    ...list.slice(0, index),
    ...list.slice(index + 1),
  ]).map(rest => [item, ...rest]))
}

describe('the status table', () => {
  it('covers every status of Boxtal\'s PackageTrackingStatusEnum, with one rank each', () => {
    assert.deepEqual(Object.keys(TRACKING_STATUS_RULES).sort(), [
      'ANNOUNCED',
      'DELIVERED',
      'EXCEPTION',
      'FAILED_ATTEMPT',
      'IN_TRANSIT',
      'OUT_FOR_DELIVERY',
      'REACHED_DELIVERY_PICKUP_POINT',
      'RETURNED',
      'SHIPPED',
    ])
    assert.equal(TRACKING_STATUS_RULES.ANNOUNCED.physical, false)
    assert.equal(TRACKING_STATUS_RULES.SHIPPED.physical, true)
    assert.equal(TRACKING_STATUS_RULES.REACHED_DELIVERY_PICKUP_POINT.delivered, false)
    assert.deepEqual(Object.entries(TRACKING_STATUS_RULES).filter(([, rule]) => rule.warning).map(([status]) => status).sort(), ['EXCEPTION', 'FAILED_ATTEMPT', 'RETURNED'])
  })

  it('reads Boxtal\'s carrier time without a zone, and refuses a tracking link that is not a plain web page', () => {
    assert.equal(carrierTime('2024-02-24 12:00:00'), Date.parse('2024-02-24T12:00:00Z'))
    assert.ok(carrierTime('2024-02-24 12:00:00') < carrierTime('2024-02-24 12:00:01'))
    assert.ok(Number.isNaN(carrierTime('soon')))
    assert.equal(safeTrackingUrl('https://carrier.example/t?n=1'), 'https://carrier.example/t?n=1')
    assert.equal(safeTrackingUrl('javascript:alert(1)'), undefined)
    assert.equal(safeTrackingUrl('https://user:secret@carrier.example/'), undefined)
  })

  it('takes this fulfilment\'s parcel, or one naming none, never another\'s', () => {
    assert.equal(trackingOf([
      { status: 'SHIPPED', packageExternalId: 'ful_other' },
    ], FULFILLMENT), undefined)
    assert.equal(trackingOf([
      { status: 'SHIPPED', packageExternalId: 'null' },
    ], FULFILLMENT)?.status, 'SHIPPED')
    assert.equal(trackingOf([
      { status: 'SHIPPED', packageExternalId: 'ful_other' },
      { status: 'IN_TRANSIT', packageExternalId: FULFILLMENT },
    ], FULFILLMENT)?.status, 'IN_TRANSIT')
  })
})

describe('the tracking reducer', () => {
  it('records number and link at "announced", with nothing due', () => {
    const tracking = fold(undefined, [
      event('ANNOUNCED', '2026-12-18 08:00:00'),
    ])
    assert.equal(tracking.status, 'ANNOUNCED')
    assert.equal(tracking.phase, 'announced')
    assert.equal(tracking.tracking_number, 'TEST0000000001')
    assert.equal(tracking.tracking_url, 'https://carrier.example/tracking?number=TEST0000000001')
    assert.equal(shipmentDue(tracking), false)
    assert.equal(deliveryDue(tracking), false)
  })

  it('makes the shipment due at the first physical scan, and the delivery at delivery', () => {
    const shipped = fold(fold(undefined, [
      event('ANNOUNCED', '2026-12-18 08:00:00'),
    ]), [
      event('SHIPPED', '2026-12-18 09:00:00'),
    ])
    assert.equal(shipmentDue(shipped), true)
    assert.equal(shipped.scanned_at, '2026-12-18 09:00:00')
    assert.equal(deliveryDue(shipped), false)
    const delivered = fold(shipped, [
      event('DELIVERED', '2026-12-19 11:00:00', { isFinal: true }),
    ])
    assert.equal(delivered.phase, 'delivered')
    assert.equal(deliveryDue(delivered), true)
    assert.equal(trackingClosed(delivered), true)
  })

  it('shows a pickup point parcel as awaiting collection, not delivered', () => {
    const waiting = fold(undefined, [
      event('REACHED_DELIVERY_PICKUP_POINT', '2026-12-19 11:00:00'),
    ])
    assert.equal(waiting.phase, 'awaiting_collection')
    assert.equal(shipmentDue(waiting), true)
    assert.equal(deliveryDue(waiting), false)
  })

  it('never moves backwards on an older or replayed event, whatever the arrival order', () => {
    const shipped = event('SHIPPED', '2026-12-18 09:00:00')
    const transit = event('IN_TRANSIT', '2026-12-18 15:00:00')
    const delivered = event('DELIVERED', '2026-12-19 11:00:00', { isFinal: true })
    const inOrder = [shipped, transit, delivered].reduce((state, entry) => fold(state, [entry]), undefined)
    const reversed = [delivered, transit, shipped].reduce((state, entry) => fold(state, [entry]), undefined)
    const replayed = [
      shipped,
      delivered,
      shipped,
      transit,
      delivered,
    ].reduce((state, entry) => fold(state, [entry]), undefined)
    assert.deepEqual(facts(reversed), facts(inOrder))
    assert.deepEqual(facts(replayed), facts(inOrder))
    assert.equal(inOrder.status, 'DELIVERED')
    assert.equal(inOrder.scanned_at, '2026-12-18 09:00:00')
  })

  it('ranks statuses of the same time, and goes by rank alone when a time is missing', () => {
    const sameTime = fold(fold(undefined, [
      event('IN_TRANSIT', '2026-12-18 09:00:00'),
    ]), [
      event('SHIPPED', '2026-12-18 09:00:00'),
    ])
    assert.equal(sameTime.status, 'IN_TRANSIT')
    const noTime = fold(fold(undefined, [
      event('OUT_FOR_DELIVERY', undefined),
    ]), [
      event('SHIPPED', undefined),
    ])
    assert.equal(noTime.status, 'OUT_FOR_DELIVERY')
  })

  it('gives the same tracking from a read-back with history as from the events of the same facts', () => {
    const ann = event('ANNOUNCED', '2026-12-18 08:00:00')
    const ship = event('SHIPPED', '2026-12-18 09:00:00')
    const pickup = event('REACHED_DELIVERY_PICKUP_POINT', '2026-12-19 10:00:00')
    const fromEvents = [ann, ship, pickup].reduce((state, entry) => fold(state, [entry]), undefined)
    const fromReadBack = fold(undefined, [
      {
        ...pickup,
        // Boxtal lists the history newest first.
        history: [
          { status: 'SHIPPED', trackingDateTime: ship.trackingDateTime },
          { status: 'ANNOUNCED', trackingDateTime: ann.trackingDateTime },
        ],
      },
    ], 'refresh')
    assert.deepEqual(facts(fromReadBack), facts(fromEvents))
    assert.equal(fromReadBack.source, 'refresh')
  })

  it('shows exception and failed attempt as warnings until later progress, and keeps returned', () => {
    const exception = fold(fold(undefined, [
      event('IN_TRANSIT', '2026-12-18 09:00:00'),
    ]), [
      event('EXCEPTION', '2026-12-18 12:00:00', { message: 'Adresse incomplète' }),
    ])
    assert.deepEqual(exception.warning, { status: 'EXCEPTION', at: '2026-12-18 12:00:00', message: 'Adresse incomplète' })
    assert.equal(exception.phase, 'in_transit')
    const resumed = fold(exception, [
      event('OUT_FOR_DELIVERY', '2026-12-19 08:00:00'),
    ])
    assert.equal(resumed.warning, undefined)
    // An older warning arriving late changes nothing.
    assert.deepEqual(facts(fold(resumed, [
      event('FAILED_ATTEMPT', '2026-12-18 13:00:00'),
    ])), facts(resumed))
    const failed = fold(resumed, [
      event('FAILED_ATTEMPT', '2026-12-19 12:00:00'),
    ])
    assert.equal(failed.warning.status, 'FAILED_ATTEMPT')
    assert.equal(failed.phase, 'out_for_delivery')

    const returned = fold(failed, [
      event('RETURNED', '2026-12-20 12:00:00'),
    ])
    const deliveredBack = fold(returned, [
      event('DELIVERED', '2026-12-22 12:00:00'),
    ])
    assert.equal(deliveredBack.warning.status, 'RETURNED')
    assert.equal(deliveryDue(deliveredBack), false)
    assert.equal(shipmentDue(deliveredBack), true)
  })

  it('records a status it does not know and changes nothing else', () => {
    const before = fold(undefined, [
      event('IN_TRANSIT', '2026-12-18 09:00:00'),
    ])
    const after = fold(before, [
      event('LOST_IN_SPACE', '2026-12-18 10:00:00'),
    ])
    assert.deepEqual(after.unknown_statuses, [
      { status: 'LOST_IN_SPACE', at: '2026-12-18 10:00:00' },
    ])
    const { unknown_statuses: _unknown, ...rest } = facts(after)
    assert.deepEqual(rest, facts(before))
    assert.equal(fold(before, [
      { status: 'SHIPPED', packageExternalId: 'ful_other' },
    ]), before)
  })

  it('makes the shipment and the delivery due from the statuses alone when Boxtal gives no time, the reception time standing in', () => {
    const shipped = fold(undefined, [
      { status: 'SHIPPED', packageExternalId: FULFILLMENT },
    ])
    assert.equal(shipmentDue(shipped), true)
    assert.equal(shipped.scanned, true)
    assert.equal(shipped.scanned_at, AT)
    assert.equal(shipped.status_at, AT)
    const delivered = fold(undefined, [
      { status: 'DELIVERED', packageExternalId: FULFILLMENT },
    ], 'event', '2026-12-19T10:00:00.000Z')
    assert.equal(shipmentDue(delivered), true)
    assert.equal(deliveryDue(delivered), true)
    assert.equal(delivered.delivered_at, '2026-12-19T10:00:00.000Z')
    // The event's own timestamp comes before the reception time.
    const stamped = mergeTracking(undefined, [
      { status: 'SHIPPED', packageExternalId: FULFILLMENT },
    ], {
      fulfillmentId: FULFILLMENT,
      at: AT,
      source: 'event',
      eventTime: '2026-12-18T09:30:00Z',
    })
    assert.equal(stamped.scanned_at, '2026-12-18T09:30:00Z')
    // The same undated status read back later is the same fact.
    assert.deepEqual(derived(fold(shipped, [
      { status: 'SHIPPED', packageExternalId: FULFILLMENT },
    ], 'refresh', '2026-12-20T10:00:00.000Z')), derived(shipped))
  })

  it('gives one tracking for one set of facts, whatever order they arrive in', () => {
    const sets = {
      'returned, then delivered': [
        event('RETURNED', '2026-12-20 10:00:00'),
        event('DELIVERED', '2026-12-20 11:00:00', { isFinal: true }),
      ],
      'delivered, then returned': [
        event('SHIPPED', '2026-12-18 09:00:00'),
        event('DELIVERED', '2026-12-19 11:00:00'),
        event('RETURNED', '2026-12-21 10:00:00', { isFinal: true }),
      ],
      'a journey with warnings': [
        event('ANNOUNCED', '2026-12-18 08:00:00'),
        event('SHIPPED', '2026-12-18 09:00:00'),
        event('EXCEPTION', '2026-12-18 12:00:00', { message: 'Adresse incomplète' }),
        event('OUT_FOR_DELIVERY', '2026-12-19 08:00:00'),
        event('FAILED_ATTEMPT', '2026-12-19 12:00:00'),
      ],
      'same times and undated statuses': [
        event('IN_TRANSIT', '2026-12-18 09:00:00'),
        event('SHIPPED', '2026-12-18 09:00:00'),
        event('OUT_FOR_DELIVERY', undefined),
        event('LOST_IN_SPACE', '2026-12-18 10:00:00'),
      ],
    }
    for (const [name, set] of Object.entries(sets)) {
      const results = permutations(set).map(order => derived(order.reduce((state, entry) => fold(state, [entry]), undefined)))
      for (const result of results)
        assert.deepEqual(result, results[0], `${name}: one order of arrival gives another tracking`)
      // A read-back of the same facts at once, with Boxtal's history, gives it too.
      const [newest, ...older] = [...set].reverse()
      assert.deepEqual(derived(fold(undefined, [
        { ...newest, history: older },
      ], 'refresh')), results[0], `${name}: the read-back differs`)
    }
  })

  it('never marks a returned parcel delivered, and keeps the warning, whether the return came before or after the delivery', () => {
    const backToSender = [
      event('RETURNED', '2026-12-20 10:00:00'),
      event('DELIVERED', '2026-12-20 11:00:00'),
    ]
    const sentBack = [
      event('DELIVERED', '2026-12-19 11:00:00'),
      event('RETURNED', '2026-12-21 10:00:00'),
    ]
    for (const set of [backToSender, sentBack]) {
      for (const order of [
        set,
        [...set].reverse(),
      ]) {
        const tracking = order.reduce((state, entry) => fold(state, [entry]), undefined)
        assert.equal(tracking.returned, true)
        assert.equal(tracking.warning.status, 'RETURNED')
        assert.equal(deliveryDue(tracking), false)
        assert.equal(shipmentDue(tracking), true)
        assert.equal(trackingClosed(tracking), false)
      }
    }
  })

  it('reads data written before the facts were kept, and never loses a milestone of it', () => {
    const legacy = {
      status: 'SHIPPED',
      status_at: '2026-12-18 09:00:00',
      phase: 'in_transit',
      progress_rank: 10,
      is_final: false,
      scanned_at: '2026-12-18 09:00:00',
      returned: false,
      tracking_number: 'CR1',
      updated_at: AT,
      source: 'event',
    }
    const next = fold(legacy, [
      event('OUT_FOR_DELIVERY', '2026-12-19 08:00:00'),
    ])
    assert.equal(next.status, 'OUT_FOR_DELIVERY')
    assert.equal(next.scanned_at, '2026-12-18 09:00:00')
    assert.equal(shipmentDue(next), true)
    assert.deepEqual(next.facts.map(fact => fact.status), ['SHIPPED', 'OUT_FOR_DELIVERY'])
  })

  it('reads the event\'s trackings from Boxtal\'s payload', () => {
    const parsed = parseBoxtalEvent(Buffer.from(JSON.stringify({
      id: 'evt-1',
      type: 'TRACKING_CHANGED',
      timestamp: '2026-12-18T10:00:00Z',
      shippingOrderId: 'SO1',
      shipmentExternalId: FULFILLMENT,
      payload: {
        trackings: [
          event('SHIPPED', '2026-12-18 09:00:00'),
        ],
      },
    })))
    assert.equal(parsed.trackings[0].status, 'SHIPPED')
  })
})

/**
 * An independent reference for the reducer: every fact ever heard, none
 * evicted, folded oldest first one at a time (the fold of the earlier
 * versions). Facts are made and identified as `mergeTracking` documents:
 * a carrier time, else the event's timestamp for the event's own status,
 * else no time (identified by its status, absorbed by any known fact of it).
 */
function referenceTracking(arrivals) {
  const rank = status => TRACKING_STATUS_RULES[status]?.rank ?? -1
  const time = (value) => {
    const naive = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/)
    return Date.parse(naive
      ? `${naive[1]}T${naive[2]}Z`
      : value)
  }
  const compare = (a, b) => (time(a.at) - time(b.at)) || (rank(a.status) - rank(b.status))
    || (a.status < b.status
      ? -1
      : a.status > b.status
        ? 1
        : 0)
      || ((a.message ?? '') < (b.message ?? '')
        ? -1
        : (a.message ?? '') > (b.message ?? '')
            ? 1
            : 0)
          || (a.basis < b.basis
            ? -1
            : a.basis > b.basis
              ? 1
              : 0)
            || (a.at < b.at
              ? -1
              : a.at > b.at
                ? 1
                : 0)
  const key = fact => fact.basis === 'received'
    ? `received|${fact.status}`
    : `${fact.basis}|${fact.status}|${fact.at}`
  const known = new Map()
  const add = (fact) => {
    const other = known.get(key(fact))
    if (!other)
      return known.set(key(fact), fact)
    const [first, second] = compare(other, fact) <= 0
      ? [other, fact]
      : [fact, other]
    const message = [first.message, second.message].filter(Boolean).sort().pop()
    known.set(key(fact), { ...first, message, final: first.final || second.final })
  }
  for (const { entry, eventTime, at } of arrivals) {
    const make = (item, own) => item.trackingDateTime
      ? {
          status: item.status,
          at: item.trackingDateTime,
          dated: true,
          basis: 'carrier',
          message: item.message,
          final: own && item.isFinal === true,
        }
      : own && eventTime
        ? {
            status: item.status,
            at: eventTime,
            dated: false,
            basis: 'event',
            message: item.message,
            final: item.isFinal === true,
          }
        : {
            status: item.status,
            at,
            dated: false,
            basis: 'received',
            message: item.message,
            final: own && item.isFinal === true,
          }
    const heard = [
      ...(entry.history ?? []).map(item => make(item, false)),
      make(entry, true),
    ]
    for (const fact of heard.filter(fact => fact.basis !== 'received'))
      add(fact)
    for (const fact of heard.filter(fact => fact.basis === 'received')) {
      const same = [
        ...known.entries(),
      ].find(([, other]) => other.status === fact.status)
      if (same) {
        if (fact.final)
          known.set(same[0], { ...same[1], final: true })
      }
      else {
        add(fact)
      }
    }
  }
  const state = {
    status: 'ANNOUNCED',
    phase: 'announced',
    progress_rank: -1,
    is_final: false,
    returned: false,
  }
  let seen = false
  let lastReturned
  const unknown = []
  for (const fact of [
    ...known.values(),
  ].sort(compare)) {
    const rule = TRACKING_STATUS_RULES[fact.status]
    if (!rule) {
      unknown.push({
        status: fact.status,
        ...(fact.dated
          ? { at: fact.at }
          : {}),
      })
      continue
    }
    if (fact.final)
      state.is_final = true
    if (rule.physical && !state.scanned) {
      state.scanned = true
      state.scanned_at = fact.at
    }
    if (rule.delivered && !state.delivered) {
      state.delivered = true
      state.delivered_at = fact.at
    }
    if (fact.status === 'RETURNED') {
      state.returned = true
      lastReturned = fact
    }
    if ((seen && state.status === 'DELIVERED') || !(rule.warning || rule.rank >= state.progress_rank))
      continue
    seen = true
    state.status = fact.status
    state.status_at = fact.at
    if (fact.message)
      state.message = fact.message
    else
      delete state.message
    if (rule.warning) {
      if (state.warning?.status !== 'RETURNED' || fact.status === 'RETURNED') {
        state.warning = {
          status: fact.status,
          at: fact.at,
          ...(fact.message
            ? { message: fact.message }
            : {}),
        }
      }
    }
    else {
      state.phase = rule.phase
      state.progress_rank = rule.rank
      if (state.warning && state.warning.status !== 'RETURNED')
        delete state.warning
    }
  }
  if (lastReturned) {
    state.warning = {
      status: 'RETURNED',
      at: lastReturned.at,
      ...(lastReturned.message
        ? { message: lastReturned.message }
        : {}),
    }
  }
  if (unknown.length)
    state.unknown_statuses = unknown.slice(-5)
  return state
}

/** What the reducer derives from the facts, to compare with the reference. */
function shownOf(tracking) {
  const keys = [
    'status',
    'status_at',
    'message',
    'phase',
    'progress_rank',
    'warning',
    'scanned',
    'scanned_at',
    'delivered',
    'delivered_at',
    'returned',
    'is_final',
    'unknown_statuses',
  ]
  return Object.fromEntries(keys.filter(key => tracking?.[key] !== undefined).map(key => [key, tracking[key]]))
}

/** A seeded generator, so that a failure can be replayed. */
function random(seed) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    pick: list => list[Math.floor(next() * list.length)],
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
  }
}

const KNOWN = Object.keys(TRACKING_STATUS_RULES)
/** A random history of `size` arrivals: statuses, times (some shared, some missing), messages, history entries, final flags. */
function randomHistory(rng, size, options = {}) {
  const statuses = options.statuses ?? [
    ...KNOWN,
    ...KNOWN,
    'LOST_IN_SPACE',
    'HELD_AT_CUSTOMS',
  ]
  const minute = minutes => new Date(Date.UTC(2026, 11, 18, 8, minutes)).toISOString().replace('T', ' ').slice(0, 19)
  const item = () => {
    const basis = options.basis ?? rng.pick([
      'carrier',
      'carrier',
      'carrier',
      'event',
      'received',
    ])
    return {
      status: rng.pick(statuses),
      ...(basis === 'carrier'
        ? {
            trackingDateTime: minute(rng.int(0, 400)),
          }
        : {}),
      ...(rng.next() < 0.3
        ? {
            message: rng.pick(['a', 'b', 'c']),
          }
        : {}),
      ...(rng.next() < 0.05
        ? { isFinal: true }
        : {}),
      basis,
    }
  }
  return Array.from({ length: size }, (_, index) => {
    const own = item()
    const history = options.history !== false && rng.next() < 0.2
      ? Array.from({
          length: rng.int(1, 3),
        }, () => {
          const { isFinal: _final, basis: _basis, ...rest } = item()
          return rest
        })
      : []
    const { basis, ...status } = own
    return {
      entry: {
        ...status,
        packageExternalId: FULFILLMENT,
        ...(history.length
          ? { history }
          : {}),
      },
      // Received in this order, a second apart, interleaved with the carrier times.
      at: new Date(Date.UTC(2026, 11, 18, 8, 0, 0) + rng.int(0, 400) * 60_000 + index * 1000).toISOString(),
      ...(basis === 'event'
        ? {
            eventTime: new Date(Date.UTC(2026, 11, 18, 8, rng.int(0, 400))).toISOString(),
          }
        : {}),
    }
  })
}

function replay(arrivals) {
  return arrivals.reduce((state, { entry, at, eventTime }) => mergeTracking(state, [entry], {
    fulfillmentId: FULFILLMENT,
    at,
    source: 'event',
    ...(eventTime
      ? { eventTime }
      : {}),
  }), undefined)
}
function shuffled(rng, list) {
  const copy = [...list]
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(rng.next() * (index + 1))
    ;[copy[index], copy[other]] = [copy[other], copy[index]]
  }
  return copy
}

describe('the tracking reducer across the retention boundary', () => {
  it('keeps "delivered" when 40 newer in-transit statuses push the delivery out of the kept facts', () => {
    const arrivals = [
      {
        entry: event('DELIVERED', '2026-12-19 11:00:00', { isFinal: true }),
        at: AT,
      },
      ...Array.from({ length: TRACKING_FACTS_KEPT }, (_, index) => ({
        entry: event('IN_TRANSIT', `2026-12-20 ${String(10 + Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}:00`),
        at: AT,
      })),
    ]
    const tracking = replay(arrivals)
    assert.equal(tracking.facts.length, TRACKING_FACTS_KEPT)
    assert.ok(!tracking.facts.some(fact => fact.status === 'DELIVERED'), 'the delivery was evicted from the kept facts')
    assert.equal(tracking.phase, 'delivered')
    assert.equal(tracking.status, 'DELIVERED')
    assert.equal(tracking.status_at, '2026-12-19 11:00:00')
    assert.equal(trackingClosed(tracking), true)
    assert.deepEqual(shownOf(tracking), shownOf(referenceTracking(arrivals)))
  })

  it('keeps the returned warning when 40 newer exceptions push the return out', () => {
    const arrivals = [
      {
        entry: event('RETURNED', '2026-12-19 11:00:00', { message: 'Retour expéditeur' }),
        at: AT,
      },
      ...Array.from({ length: TRACKING_FACTS_KEPT }, (_, index) => ({
        entry: event('EXCEPTION', `2026-12-20 10:${String(index).padStart(2, '0')}:00`),
        at: AT,
      })),
    ]
    const tracking = replay(arrivals)
    assert.ok(!tracking.facts.some(fact => fact.status === 'RETURNED'))
    assert.deepEqual(tracking.warning, { status: 'RETURNED', at: '2026-12-19 11:00:00', message: 'Retour expéditeur' })
    assert.equal(tracking.status, 'EXCEPTION')
    assert.equal(deliveryDue(tracking), false)
    assert.deepEqual(shownOf(tracking), shownOf(referenceTracking(arrivals)))
  })

  it('keeps the highest progress, the earliest scan and a final flag that were evicted', () => {
    const arrivals = [
      {
        entry: event('SHIPPED', '2026-12-18 09:00:00'),
        at: AT,
      },
      {
        entry: event('OUT_FOR_DELIVERY', '2026-12-18 10:00:00'),
        at: AT,
      },
      {
        entry: event('LOST_IN_SPACE', '2026-12-18 10:30:00', { isFinal: true }),
        at: AT,
      },
      {
        entry: event('EXCEPTION', '2026-12-18 10:45:00', { isFinal: true }),
        at: AT,
      },
      ...Array.from({ length: TRACKING_FACTS_KEPT + 5 }, (_, index) => ({
        entry: event('IN_TRANSIT', `2026-12-19 10:${String(index).padStart(2, '0')}:00`),
        at: AT,
      })),
    ]
    const tracking = replay(arrivals)
    // The progress stays at its highest; the exception after it is still the latest thing said.
    assert.equal(tracking.phase, 'out_for_delivery')
    assert.equal(tracking.progress_rank, TRACKING_STATUS_RULES.OUT_FOR_DELIVERY.rank)
    assert.equal(tracking.status, 'EXCEPTION')
    assert.deepEqual(tracking.warning, { status: 'EXCEPTION', at: '2026-12-18 10:45:00' })
    assert.equal(tracking.scanned_at, '2026-12-18 09:00:00')
    assert.equal(tracking.is_final, true)
    assert.deepEqual(tracking.unknown_statuses, [
      { status: 'LOST_IN_SPACE', at: '2026-12-18 10:30:00' },
    ])
    assert.ok(tracking.evicted.count >= 4)
    assert.deepEqual(shownOf(tracking), shownOf(referenceTracking(arrivals)))
  })

  it('places a late fact older than every evicted one where it belongs', () => {
    const arrivals = [
      ...Array.from({ length: TRACKING_FACTS_KEPT + 3 }, (_, index) => ({
        entry: event('IN_TRANSIT', `2026-12-19 10:${String(index).padStart(2, '0')}:00`),
        at: AT,
      })),
      {
        entry: event('FAILED_ATTEMPT', '2026-12-18 08:00:00'),
        at: AT,
      },
      {
        entry: event('DELIVERED', '2026-12-18 07:00:00'),
        at: AT,
      },
    ]
    const tracking = replay(arrivals)
    assert.equal(tracking.status, 'DELIVERED')
    assert.equal(tracking.status_at, '2026-12-18 07:00:00')
    assert.equal(tracking.scanned_at, '2026-12-18 07:00:00')
    assert.deepEqual(shownOf(tracking), shownOf(referenceTracking(arrivals)))
  })

  it('equals the uncapped fold of every fact heard, for random histories longer than the cap, in random arrival orders', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rng = random(seed)
      const history = randomHistory(rng, rng.int(TRACKING_FACTS_KEPT + 1, 3 * TRACKING_FACTS_KEPT))
      for (const arrivals of [
        history,
        shuffled(rng, history),
      ]) {
        const capped = replay(arrivals)
        assert.ok(capped.facts.length <= TRACKING_FACTS_KEPT)
        assert.deepEqual(shownOf(capped), shownOf(referenceTracking(arrivals)), `seed ${seed}`)
      }
    }
  })

  it('gives one tracking for one set of timed facts, whatever the arrival order, across the cap', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rng = random(1000 + seed)
      // Timed facts only: an undated status depends on what was heard before it by definition.
      const history = randomHistory(rng, rng.int(TRACKING_FACTS_KEPT + 1, 2 * TRACKING_FACTS_KEPT), {
        basis: rng.pick(['carrier', 'event']),
        history: false,
      })
      const first = shownOf(replay(history))
      for (let round = 0; round < 3; round++)
        assert.deepEqual(shownOf(replay(shuffled(rng, history))), first, `seed ${seed}`)
    }
  })

  it('stays small: the evicted summary holds a few facts, whatever the length of the history', () => {
    const rng = random(7)
    const tracking = replay(randomHistory(rng, 20 * TRACKING_FACTS_KEPT))
    assert.equal(tracking.facts.length, TRACKING_FACTS_KEPT)
    assert.ok(tracking.evicted.facts.length <= 10, `${tracking.evicted.facts.length} evicted facts kept`)
    assert.ok(tracking.evicted.statuses.length <= 11)
  })
})

describe('the identity of a tracking fact', () => {
  const eventFold = (previous, status, eventTime, at = AT) => mergeTracking(previous, [
    { status, packageExternalId: FULFILLMENT },
  ], {
    fulfillmentId: FULFILLMENT,
    at,
    source: 'event',
    eventTime,
  })

  it('keeps two exceptions apart when their events have different timestamps', () => {
    const first = eventFold(undefined, 'EXCEPTION', '2026-12-18T10:00:00Z')
    const transit = eventFold(first, 'IN_TRANSIT', '2026-12-18T11:00:00Z')
    assert.equal(transit.warning, undefined)
    const second = eventFold(transit, 'EXCEPTION', '2026-12-18T12:00:00Z')
    assert.equal(second.status, 'EXCEPTION')
    assert.deepEqual(second.warning, { status: 'EXCEPTION', at: '2026-12-18T12:00:00Z' })
    assert.equal(second.phase, 'in_transit')
    assert.equal(second.facts.length, 3)
    // In any arrival order.
    for (const order of permutations([
      ['EXCEPTION', '2026-12-18T10:00:00Z'],
      ['IN_TRANSIT', '2026-12-18T11:00:00Z'],
      ['EXCEPTION', '2026-12-18T12:00:00Z'],
    ]))
      assert.deepEqual(derived(order.reduce((state, [status, time]) => eventFold(state, status, time), undefined)), derived(second))
  })

  it('takes the same event, delivered twice, as one fact', () => {
    const once = eventFold(undefined, 'EXCEPTION', '2026-12-18T10:00:00Z')
    const twice = eventFold(once, 'EXCEPTION', '2026-12-18T10:00:00Z', '2026-12-18T10:05:00.000Z')
    assert.equal(twice.facts.length, 1)
    assert.deepEqual(derived(twice), derived(once))
  })

  it('takes a status read back again and again with no time at all as one fact, at its first reception', () => {
    let tracking
    for (let day = 18; day <= 28; day++) {
      tracking = mergeTracking(tracking, [
        {
          status: 'IN_TRANSIT',
          packageExternalId: FULFILLMENT,
          history: [
            { status: 'SHIPPED' },
          ],
        },
      ], { fulfillmentId: FULFILLMENT, at: `2026-12-${day}T10:00:00.000Z`, source: 'refresh' })
    }
    assert.equal(tracking.facts.length, 2)
    assert.equal(tracking.status_at, '2026-12-18T10:00:00.000Z')
    assert.equal(tracking.scanned_at, '2026-12-18T10:00:00.000Z')
  })

  it('never moves a status already heard later when a history repeats it without a time', () => {
    const exception = eventFold(undefined, 'EXCEPTION', '2026-12-18T10:00:00Z')
    // The next event's history repeats the exception without its time.
    const transit = mergeTracking(exception, [
      {
        status: 'IN_TRANSIT',
        packageExternalId: FULFILLMENT,
        history: [
          { status: 'EXCEPTION' },
        ],
      },
    ], {
      fulfillmentId: FULFILLMENT,
      at: '2026-12-18T11:00:01.000Z',
      source: 'event',
      eventTime: '2026-12-18T11:00:00Z',
    })
    assert.equal(transit.status, 'IN_TRANSIT')
    assert.equal(transit.warning, undefined)
    assert.equal(transit.facts.length, 2)
  })
})

describe('the stand-in\'s tracking', () => {
  const CREDENTIALS = { accessKey: 'made-up-access-key', secretKey: 'made-up-secret-key' }
  const SECRET = 'made-up-webhook-secret'
  let standIn
  let client
  let receiver
  let callbackUrl
  let received = []

  before(async () => {
    receiver = createServer((request, response) => {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        received.push({
          body: Buffer.concat(chunks),
          signature: request.headers['x-bxt-signature'],
        })
        response.writeHead(200).end('{}')
      })
    })
    await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve))
    callbackUrl = `http://127.0.0.1:${receiver.address().port}/hooks/boxtal`
    standIn = await startBoxtalStandIn({
      ...CREDENTIALS,
      webhook: { secret: SECRET, callbackUrl },
    })
    client = new BoxtalClient({ apiUrl: standIn.url, ...CREDENTIALS })
  })
  beforeEach(() => {
    standIn.reset()
    received = []
  })
  after(async () => {
    await standIn.close()
    await new Promise(resolve => receiver.close(resolve))
  })

  const anOrder = async () => (await client.createShippingOrder({
    shippingOfferCode: 'MONR-DomicileFrance',
    shipment: { externalId: FULFILLMENT },
  })).content

  it('answers the tracking it was given with its history, newest first, and a public tracking page', async () => {
    const order = await anOrder()
    standIn.setTracking(order.id, { status: 'ANNOUNCED', at: '2026-12-18 08:00:00' })
    standIn.setTracking(order.id, { status: 'SHIPPED', at: '2026-12-18 09:00:00', message: 'Pris en charge' })

    const { content: [tracking] } = await client.getTracking(order.id)
    assert.equal(tracking.status, 'SHIPPED')
    assert.equal(tracking.packageExternalId, FULFILLMENT)
    assert.equal(tracking.trackingDateTime, '2026-12-18 09:00:00')
    assert.deepEqual(tracking.history.map(entry => entry.status), ['SHIPPED', 'ANNOUNCED'])
    assert.deepEqual(tracking.history.map(entry => entry.location), [null, null])
    const page = await fetch(tracking.packageTrackingUrl)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /SHIPPED/)
  })

  it('sends a signed TRACKING_CHANGED for each status, holds one to deliver it late, and walks a parcel to delivery', async () => {
    const order = await anOrder()
    for (const status of Object.keys(TRACKING_STATUS_RULES)) {
      const delivery = await standIn.sendEvent({ shippingOrderId: order.id, type: 'TRACKING_CHANGED', status })
      assert.equal(delivery.status, 200)
      const sent = received.at(-1)
      assert.equal(verifyBoxtalSignature(sent.body, sent.signature, SECRET), true)
      const parsed = parseBoxtalEvent(sent.body)
      assert.equal(parsed.type, 'TRACKING_CHANGED')
      assert.equal(parsed.shipmentExternalId, FULFILLMENT)
      assert.equal(parsed.trackings[0].status, status)
    }

    const late = await standIn.sendEvent({
      shippingOrderId: order.id,
      type: 'TRACKING_CHANGED',
      payload: {
        trackings: [
          event('SHIPPED', '2026-12-18 09:00:00'),
        ],
      },
      hold: true,
    })
    assert.equal(late.status, null)
    const count = received.length
    assert.equal((await standIn.replayEvent(late.eventId)).status, 200)
    assert.equal(received.length, count + 1)

    received = []
    const steps = standIn.simulateCarrier(order.id, { stepMs: 50 })
    assert.deepEqual(steps, [
      'DOCUMENT_CREATED',
      'ANNOUNCED',
      'SHIPPED',
      'IN_TRANSIT',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ])
    const deadline = Date.now() + 5000
    while (received.length < steps.length && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(received.map(entry => parseBoxtalEvent(entry.body)).map(parsed => parsed.trackings?.[0]?.status ?? parsed.type), steps)
  })

  it('sets tracking, sends tracking events and simulates the carrier over its control routes', async () => {
    const order = await anOrder()
    const set = await fetch(`${standIn.url}/__stand-in/orders/${order.id}/tracking`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'IN_TRANSIT' }),
    })
    assert.equal(set.status, 200)
    assert.equal((await set.json()).tracking.status, 'IN_TRANSIT')
    assert.equal(received.length, 0)

    const sent = await fetch(`${standIn.url}/__stand-in/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shippingOrderId: order.id, type: 'TRACKING_CHANGED', status: 'DELIVERED' }),
    })
    assert.equal((await sent.json()).delivery.status, 200)
    assert.equal(parseBoxtalEvent(received.at(-1).body).trackings[0].isFinal, true)

    const simulated = await fetch(`${standIn.url}/__stand-in/orders/${order.id}/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stepMs: 60000, pickup: true }),
    })
    assert.equal(simulated.status, 202)
    assert.deepEqual((await simulated.json()).steps, [
      'DOCUMENT_CREATED',
      'ANNOUNCED',
      'SHIPPED',
      'IN_TRANSIT',
      'REACHED_DELIVERY_PICKUP_POINT',
      'DELIVERED',
    ])
    assert.equal((await fetch(`${standIn.url}/__stand-in/orders/none/tracking`, { method: 'POST', body: '{}' })).status, 404)
  })
})
