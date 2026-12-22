import Medusa from '@medusajs/js-sdk'

// The dashboard's own settings, set by Medusa's admin bundler: the same
// backend and the same authentication (the session by default) as the rest
// of the admin.
declare const __BACKEND_URL__: string | undefined
declare const __AUTH_TYPE__: 'session' | 'jwt' | undefined
declare const __JWT_TOKEN_STORAGE_KEY__: string | undefined

export const sdk = new Medusa({
  baseUrl: __BACKEND_URL__ ?? '/',
  auth: {
    type: __AUTH_TYPE__ ?? 'session',
    jwtTokenStorageKey: __JWT_TOKEN_STORAGE_KEY__ || undefined,
  },
})
