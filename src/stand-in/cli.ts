#!/usr/bin/env node
/**
 * Starts the Boxtal stand-in until Ctrl-C. Reads, from the environment only:
 * BOXTAL_STAND_IN_PORT (default 0, a free port), BOXTAL_ACCESS_KEY and
 * BOXTAL_SECRET_KEY, the credentials it accepts, and, for its webhook events,
 * BOXTAL_WEBHOOK_SECRET (the secret it signs with) and
 * BOXTAL_STAND_IN_CALLBACK_URL (where it sends them, such as
 * http://localhost:9000/hooks/boxtal), and, for its API v1 quotation
 * (`/api/v1/cotation`), BOXTAL_V1_ACCESS_KEY and BOXTAL_V1_SECRET_KEY
 * (default: the API v3 keys). The only place in this package that
 * reads the environment.
 */
import process from 'node:process'
import { startBoxtalStandIn } from './index'

async function main() {
  const accessKey = process.env.BOXTAL_ACCESS_KEY?.trim()
  const secretKey = process.env.BOXTAL_SECRET_KEY?.trim()
  for (const [name, value] of [['BOXTAL_ACCESS_KEY', accessKey], ['BOXTAL_SECRET_KEY', secretKey]]) {
    if (!value) {
      console.error(`boxtal-stand-in: ${name} is not set: the stand-in accepts only the credentials the API sends.`)
      process.exit(1)
    }
  }
  const port = Number(process.env.BOXTAL_STAND_IN_PORT || 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('boxtal-stand-in: BOXTAL_STAND_IN_PORT is not a port number.')
    process.exit(1)
  }

  const v1AccessKey = process.env.BOXTAL_V1_ACCESS_KEY?.trim()
  const v1SecretKey = process.env.BOXTAL_V1_SECRET_KEY?.trim()
  const webhookSecret = process.env.BOXTAL_WEBHOOK_SECRET?.trim()
  const callbackUrl = process.env.BOXTAL_STAND_IN_CALLBACK_URL?.trim()
  const standIn = await startBoxtalStandIn({
    accessKey: accessKey!,
    secretKey: secretKey!,
    port,
    ...(v1AccessKey && v1SecretKey ? { v1: { accessKey: v1AccessKey, secretKey: v1SecretKey } } : {}),
    ...(webhookSecret ? { webhook: { secret: webhookSecret, ...(callbackUrl ? { callbackUrl } : {}) } } : {}),
  })
  console.log(`boxtal-stand-in: listening on ${standIn.url} (recorded calls: GET ${standIn.url}/__stand-in/calls)`)
  console.log(`boxtal-stand-in: API v1 quotation on ${standIn.url}/api/v1/cotation`)
  console.log(webhookSecret && callbackUrl
    ? `boxtal-stand-in: events go to ${callbackUrl} (send one: POST ${standIn.url}/__stand-in/events with { "shippingOrderId": "..." })`
    : 'boxtal-stand-in: no BOXTAL_WEBHOOK_SECRET or BOXTAL_STAND_IN_CALLBACK_URL: events need a subscription or a callbackUrl.')

  const stop = () => {
    standIn.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch((error) => {
  console.error(`boxtal-stand-in: ${(error as Error).message}`)
  process.exit(1)
})
