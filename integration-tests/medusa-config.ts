import type { BoxtalOptions } from 'medusa-plugin-boxtal/boxtal'
import { defineConfig } from '@medusajs/framework/utils'

// A bare Medusa application with the plugin, switched on against the local
// stand-in whose address `useBoxtal` (helpers/boxtal.ts) puts in
// BOXTAL_STAND_IN_URL. Every credential is made up.
const { DB_HOST, DB_PORT, DB_USERNAME, DB_PASSWORD, BOXTAL_STAND_IN_URL, BOXTAL_REQUEST_TIMEOUT_MS, BOXTAL_DEFAULT_PARCEL } = process.env

function defaultParcel(): Pick<BoxtalOptions, 'defaultParcel'> {
  if (!BOXTAL_DEFAULT_PARCEL)
    return {}
  const [weightKg, lengthCm, widthCm, heightCm] = BOXTAL_DEFAULT_PARCEL.split(',').map(Number) as [number, number, number, number]
  return { defaultParcel: { weightKg, lengthCm, widthCm, heightCm } }
}

const boxtal: BoxtalOptions = {
  enabled: true,
  accessKey: 'boxtal-access-key-integration-tests-only',
  secretKey: 'boxtal-secret-key-integration-tests-only',
  webhookSecret: 'boxtal-webhook-secret-integration-tests-only',
  apiUrl: BOXTAL_STAND_IN_URL ?? 'http://127.0.0.1:9010',
  requestTimeoutMs: Number(BOXTAL_REQUEST_TIMEOUT_MS ?? 1500),
  packageContent: { id: 'content:v1:10000', description: 'Sample goods' },
  labelType: 'PDF_A4',
  ...defaultParcel(),
}

module.exports = defineConfig({
  projectConfig: {
    databaseUrl: `postgres://${DB_USERNAME}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/postgres`,
    http: {
      storeCors: 'http://localhost:8000',
      adminCors: 'http://localhost:9000',
      authCors: 'http://localhost:9000',
      jwtSecret: 'integration-tests-only',
      cookieSecret: 'integration-tests-only',
    },
  },
  admin: { disable: true },
  plugins: [{ resolve: 'medusa-plugin-boxtal', options: boxtal }],
  modules: [
    {
      resolve: '@medusajs/medusa/locking',
      options: {
        providers: [{ resolve: '@medusajs/medusa/locking-postgres', id: 'locking-postgres', is_default: true }],
      },
    },
    {
      resolve: '@medusajs/medusa/fulfillment',
      options: {
        providers: [
          { resolve: '@medusajs/medusa/fulfillment-manual', id: 'manual' },
          { resolve: 'medusa-plugin-boxtal/providers/boxtal', id: 'boxtal', options: boxtal },
        ],
      },
    },
  ],
})
