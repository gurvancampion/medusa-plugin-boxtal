import type {
  CreateShippingOrderRequest,
  PackageTrackingListResponse,
  ParcelPointByShippingOfferQuery,
  ParcelPointSearchResponse,
  ShippingDocumentListResponse,
  ShippingOrderResponse,
} from './types'
import { transportKind } from './transport'

/** A Boxtal answer outside 2xx. Carries the status and the parsed body, never the credentials. */
export class BoxtalApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`Boxtal answered ${status} to ${method} ${path}.`)
    this.name = 'BoxtalApiError'
  }
}

/**
 * A request that got no HTTP answer. `kind` says what is known of it:
 * `not_sent` when the connection was never opened (refused, unknown host), so
 * Boxtal cannot have received it; `timeout` when no answer came in time;
 * `connection_lost` when the connection broke. Only `not_sent` proves that
 * nothing happened at Boxtal.
 */
export class BoxtalTransportError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly kind: 'not_sent' | 'timeout' | 'connection_lost',
  ) {
    super(kind === 'timeout'
      ? `Boxtal did not answer ${method} ${path} in time.`
      : kind === 'not_sent'
        ? `Boxtal could not be reached for ${method} ${path}: the request was not sent.`
        : `The connection to Boxtal broke during ${method} ${path}.`)
    this.name = 'BoxtalTransportError'
  }
}

export interface BoxtalClientConfig {
  /** Origin of the API, already checked (`validateBoxtalOptions`). */
  apiUrl: string
  accessKey: string
  secretKey: string
  /** Per-request time limit in milliseconds, answer body included. Default 15 s. */
  timeoutMs?: number
  /** For tests. Default: the global `fetch`. */
  fetch?: typeof fetch
}

/**
 * Boxtal's API v3 over HTTP, with Basic authentication (`accessKey:secretKey`,
 * base64). One request per call: no automatic retry, so that a purchase can
 * never be sent twice by the transport.
 */
export class BoxtalClient {
  readonly #config: Required<Omit<BoxtalClientConfig, 'fetch'>> & { fetch: typeof fetch }

  constructor(config: BoxtalClientConfig) {
    this.#config = { timeoutMs: 15_000, fetch: globalThis.fetch, ...config }
  }

  get apiUrl(): string {
    return this.#config.apiUrl
  }

  /**
   * Sends one request and returns the parsed JSON body (or the raw text when
   * it is not JSON). Throws `BoxtalApiError` outside 2xx and
   * `BoxtalTransportError` when no complete answer came.
   */
  async request<T>(method: string, path: string, init: { query?: Record<string, string | string[]>, body?: unknown } = {}): Promise<T> {
    const url = new URL(path, `${this.#config.apiUrl}/`)
    for (const [name, value] of Object.entries(init.query ?? {})) {
      for (const item of Array.isArray(value) ? value : [value])
        url.searchParams.append(name, item)
    }
    const credentials = Buffer.from(`${this.#config.accessKey}:${this.#config.secretKey}`).toString('base64')
    let response: Response
    let text: string
    try {
      response = await this.#config.fetch(url, {
        method,
        headers: {
          authorization: `Basic ${credentials}`,
          accept: 'application/json',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.#config.timeoutMs),
        redirect: 'error',
      })
      text = await response.text()
    }
    catch (error) {
      throw new BoxtalTransportError(method, url.pathname, transportKind(error))
    }
    let body: unknown = text
    try {
      body = text ? JSON.parse(text) : undefined
    }
    catch {
      // Not JSON: kept as text for the error.
    }
    if (!response.ok)
      throw new BoxtalApiError(method, url.pathname, response.status, body)
    return body as T
  }

  createShippingOrder(order: CreateShippingOrderRequest): Promise<ShippingOrderResponse> {
    return this.request('POST', '/shipping/v3.1/shipping-order', { body: order })
  }

  getShippingOrder(id: string): Promise<ShippingOrderResponse> {
    return this.request('GET', `/shipping/v3.1/shipping-order/${encodeURIComponent(id)}`)
  }

  cancelShippingOrder(id: string): Promise<ShippingOrderResponse> {
    return this.request('DELETE', `/shipping/v3.1/shipping-order/${encodeURIComponent(id)}`)
  }

  getShippingDocuments(id: string): Promise<ShippingDocumentListResponse> {
    return this.request('GET', `/shipping/v3.1/shipping-order/${encodeURIComponent(id)}/shipping-document`)
  }

  getTracking(id: string): Promise<PackageTrackingListResponse> {
    return this.request('GET', `/shipping/v3.1/shipping-order/${encodeURIComponent(id)}/tracking`)
  }

  /** The pickup points near a place for one offer (`GET /shipping/v3.2/parcel-point-by-shipping-offer`). Reads only. */
  searchParcelPoints(query: ParcelPointByShippingOfferQuery): Promise<ParcelPointSearchResponse> {
    const params: Record<string, string> = {}
    for (const [name, value] of Object.entries(query)) {
      if (typeof value === 'string' && value)
        params[name] = value
    }
    return this.request('GET', '/shipping/v3.2/parcel-point-by-shipping-offer', { query: params })
  }
}

/**
 * The read-only part of Boxtal's API: what "fetch again", the scheduled job
 * and the webhook's read-backs are given. It has no method that buys or
 * cancels a label, so none of them can.
 */
export interface BoxtalReader {
  getShippingOrder: (id: string) => Promise<ShippingOrderResponse>
  getShippingDocuments: (id: string) => Promise<ShippingDocumentListResponse>
  getTracking: (id: string) => Promise<PackageTrackingListResponse>
}

/** What the pickup-point search needs of the client: one read, nothing that buys or cancels. */
export interface BoxtalParcelPointReader {
  searchParcelPoints: (query: ParcelPointByShippingOfferQuery) => Promise<ParcelPointSearchResponse>
}

/** A reader over the client: only its three read methods, nothing else reachable. */
export function readerOf(client: BoxtalClient): BoxtalReader {
  return Object.freeze({
    getShippingOrder: (id: string) => client.getShippingOrder(id),
    getShippingDocuments: (id: string) => client.getShippingDocuments(id),
    getTracking: (id: string) => client.getTracking(id),
  })
}
