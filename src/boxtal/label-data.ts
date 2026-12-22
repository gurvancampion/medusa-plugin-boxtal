/**
 * Pure steps on a Boxtal fulfilment's `data` for the webhook and the
 * read-backs: what Boxtal said of the documents, the bounded event history,
 * the read-back schedule. No Medusa import; the workflows call these under the
 * order's lock and write the result.
 */
import type {
  BoxtalDocumentsData,
  BoxtalEventRecord,
  BoxtalFulfillmentData,
  BoxtalNativeSyncData,
  BoxtalRefreshData,
  BoxtalRefreshReason,
  BoxtalSetAsideEvent,
} from './medusa-data'
import type { ShippingDocument } from './types'
import { EVENT_IDS_KEPT, EVENTS_KEPT, SET_ASIDE_KEPT } from './medusa-data'

/** The last `max` entries of `list` with `entry` added. */
export function appendBounded<T>(list: T[] | undefined, entry: T, max: number): T[] {
  return [...(list ?? []), entry].slice(-max)
}

/** Whether this event id was already applied or recorded on the fulfilment. */
export function hasSeenEvent(data: Pick<BoxtalFulfillmentData, 'event_ids'>, eventId: string): boolean {
  return (data.event_ids ?? []).includes(eventId)
}

/** Records an event on the data: its id (for the replays) and what was done with it. */
export function recordEvent(data: BoxtalFulfillmentData, record: BoxtalEventRecord): BoxtalFulfillmentData {
  return {
    ...data,
    event_ids: appendBounded(data.event_ids, record.id, EVENT_IDS_KEPT),
    events: appendBounded(data.events, record, EVENTS_KEPT),
  }
}

export function setAside(data: BoxtalFulfillmentData, entry: BoxtalSetAsideEvent): BoxtalFulfillmentData {
  return { ...data, set_aside: appendBounded(data.set_aside, entry, SET_ASIDE_KEPT) }
}

/**
 * What Boxtal said of the documents, merged into what was known: the types
 * reported (never the links), whether a label is among them, and when it
 * was first known ready. A list without a label never makes a ready label
 * unready: documents do not disappear at Boxtal, and a replayed or reordered
 * answer must not move backwards.
 */
export function mergeDocuments(
  previous: BoxtalDocumentsData | undefined,
  documents: Pick<ShippingDocument, 'type' | 'format'>[],
  source: BoxtalDocumentsData['source'],
  now: string,
  preferredFormat?: string,
): BoxtalDocumentsData {
  const labels = documents.filter(document => document.type === 'LABEL')
  const label = labels.find(document => document.format === preferredFormat) ?? labels[0]
  const types = [...new Set([...(previous?.types ?? []), ...documents.map(document => document.type)])]
  const ready = !!previous?.label_ready || !!label
  const format = previous?.label_format ?? label?.format
  return {
    label_ready: ready,
    ...(format ? { label_format: format } : {}),
    types,
    ...(previous?.ready_at ? { ready_at: previous.ready_at } : label ? { ready_at: now } : {}),
    updated_at: now,
    source,
  }
}

/** The first read-back waits this long after a failure or an empty answer; each next one twice as long, up to the maximum. */
export const REFRESH_FIRST_DELAY_MS = 5 * 60_000
export const REFRESH_MAX_DELAY_MS = 6 * 60 * 60_000

/** How long the scheduled job waits before the `attempts`-th read-back in a row (1 for the first after a miss). */
export function refreshDelayMs(attempts: number): number {
  return Math.min(REFRESH_FIRST_DELAY_MS * 2 ** Math.max(attempts - 1, 0), REFRESH_MAX_DELAY_MS)
}

/**
 * How often a booked parcel whose tracking is not final is read back
 * (`GET .../tracking`): Boxtal's events are the main source, this only
 * recovers a lost one. Every three hours at most, one request per parcel,
 * pushed back by every tracking event; it stops once the tracking is final,
 * the fulfilment delivered or cancelled, or 30 days old.
 */
