import { ModuleProvider, Modules } from '@medusajs/framework/utils'
import { BoxtalFulfillmentProviderService } from './service'

export { BoxtalFulfillmentProviderService }

export default ModuleProvider(Modules.FULFILLMENT, {
  services: [BoxtalFulfillmentProviderService],
})
