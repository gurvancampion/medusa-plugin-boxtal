/**
 * The parcel's tracking: Boxtal's statuses, what the shop does with each, and
 * the one reducer that folds what Boxtal said (a `TRACKING_CHANGED` event or
 * a read-back of `GET .../tracking`) into the fulfilment's `data.tracking`.
 * Pure TypeScript, no Medusa import.
 *
 * Both sources carry the same `PackageTracking` objects (with their
 * `history`), and every fact of them goes through the same fold, ordered by
 * the carrier's own times and a status rank, never by arrival: an event and a
 * read-back of the same facts give the same `tracking` (bar `updated_at` and
 * `source`), and a replayed or older fact never moves anything backwards.
 */
import type { PackageTracking, PackageTrackingStatus } from './types'

/** The parcel's progress as the shop shows it. Never moves backwards. */
export type TrackingPhase = 'announced' | 'in_transit' | 'out_for_delivery' | 'awaiting_collection' | 'delivered'

/** A status that needs the shopkeeper's attention. */
export type TrackingWarningStatus = 'EXCEPTION' | 'FAILED_ATTEMPT' | 'RETURNED'

export interface TrackingStatusRule {
  /**
   * Order of progress. A progress status (no `warning`) is applied only when
   * its rank is at least the highest one seen; a warning is lateral (its rank
   * only breaks ties between facts of the same time).
   */
  rank: number
  /** The progress it shows; none for a warning (the progress stays). */
  phase?: TrackingPhase
  /** Proof that the carrier has the parcel: the native shipment is created (once). */
  physical: boolean
  /** The native fulfilment is marked delivered (after the shipment). */
  delivered: boolean
  /** Shown as a warning until a later progress status supersedes it. */
  warning: boolean
  /** What the shop does, in words: the table of docs/tracking.md. */
  shop: string
}

/**
 * Boxtal's `PackageTrackingStatusEnum` and what the shop does with each: the
 * one table every transition reads. A status absent here is recorded
 * (`tracking.unknown_statuses`) and changes nothing.
 */
export const TRACKING_STATUS_RULES: Readonly<Record<PackageTrackingStatus, TrackingStatusRule>> = {
  ANNOUNCED: { rank: 0, phase: 'announced', physical: false, delivered: false, warning: false, shop: 'Nothing: the label exists, the carrier does not have the parcel yet' },
  SHIPPED: { rank: 10, phase: 'in_transit', physical: true, delivered: false, warning: false, shop: 'Creates the native shipment (once), labels kept' },
  IN_TRANSIT: { rank: 20, phase: 'in_transit', physical: true, delivered: false, warning: false, shop: 'Creates the native shipment if missed' },
  EXCEPTION: { rank: 25, physical: false, delivered: false, warning: true, shop: 'Warning in the widget; nothing native' },
  OUT_FOR_DELIVERY: { rank: 30, phase: 'out_for_delivery', physical: true, delivered: false, warning: false, shop: 'Creates the native shipment if missed' },
  FAILED_ATTEMPT: { rank: 35, physical: true, delivered: false, warning: true, shop: 'Warning in the widget; creates the native shipment if missed' },
  REACHED_DELIVERY_PICKUP_POINT: { rank: 40, phase: 'awaiting_collection', physical: true, delivered: false, warning: false, shop: 'Shown as awaiting collection; creates the native shipment if missed; never delivered' },
  RETURNED: { rank: 45, physical: true, delivered: false, warning: true, shop: 'Warning that stays; creates the native shipment if missed; a later DELIVERED is shown but not marked natively' },
  DELIVERED: { rank: 50, phase: 'delivered', physical: true, delivered: true, warning: false, shop: 'Creates the native shipment if missed, then marks the fulfilment delivered (once)' },
}

export function trackingRule(status: string): TrackingStatusRule | undefined {
  return Object.prototype.hasOwnProperty.call(TRACKING_STATUS_RULES, status) ? TRACKING_STATUS_RULES[status as PackageTrackingStatus] : undefined
}

/** How many unknown statuses a fulfilment keeps. */
export const UNKNOWN_STATUSES_KEPT = 5

/** How many facts a fulfilment keeps: the reducer's input. */
export const TRACKING_FACTS_KEPT = 40

