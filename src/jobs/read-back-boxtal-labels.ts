import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { refreshWaitingLabels } from '../workflows/label/readback'

/**
 * Whether this process still owes a full scan: from its start until one full
 * scan (with the plugin switched on) has left no outstanding fulfilment
 * outside the recent window unhandled (`left_behind`).
 */
let fullScanPending = true

/**
 * Every ten minutes: reads back from Boxtal the order and documents of the
 * Boxtal fulfilments still waiting (a booked label not known ready, a
 * pending read-back an event left, an unknown purchase whose Boxtal order id
 * a signed event named), so that a lost or refused event is recovered. Read
 * methods only: it never buys. See `refreshWaitingLabels` for the selection
 * and the back-off. After each start (with the plugin switched on) it scans
 * every Boxtal fulfilment, whatever its age, run after run, until one such
 * run has handled every outstanding one outside the recent window.
 */
export default async function readBackBoxtalLabels(container: MedusaContainer) {
  const summary = await refreshWaitingLabels(container, { scanAll: fullScanPending })
  if (summary.scope === 'all' && summary.left_behind === 0)
    fullScanPending = false
  if (summary.due) {
    container.resolve(ContainerRegistrationKeys.LOGGER).info(
      `medusa-plugin-boxtal: read back ${summary.due} waiting label(s): ${summary.done} done, ${summary.waiting} still waiting, ${summary.failed} failed, ${summary.set_aside} set aside, ${summary.busy} busy${summary.rate_limited ? ', stopped by Boxtal\'s rate limit' : ''}${summary.left_behind ? `; ${summary.left_behind} older one(s) left for the next full scan` : ''}.`,
    )
  }
}

export const config = {
  name: 'medusa-plugin-boxtal-read-back-labels',
  schedule: '*/10 * * * *',
}
