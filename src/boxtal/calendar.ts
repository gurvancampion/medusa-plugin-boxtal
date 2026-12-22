/** Calendar days, `YYYY-MM-DD`, as Boxtal's API v1 writes them. */

/** Midnight UTC of a day, or undefined when the text is not a day the calendar has (`2026-02-31`), which `Date.parse` rolls over to March. */
export function dayStart(day: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
    return undefined
  const start = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(start) && new Date(start).toISOString().slice(0, 10) === day ? start : undefined
}

/** The day it is at an instant (milliseconds since the epoch) in an IANA time zone. */
export function dayIn(timeZone: string, at: number): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at)
  const part = (type: string) => parts.find(candidate => candidate.type === type)!.value
  return `${part('year')}-${part('month')}-${part('day')}`
}
