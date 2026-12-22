import type { BoxtalStandIn } from 'medusa-plugin-boxtal/stand-in'
import { startBoxtalStandIn } from 'medusa-plugin-boxtal/stand-in'

/** Made-up credentials, those of medusa-config.ts: the stand-in accepts them, Boxtal would not. */
export const BOXTAL_TEST_CREDENTIALS = {
  accessKey: 'boxtal-access-key-integration-tests-only',
  secretKey: 'boxtal-secret-key-integration-tests-only',
  webhookSecret: 'boxtal-webhook-secret-integration-tests-only',
} as const

/**
 * Starts a stand-in on a free loopback port for the spec file that calls it.
 * Call it at the top level of the file, before `medusaIntegrationTestRunner`:
 *
 *   const boxtal = useBoxtal()
 *   medusaIntegrationTestRunner({ testSuite: ... boxtal.standIn().calls() ... })
 *
 * Why it works: the hooks below sit outside the runner's `describe`, so Jest
 * runs this `beforeAll` before the runner's own, which is where Medusa reads
 * `medusa-config.ts`. Jest gives each spec file its own copy of `process.env`
 * and its own module registry.
 *
 * The stand-in's recorded calls, orders and scripts are reset before each
 * test, as the runner restores the database.
 */
export function useBoxtal(input: {
  /** Variables medusa-config.ts reads, such as BOXTAL_DEFAULT_PARCEL. */
  env?: Record<string, string>
} = {}): { standIn: () => BoxtalStandIn } {
  let standIn: BoxtalStandIn | undefined

  beforeAll(async () => {
    // Its events are signed with the test webhook secret; their callback is
    // the runner's own address, given per event (`boxtalHooksUrl`).
    standIn = await startBoxtalStandIn({
      ...BOXTAL_TEST_CREDENTIALS,
      webhook: { secret: BOXTAL_TEST_CREDENTIALS.webhookSecret },
    })
    Object.assign(process.env, input.env, { BOXTAL_STAND_IN_URL: standIn.url })
  })

  beforeEach(() => {
    standIn?.reset()
  })

  afterAll(async () => {
    await standIn?.close()
  })

  return {
    standIn: () => {
      if (!standIn)
        throw new Error('The Boxtal stand-in is not started: call useBoxtal() at the top level of the spec file.')
      return standIn
    },
  }
}

/** The webhook route of the running test server, for the stand-in's events (`sendEvent({ callbackUrl })`). */
export function boxtalHooksUrl(api: { defaults: { baseURL?: string } }): string {
  if (!api.defaults.baseURL)
    throw new Error('The runner\'s HTTP client has no base URL.')
  return `${api.defaults.baseURL}/hooks/boxtal`
}
