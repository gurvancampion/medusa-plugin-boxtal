import type { BoxtalTransportError } from './client'

/**
 * Whether the connection attempt itself failed: the name lookup, or `connect`.
 * An error code alone does not tell: `EHOSTUNREACH` also breaks an open
 * connection, whose request Boxtal may have received. Node groups the attempts
 * on a host's several addresses in one error: each must have failed so.
 */
function neverConnected(cause: unknown): boolean {
  const { syscall, errors } = (cause ?? {}) as { syscall?: string, errors?: unknown[] }
  if (Array.isArray(errors))
    return errors.length > 0 && errors.every(neverConnected)
  return syscall === 'connect' || syscall === 'getaddrinfo'
}

/** What a failed `fetch` proves (`BoxtalTransportError.kind`). In doubt, `connection_lost`. */
export function transportKind(error: unknown): BoxtalTransportError['kind'] {
  const name = (error as { name?: string })?.name
  if (name === 'TimeoutError' || name === 'AbortError')
    return 'timeout'
  return neverConnected((error as { cause?: unknown })?.cause) ? 'not_sent' : 'connection_lost'
}