/**
 * Where a fact's time comes from, which also says what makes two facts the
 * same:
 * - `carrier`: Boxtal's `trackingDateTime`. Same status and same time: the
 *   same fact.
 * - `event`: none was given, so the webhook event's own `timestamp` stands
 *   in, for the status the event is about (not its history). Same status and
 *   same event time: the same fact; the same status at another event time is
 *   another occurrence (an exception at 10:00 and another at 12:00).
 * - `received`: no time at all (a read-back's status or a history entry
 *   without `trackingDateTime`, an event without a timestamp). Identified by
 *   its status alone, at its first reception: a status already known (from
 *   any source) absorbs it, so that a repeated read-back or a history
 *   repeating earlier statuses never adds a fact nor moves one later.
 */
export type TrackingFactBasis = 'carrier' | 'event' | 'received'

/**
 * One thing Boxtal said of the parcel: a status at a time. `at` is the
 * carrier's time as Boxtal wrote it (`dated`), or, when Boxtal gave none,
 * the event's own timestamp or the reception time (`dated: false`, `basis`
 * says which). `final`: Boxtal's `isFinal` came with it.
 */
export interface TrackingFact {
  status: string
  at: string
  dated: boolean
  /** Absent in data written before it existed: `carrier` when `dated`, else `received`. */
  basis?: TrackingFactBasis
  message?: string
  final?: boolean
}

/**
 * What the facts evicted from `facts` still say: the facts among them the
 * fold reads (the earliest physical scan and delivery, the latest return,
 * the latest highest progress, the latest warning, the latest unknown
 * statuses), whether one of them was final, and their statuses (to absorb a
 * later undated report of one). Folding these with the kept facts gives what
 * folding every fact ever heard gives, whatever the history and the order it
 * came in (`mergeTracking`).
 */
export interface TrackingEvicted {
  /** How many facts were evicted. */
  count: number
  /** One of them came with Boxtal's `isFinal`. */
  final: boolean
  /** Their statuses (at most `EVICTED_STATUSES_KEPT`). */
  statuses: string[]
  /** The evicted facts the fold still reads, oldest first. */
  facts: TrackingFact[]
}

/** How many distinct evicted statuses are remembered (there are nine known ones). */
export const EVICTED_STATUSES_KEPT = 50

/**
 * What Boxtal said of the parcel, on the fulfilment's `data.tracking`. Times
 * named `*_at` without `updated_at` and `changed_at` are the carrier's, as
 * Boxtal wrote them (`trackingDateTime`, such as `2024-02-24 12:00:00`), or
 * the event's timestamp or the reception time when Boxtal gave none.
 *
 * Everything but `tracking_number`, `tracking_url`, `package_id`,
 * `updated_at`, `changed_at` and `source` is a function of the facts heard
 * (`facts` and `evicted`), whatever the order they arrived in
 * (`mergeTracking`).
 */
export interface BoxtalTrackingData {
  /** The latest status applied (`PackageTrackingStatusEnum`). */
  status: PackageTrackingStatus
  /** The carrier's time of that status. */
  status_at?: string
  /** The carrier's message with it, at most 200 characters. */
  message?: string
  /** The progress shown; never moves backwards. */
  phase: TrackingPhase
  /** The highest progress rank seen. */
  progress_rank: number
  /** The carrier's tracking number and its public tracking page. */
  tracking_number?: string
  tracking_url?: string
  /** Boxtal's package id. */
  package_id?: string
  /** Boxtal's `isFinal` came with one of the facts: nothing more will come. */
  is_final: boolean
  /** The carrier had the parcel (a physical status was seen): the shipment is due. Absent in data written before it existed: read `scanned_at` then. */
  scanned?: boolean
  /** The first physical scan's time. */
  scanned_at?: string
  /** The carrier reported the delivery: the delivery is due, unless `returned`. Absent in older data: read `delivered_at`. */
  delivered?: boolean
  /** The carrier's delivery time. */
  delivered_at?: string
  /** The parcel was reported going back to the sender: it is never marked delivered by itself, and the warning stays. */
  returned: boolean
  /** The warning shown, until a later progress status supersedes it (`RETURNED` always stays). */
  warning?: { status: TrackingWarningStatus, at?: string, message?: string }
  /** Statuses this package does not know, recorded and ignored (the last `UNKNOWN_STATUSES_KEPT`). */
  unknown_statuses?: { status: string, at?: string }[]
  /** The facts known, oldest first (the last `TRACKING_FACTS_KEPT`): the reducer's input. Absent in older data. */
  facts?: TrackingFact[]
  /** What the facts evicted from `facts` still say, folded with them. Absent until a fact is evicted. */
  evicted?: TrackingEvicted
  /** ISO time what is shown (status, phase, warning, milestones) last changed: how long the tracking has not moved. */
  changed_at?: string
  /** ISO time this was last learnt, and how. */
  updated_at: string
  source: 'event' | 'refresh'
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined

const NAIVE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/

/**
 * A carrier time as a number to compare, or NaN. Boxtal writes
 * `2024-02-24 12:00:00` without a zone (its example): such a time is read as
 * UTC, only to order facts of the same source; it is stored as written.
 */
export function carrierTime(value: string | undefined): number {
  if (!value)
    return Number.NaN
  const naive = value.match(NAIVE)
  return Date.parse(naive ? `${naive[1]}T${naive[2]}Z` : value)
}

/** A carrier's public tracking page: http(s), no credentials, bounded. Anything else is dropped. */
export function safeTrackingUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048)
    return undefined
  try {
    const url = new URL(value)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
      return undefined
    return url.toString()
  }
  catch {
    return undefined
  }
}

