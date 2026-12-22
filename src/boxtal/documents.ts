/**
 * Boxtal's shipping documents: reading the list, picking the label, and
 * fetching a document's PDF from its signed link. Pure TypeScript, no Medusa
 * import. Every error this file throws is a `BoxtalDocumentError` built here,
 * with a message naming a host at most and no `cause`: no error of Node's
 * (whose message or `input` may hold a signed link) gets out.
 *
 * A document link is signed and expires (OpenAPI `ShippingDocument.url`
 * documents seven days; Boxtal's test environment minted a fresh
 * 31-day signed URL on every `GET .../shipping-document`, while post-expiry
 * PDF storage retention remains unverified). Links are never stored, logged
 * or shown. The fetch follows only HTTPS links to approved hosts (or, when the
 * API is the loopback stand-in, only that stand-in's), re-checks every redirect, and limits redirects, size and time. It never sends
 * Boxtal's credentials.
 */
import type { ShippingDocument, ShippingDocumentListResponse } from './types'

/**
 * The hosts Boxtal serves documents from, by default. `document.boxtal.com`
 * comes from Boxtal's OpenAPI documentation example (`ShippingDocumentListResponse`);
 * `document.boxtal.build` was directly confirmed against Boxtal's test
 * environment (`/shipping-label/<id>_bordereau_1.pdf`, freshly signed
 * on every `GET .../shipping-document` with a 31-day `Expires`).
 */
export const DEFAULT_DOCUMENT_HOSTS: readonly string[] = ['document.boxtal.com', 'document.boxtal.build']

/** Limits of one document fetch. */
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024
export const DOCUMENT_MAX_REDIRECTS = 3

/**
 * The documents of a `GET .../shipping-document` answer. Confirmed against
 * Boxtal's test environment to use `content` (`documents` stays as a
 * fallback). Entries without a type or a link are dropped.
 */
export function readShippingDocuments(answer: ShippingDocumentListResponse | undefined): ShippingDocument[] {
  const list = Array.isArray(answer?.content) ? answer.content : Array.isArray(answer?.documents) ? answer.documents : []
  return list.filter((document): document is ShippingDocument =>
    !!document && typeof document === 'object' && typeof document.type === 'string' && typeof document.url === 'string' && !!document.url)
}

/** The label among the documents: in the preferred format when there are several, else the first. */
export function pickLabel<T extends Pick<ShippingDocument, 'type' | 'format'>>(documents: T[], preferredFormat?: string): T | undefined {
  const labels = documents.filter(document => document.type === 'LABEL')
  return labels.find(document => document.format === preferredFormat) ?? labels[0]
}

export type DocumentFetchFailure
  = | 'invalid_link'
    | 'host_not_allowed'
    | 'too_many_redirects'
    | 'http_status'
    | 'too_large'
    | 'timeout'
    | 'network'
    | 'not_pdf'

/**
 * Why a document could not be fetched. The message names the host at most,
 * never the path or the query, which carry the link's signature.
 */
export class BoxtalDocumentError extends Error {
  constructor(readonly reason: DocumentFetchFailure, message: string, readonly status?: number) {
    super(message)
    this.name = 'BoxtalDocumentError'
  }
}

export interface DocumentFetchPolicy {
  /** Host names allowed over HTTPS, lowercase; `*.example.com` allows any subdomain of example.com. */
  allowedHosts: readonly string[]
  /** When the API is the loopback stand-in, its origin: the only one fetched from, `allowedHosts` or not. */
  onlyOrigin?: string
  /** Total time for the fetch, redirects and body included. */
  timeoutMs: number
  maxBytes?: number
  maxRedirects?: number
  /** For tests. Default: the global `fetch`. */
  fetch?: typeof fetch
}

function hostAllowed(hostname: string, allowed: readonly string[]): boolean {
  const host = hostname.toLowerCase()
  return allowed.some((entry) => {
    const rule = entry.toLowerCase()
    return rule.startsWith('*.') ? host.endsWith(rule.slice(1)) && host.length > rule.length - 1 : host === rule
  })
}