export const TRACKING_READ_BACK_INTERVAL_MS = 3 * 60 * 60_000

/** The schedule once the label is ready and only the tracking is followed: the next read-back in `TRACKING_READ_BACK_INTERVAL_MS`. */
export function scheduleTrackingReadBack(previous: BoxtalRefreshData | undefined, now: Date, read: boolean): BoxtalRefreshData {
  const last = read ? now.toISOString() : previous?.last_attempt_at
  return {
    pending: false,
    attempts: 0,
    ...(last ? { last_attempt_at: last } : {}),
    next_attempt_at: new Date(now.getTime() + TRACKING_READ_BACK_INTERVAL_MS).toISOString(),
    ...kept(previous, read),
  }
}

/**
 * What a new schedule keeps of the old one: the last "fetch again"
 * (`restarted_at`) always; the start of a run of failures (`failing_since`)
 * unless a read just succeeded.
 */
function kept(previous: BoxtalRefreshData | undefined, succeeded: boolean): Pick<BoxtalRefreshData, 'restarted_at' | 'failing_since'> {
  return {
    ...(previous?.restarted_at ? { restarted_at: previous.restarted_at } : {}),
    ...(!succeeded && previous?.failing_since ? { failing_since: previous.failing_since } : {}),
  }
}

/** After a failed native update: retried by the scheduled job with the read-backs' growing delay. */
export function nativeSyncFailed(previous: BoxtalNativeSyncData | undefined, error: string, now: Date): BoxtalNativeSyncData {
  const attempts = (previous?.attempts ?? 0) + 1
  return {
    attempts,
    last_attempt_at: now.toISOString(),
    next_attempt_at: new Date(now.getTime() + refreshDelayMs(attempts)).toISOString(),
    last_error: error.slice(0, 300),
  }
}

/** A read-back requested now (by an event): due at once. */
export function requestRefresh(previous: BoxtalRefreshData | undefined, reason: BoxtalRefreshReason, now: string): BoxtalRefreshData {
  return {
    pending: true,
    reasons: [...new Set([...(previous?.reasons ?? []), reason])],
    requested_at: previous?.pending && previous.requested_at ? previous.requested_at : now,
    attempts: 0,
    next_attempt_at: now,
    ...kept(previous, false),
  }
}

/**
 * After a read-back. `done`: the wait is over (the label is known ready, or
 * nothing is left to read), so nothing is scheduled. `missed`: the read-back
 * failed (`error` says how) or found no label yet; the next one is scheduled
 * with a growing delay, and a pending request stays pending. A failure starts
 * (or continues) a run of failures (`failing_since`); a read that succeeded
 * ends it. The last "fetch again" (`restarted_at`) is kept.
 */
export function afterRefresh(
  previous: BoxtalRefreshData | undefined,
  outcome: { done: true } | { done: false, error?: string, retryAfterMs?: number },
  now: Date,
): BoxtalRefreshData {
  const at = now.toISOString()
  const failed = !outcome.done && !!outcome.error
  if (outcome.done)
    return { pending: false, attempts: 0, last_attempt_at: at, ...kept(previous, true) }
  const attempts = (previous?.attempts ?? 0) + 1
  const delay = Math.max(refreshDelayMs(attempts), outcome.retryAfterMs ?? 0)
  return {
    pending: (!!previous?.pending) && !!outcome.error,
    ...(previous?.pending && outcome.error && previous.reasons ? { reasons: previous.reasons } : {}),
    ...(previous?.pending && outcome.error && previous.requested_at ? { requested_at: previous.requested_at } : {}),
    attempts,
    last_attempt_at: at,
    next_attempt_at: new Date(now.getTime() + delay).toISOString(),
    ...(outcome.error ? { last_error: outcome.error } : {}),
    ...kept(previous, !failed),
    ...(failed ? { failing_since: previous?.failing_since ?? at } : {}),
  }
}