/** The tracking entry that is this fulfilment's parcel: the one naming it, else one naming none. */
export function trackingOf(entries: readonly PackageTracking[] | undefined, fulfillmentId: string): PackageTracking | undefined {
  const list = (entries ?? []).filter((entry): entry is PackageTracking => !!entry && typeof entry === 'object' && typeof entry.status === 'string')
  const named = (entry: PackageTracking) => typeof entry.packageExternalId === 'string' && entry.packageExternalId !== '' && entry.packageExternalId !== 'null'
  return list.find(entry => entry.packageExternalId === fulfillmentId) ?? list.find(entry => !named(entry))
}

const rankOf = (status: string) => trackingRule(status)?.rank ?? -1

const basisOf = (fact: TrackingFact): TrackingFactBasis => fact.basis ?? (fact.dated ? 'carrier' : 'received')

/**
 * The one order of facts: time, then rank, then status and message (then
 * how the time was known, and its text), so that any set sorts one way.
 */
export function compareFacts(a: TrackingFact, b: TrackingFact): number {
  return (carrierTime(a.at) - carrierTime(b.at))
    || (rankOf(a.status) - rankOf(b.status))
    || (a.status < b.status ? -1 : a.status > b.status ? 1 : 0)
    || ((a.message ?? '') < (b.message ?? '') ? -1 : (a.message ?? '') > (b.message ?? '') ? 1 : 0)
    || (basisOf(a) < basisOf(b) ? -1 : basisOf(a) > basisOf(b) ? 1 : 0)
    || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
}

/**
 * What makes two facts the same (see `TrackingFactBasis`): a replay, or an
 * event then a read-back of the same thing, is kept once.
 */
export function factKey(fact: TrackingFact): string {
  const basis = basisOf(fact)
  return basis === 'received' ? `received|${fact.status}` : `${basis}|${fact.status}|${fact.at}`
}

/** Two facts of the same key as one: the earliest, the longest-sorting message, final if either was. */
function mergeFact(a: TrackingFact, b: TrackingFact): TrackingFact {
  const [first, second] = compareFacts(a, b) <= 0 ? [a, b] : [b, a]
  const message = [first.message, second.message].filter((value): value is string => !!value).sort().pop()
  return {
    status: first.status,
    at: first.at,
    dated: first.dated,
    ...(first.basis ? { basis: first.basis } : {}),
    ...(message ? { message } : {}),
    ...(first.final || second.final ? { final: true } : {}),
  }
}

/** The facts, one per key, oldest first. */
function dedupe(facts: readonly TrackingFact[]): TrackingFact[] {
  const known = new Map<string, TrackingFact>()
  for (const fact of facts) {
    const key = factKey(fact)
    const other = known.get(key)
    known.set(key, other ? mergeFact(other, fact) : fact)
  }
  return [...known.values()].sort(compareFacts)
}