/** Checks one link (the first or a redirect's) against the policy. */
export function checkDocumentLink(link: string | URL, policy: Pick<DocumentFetchPolicy, 'allowedHosts' | 'onlyOrigin'>): URL {
  let url: URL
  try {
    url = new URL(link)
  }
  catch {
    throw new BoxtalDocumentError('invalid_link', 'Boxtal\'s document link is not a URL.')
  }
  if (url.username || url.password)
    throw new BoxtalDocumentError('invalid_link', 'Boxtal\'s document link carries credentials: refused.')
  if (policy.onlyOrigin ? url.origin === policy.onlyOrigin : url.protocol === 'https:' && hostAllowed(url.hostname, policy.allowedHosts))
    return url
  throw new BoxtalDocumentError('host_not_allowed', `The document host ${url.protocol === 'https:' || url.protocol === 'http:' ? `${url.protocol}//${url.host}` : `(${url.protocol})`} is not an approved document host: refused.`)
}

/**
 * Fetches a document's bytes from its signed link: only approved hosts
 * (every redirect re-checked), at most `maxRedirects` redirects, at most
 * `maxBytes`, within `timeoutMs`, and only a PDF (`%PDF-` first). No
 * credential header is sent.
 */
export async function fetchDocumentPdf(link: string, policy: DocumentFetchPolicy): Promise<Buffer> {
  const maxBytes = policy.maxBytes ?? DOCUMENT_MAX_BYTES
  const maxRedirects = policy.maxRedirects ?? DOCUMENT_MAX_REDIRECTS
  const fetchImpl = policy.fetch ?? globalThis.fetch
  const signal = AbortSignal.timeout(policy.timeoutMs)
  let url = checkDocumentLink(link, policy)

  for (let redirects = 0; ; redirects++) {
    let response: Response
    try {
      response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal, headers: { accept: 'application/pdf' } })
    }
    catch (error) {
      const name = (error as { name?: string })?.name
      if (name === 'TimeoutError' || name === 'AbortError')
        throw new BoxtalDocumentError('timeout', `The document host ${url.host} did not answer in time.`)
      throw new BoxtalDocumentError('network', `The document host ${url.host} could not be reached.`)
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location)
        throw new BoxtalDocumentError('http_status', `The document host ${url.host} answered a redirect without a location.`, response.status)
      if (redirects >= maxRedirects)
        throw new BoxtalDocumentError('too_many_redirects', `The document link redirected more than ${maxRedirects} times: refused.`)
      // Node's own URL error carries its input, the signed location: never let it out.
      let next: URL
      try {
        next = new URL(location, url)
      }
      catch {
        throw new BoxtalDocumentError('invalid_link', `The document host ${url.host} redirected to a location that is not a URL: refused.`)
      }
      url = checkDocumentLink(next, policy)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new BoxtalDocumentError('http_status', `The document host ${url.host} answered ${response.status}.`, response.status)
    }

    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new BoxtalDocumentError('too_large', `The document is larger than ${maxBytes} bytes: refused.`)
    }
    const bytes = await readCapped(response, maxBytes, url.host)
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-')
      throw new BoxtalDocumentError('not_pdf', 'The document Boxtal\'s link served is not a PDF.')
    return bytes
  }
}

async function readCapped(response: Response, maxBytes: number, host: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  try {
    if (!response.body)
      return Buffer.alloc(0)
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new BoxtalDocumentError('too_large', `The document is larger than ${maxBytes} bytes: refused.`)
      }
      chunks.push(Buffer.from(value))
    }
  }
  catch (error) {
    if (error instanceof BoxtalDocumentError)
      throw error
    const name = (error as { name?: string })?.name
    if (name === 'TimeoutError' || name === 'AbortError')
      throw new BoxtalDocumentError('timeout', `The document host ${host} did not send the document in time.`)
    throw new BoxtalDocumentError('network', `The connection to the document host ${host} broke.`)
  }
  return Buffer.concat(chunks)
}
