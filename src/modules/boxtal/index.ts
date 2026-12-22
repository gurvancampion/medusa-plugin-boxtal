import { Module } from '@medusajs/framework/utils'
import registerHooksLoader from './loaders/hooks'
import BoxtalModuleService from './service'

/** The container key routes and workflows resolve: `container.resolve(BOXTAL_MODULE)`. */
export const BOXTAL_MODULE = 'boxtal'

export { BoxtalModuleService }

export default Module(BOXTAL_MODULE, {
  service: BoxtalModuleService,
  loaders: [registerHooksLoader],
})