/** Facts for data written before `facts` existed: what it showed, as facts. */
function legacyFacts(previous: BoxtalTrackingData): TrackingFact[] {
  if (previous.progress_rank < 0 && !previous.warning)
    return []
  const facts: TrackingFact[] = [{
    status: previous.status,
    at: previous.status_at ?? previous.updated_at,
    dated: !!previous.status_at,
    ...(previous.message ? { message: previous.message } : {}),
    ...(previous.is_final ? { final: true } : {}),
  }]
  if (previous.warning && previous.warning.status !== previous.status)
    facts.push({ status: previous.warning.status, at: previous.warning.at ?? previous.updated_at, dated: !!previous.warning.at })
  if (previous.delivered_at && previous.status !== 'DELIVERED')
    facts.push({ status: 'DELIVERED', at: previous.delivered_at, dated: true })
  return facts
}

/**
 * The facts of a set the fold reads, by role; every role is the earliest or
 * the latest of its kind in the one order (`compareFacts`), so the roles of
 * a union are the roles of the roles of its parts.
 */
interface FactRoles {
  /** The earliest physical status: the shipment. */
  firstPhysical?: TrackingFact
  /** The earliest `DELIVERED`. */
  firstDelivered?: TrackingFact
  /** The latest `RETURNED`. */
  lastReturned?: TrackingFact
  /** The latest of the progress statuses of the highest rank. */
  topProgress?: TrackingFact
  /** The latest warning (`EXCEPTION`, `FAILED_ATTEMPT`, `RETURNED`). */
  lastWarning?: TrackingFact
  /** The latest `UNKNOWN_STATUSES_KEPT` statuses this package does not know. */
  unknown: TrackingFact[]
}

function rolesOf(sorted: readonly TrackingFact[]): FactRoles {
  const roles: FactRoles = { unknown: [] }
  for (const fact of sorted) {
    const rule = trackingRule(fact.status)
    if (!rule) {
      roles.unknown.push(fact)
      continue
    }
    if (rule.physical && !roles.firstPhysical)
      roles.firstPhysical = fact
    if (rule.delivered && !roles.firstDelivered)
      roles.firstDelivered = fact
    if (fact.status === 'RETURNED')
      roles.lastReturned = fact
    if (rule.warning)
      roles.lastWarning = fact
    else if (!roles.topProgress || rule.rank >= rankOf(roles.topProgress.status))
      roles.topProgress = fact
  }
  roles.unknown = roles.unknown.slice(-UNKNOWN_STATUSES_KEPT)
  return roles
}

/** The facts that play a role, once each, oldest first: what an evicted set keeps. */
function roleFacts(roles: FactRoles): TrackingFact[] {
  return dedupe([roles.firstPhysical, roles.firstDelivered, roles.lastReturned, roles.topProgress, roles.lastWarning, ...roles.unknown]
    .filter((fact): fact is TrackingFact => !!fact))
}

const asWarning = (fact: TrackingFact) => ({ status: fact.status as TrackingWarningStatus, at: fact.at, ...(fact.message ? { message: fact.message } : {}) })

/**
 * The tracking shown, from a set of facts. Each part is the earliest or the
 * latest fact of a kind in one order (`compareFacts`: time, then rank), so
 * it depends on the set alone, never on the order the facts came in, and the
 * facts evicted from the kept list are summed up exactly by the few that
 * play a role (`TrackingEvicted`). It is what folding the facts oldest first
 * gives:
 *
 * - `DELIVERED` ends it: the earliest one is the status, delivered.
 * - Otherwise the progress is the highest rank seen; the status is the
 *   latest of the progress statuses of that rank and of the warnings
 *   (`EXCEPTION`, `FAILED_ATTEMPT`, `RETURNED`, which leave the progress
 *   where it is). A warning is shown until a progress status of the highest
 *   rank comes after it.
 * - Milestones: `scanned` by the earliest physical status, `delivered` by
 *   the earliest `DELIVERED`, with their times.
 * - `RETURNED` anywhere in the set keeps the warning (the latest one) and
 *   means the parcel is never marked delivered by itself (`deliveryDue`):
 *   before `DELIVERED`, that delivery is the return reaching the sender;
 *   after it, the parcel was sent back.
 * - `is_final` once any fact came with Boxtal's `isFinal`.
 */
