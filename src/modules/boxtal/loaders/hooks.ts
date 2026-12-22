import type { LoaderOptions } from '@medusajs/framework/types'
import { validateBoxtalPluginOptions } from '../../../boxtal'
import { registerBoxtalHooks } from '../../../workflows/hooks/register'

/**
 * Registers the plugin's handlers on Medusa's workflow hooks when the
 * module loads, unless the option `registerHooks` is false. Medusa 2.23.2
 * runs a module's loaders in `MedusaAppLoader().load()`, before it loads the
 * workflows folders and before any workflow runs (the server, `medusa exec`,
 * the jobs and the integration runner alike), and the handlers attach to
 * the same `@medusajs/medusa/core-flows` instance the host runs (a peer
 * dependency). The options are checked again by the module's service.
 */
export default async function registerHooksLoader({ options }: LoaderOptions<Record<string, unknown>>): Promise<void> {
  if (validateBoxtalPluginOptions(options ?? {}).registerHooks)
    registerBoxtalHooks()
}
