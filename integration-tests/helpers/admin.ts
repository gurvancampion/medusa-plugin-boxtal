import type { MedusaContainer } from '@medusajs/framework/types'
import { MedusaModule } from '@medusajs/framework/modules-sdk'
import { Modules, RBAC_SUPER_ADMIN_ROLE_ID } from '@medusajs/framework/utils'
import { createUsersWorkflow } from '@medusajs/medusa/core-flows'

const ADMIN = { email: 'admin@example.com', password: 'integration-tests-only' }

/**
 * Creates an admin user the way `medusa user` does (with the super admin role
 * when the RBAC module is installed), then signs in through the real login
 * route. Returns the request options that authenticate an Admin API request.
 */
export async function createAdminAndLogin(container: MedusaContainer, api: { post: (url: string, body: unknown) => Promise<{ data: { token: string } }> }) {
  const roles = MedusaModule.isInstalled(Modules.RBAC)
    ? [{ role_id: RBAC_SUPER_ADMIN_ROLE_ID }]
    : []
  const { result: [user] } = await createUsersWorkflow(container).run({
    input: { users: [{ email: ADMIN.email, roles }] },
  })

  const auth = container.resolve(Modules.AUTH)
  const { authIdentity, error } = await auth.register('emailpass', { body: { ...ADMIN } })
  if (error || !authIdentity)
    throw new Error(`Could not register the test admin: ${error}`)
  await auth.updateAuthIdentities({ id: authIdentity.id, app_metadata: { user_id: user!.id } })

  const { data } = await api.post('/auth/user/emailpass', ADMIN)
  return { headers: { authorization: `Bearer ${data.token}` } }
}