function foldFacts(facts: readonly TrackingFact[], final: boolean, base: Pick<BoxtalTrackingData, 'updated_at' | 'source'>): BoxtalTrackingData {
  const state: BoxtalTrackingData = { status: 'ANNOUNCED', phase: 'announced', progress_rank: -1, is_final: final || facts.some(fact => fact.final && !!trackingRule(fact.status)), returned: false, ...base }
  const roles = rolesOf(facts)
  if (roles.firstPhysical) {
    state.scanned = true
    state.scanned_at = roles.firstPhysical.at
  }
  if (roles.firstDelivered) {
    state.delivered = true
    state.delivered_at = roles.firstDelivered.at
  }
  const shownFact = roles.firstDelivered
    ?? [roles.topProgress, roles.lastWarning].filter((fact): fact is TrackingFact => !!fact).sort(compareFacts).pop()
  if (shownFact) {
    state.status = shownFact.status as PackageTrackingStatus
    state.status_at = shownFact.at
    if (shownFact.message)
      state.message = shownFact.message
  }
  const top = roles.firstDelivered ?? roles.topProgress
  if (top) {
    state.phase = trackingRule(top.status)!.phase!
    state.progress_rank = rankOf(top.status)
  }
  if (roles.lastReturned) {
    state.returned = true
    state.warning = asWarning(roles.lastReturned)
  }
  else if (!roles.firstDelivered && roles.lastWarning && (!roles.topProgress || compareFacts(roles.lastWarning, roles.topProgress) > 0)) {
    state.warning = asWarning(roles.lastWarning)
  }
  if (roles.unknown.length)
    state.unknown_statuses = roles.unknown.map(fact => ({ status: fact.status, ...(fact.dated ? { at: fact.at } : {}) }))
  return state
}

/** What is shown, to tell whether the tracking moved. */
function shown(tracking: BoxtalTrackingData | undefined): string {
  if (!tracking)
    return ''
  return JSON.stringify([tracking.status, tracking.status_at, tracking.phase, tracking.warning?.status, tracking.scanned, tracking.delivered, tracking.returned, tracking.is_final])
}

/** The facts Boxtal's entry for this parcel holds: its history and its own status. */
function entryFacts(entry: PackageTracking, eventTime: string | undefined, receivedAt: string): { history: TrackingFact[], latest?: TrackingFact } {
  const toFact = (status: unknown, at: unknown, message: unknown, final: boolean, eventBasis: boolean): TrackingFact | undefined => {
    if (typeof status !== 'string' || !status || status.length > 64)
      return undefined
    const carrier = text(at, 64)
    const words = text(message, 200)
    const rest = { ...(words ? { message: words } : {}), ...(final ? { final: true } : {}) }
    if (carrier && Number.isFinite(carrierTime(carrier)))
      return { status, at: carrier, dated: true, basis: 'carrier', ...rest }
    if (eventBasis && eventTime)
      return { status, at: eventTime, dated: false, basis: 'event', ...rest }
    return { status, at: receivedAt, dated: false, basis: 'received', ...rest }
  }
  const history = (Array.isArray(entry.history) ? entry.history : [])
    .map(item => item && typeof item === 'object' ? toFact((item as Record<string, unknown>).status, (item as Record<string, unknown>).trackingDateTime, (item as Record<string, unknown>).message, false, false) : undefined)
    .filter((fact): fact is TrackingFact => !!fact)
  const latest = toFact(entry.status, entry.trackingDateTime, entry.message, entry.isFinal === true, true)
  return { history, ...(latest ? { latest } : {}) }
}

/**
 * Folds what Boxtal said of the parcel into what was known. `entries` is an
 * event's `payload.trackings` or a read-back's `content`; the entry of this
 * fulfilment's parcel (`trackingOf`) and its `history` become facts
 * (`TrackingFactBasis` says when two are the same), joined to the facts
 * already known, and the tracking is folded again from all of them
 * (`foldFacts`): the same facts give the same tracking in any arrival order,
 * from events or read-backs alike.
 *
 * The last `TRACKING_FACTS_KEPT` facts are kept; the older ones are evicted
 * into `evicted`, which keeps the few the fold still reads, so that the
 * result is the fold of every fact ever heard, for any history. Returns
 * `previous` unchanged when the entries hold nothing for this parcel.
 */
export function mergeTracking(
  previous: BoxtalTrackingData | undefined,
  entries: readonly PackageTracking[] | undefined,
  context: { fulfillmentId: string, at: string, source: BoxtalTrackingData['source'], eventTime?: string },
): BoxtalTrackingData | undefined {
  const entry = trackingOf(entries, context.fulfillmentId)
  if (!entry)
    return previous

  const eventTime = text(context.eventTime, 64)
  const { history, latest } = entryFacts(entry, eventTime && Number.isFinite(carrierTime(eventTime)) ? eventTime : undefined, context.at)
  const heard = [...history, ...(latest ? [latest] : [])]
  const previousFacts = previous ? previous.facts ?? legacyFacts(previous) : []
  const evicted: TrackingEvicted = previous?.evicted
    ? { count: previous.evicted.count, final: previous.evicted.final, statuses: [...previous.evicted.statuses], facts: [...previous.evicted.facts] }
    : { count: 0, final: false, statuses: [], facts: [] }

  // Timed facts first, then the undated ones, which a status already known absorbs.
  let facts = dedupe([...previousFacts, ...heard.filter(fact => basisOf(fact) !== 'received')])
  for (const fact of heard.filter(fact => basisOf(fact) === 'received')) {
    const same = facts.findIndex(known => known.status === fact.status)
    if (same >= 0) {
      if (fact.final && !facts[same]!.final)
        facts[same] = { ...facts[same]!, final: true }
    }
    else if (evicted.statuses.includes(fact.status)) {
      if (fact.final && trackingRule(fact.status))
        evicted.final = true
    }
    else {
      facts = dedupe([...facts, fact])
    }
  }

  // Eviction: the oldest facts beyond the kept number, summed up exactly.
  if (facts.length > TRACKING_FACTS_KEPT) {
    const out = facts.slice(0, facts.length - TRACKING_FACTS_KEPT)
    facts = facts.slice(-TRACKING_FACTS_KEPT)
    evicted.count += out.length
    evicted.final ||= out.some(fact => !!fact.final && !!trackingRule(fact.status))
    evicted.statuses = [...new Set([...evicted.statuses, ...out.map(fact => fact.status)])].slice(-EVICTED_STATUSES_KEPT)
    evicted.facts = roleFacts(rolesOf(dedupe([...evicted.facts, ...out])))
  }

  const state = foldFacts(dedupe([...evicted.facts, ...facts]), evicted.final, { updated_at: context.at, source: context.source })
  // Milestones never go back, also for data written before `facts` existed.
  if (previous) {
    state.returned ||= !!previous.returned
    if (previous.scanned || previous.scanned_at) {
      state.scanned = true
      state.scanned_at ??= previous.scanned_at
    }
    if (previous.delivered || previous.delivered_at) {
      state.delivered = true
      state.delivered_at ??= previous.delivered_at
    }
    state.is_final ||= !!previous.is_final
    if (state.returned && !state.warning)
      state.warning = previous.warning?.status === 'RETURNED' ? previous.warning : { status: 'RETURNED' }
  }
  state.facts = facts
  if (evicted.count)
    state.evicted = evicted

  // The parcel's numbers: from the latest status applied, or when none were known.
  const latestApplied = !!latest && latest.status === state.status && latest.at === state.status_at
  const number = text(entry.trackingNumber, 64)
  const url = safeTrackingUrl(entry.packageTrackingUrl)
  const packageId = text(entry.packageId, 64)
  const keep = <K extends 'tracking_number' | 'tracking_url' | 'package_id'>(key: K, value: string | undefined) => {
    if (value && (latestApplied || !previous?.[key]))
      state[key] = value
    else if (previous?.[key])
      state[key] = previous[key]
  }
  keep('tracking_number', number)
  keep('tracking_url', url)
  keep('package_id', packageId)
  state.changed_at = shown(previous) === shown(state) ? previous?.changed_at ?? context.at : context.at
  return state
}

/**
 * The native shipment is due: the carrier has had the parcel (a physical
 * status, or the delivery), whether or not Boxtal gave its time.
 */
export function shipmentDue(tracking: BoxtalTrackingData | undefined | null): boolean {
  return !!(tracking?.scanned || tracking?.delivered || tracking?.scanned_at || tracking?.delivered_at)
}

/** The native delivery is due: delivered, and never reported going back to the sender, whatever the order of the two. */
export function deliveryDue(tracking: BoxtalTrackingData | undefined | null): boolean {
  return !!(tracking?.delivered || tracking?.delivered_at) && !tracking!.returned
}

/** Nothing more is expected from Boxtal: final, or delivered and not returned. */
export function trackingClosed(tracking: BoxtalTrackingData | undefined | null): boolean {
  return !!tracking && (tracking.is_final || (tracking.status === 'DELIVERED' && !tracking.returned))
}
