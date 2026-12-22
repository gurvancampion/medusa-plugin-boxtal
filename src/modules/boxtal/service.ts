import type { BoxtalOffer, BoxtalReader, DocumentFetchPolicy, ValidatedBoxtalOptions, ValidatedBoxtalPluginOptions } from '../../boxtal'
import { BoxtalActionError, BoxtalClient, BoxtalPickupPoints, readerOf, validateBoxtalPluginOptions } from '../../boxtal'

/** Medusa's logger, when the container has one: Medusa's container throws for a name it does not hold. */
function loggerOf(container: Record<string, unknown>): { warn: (message: string) => void } | undefined {
  try {
    return container.logger as { warn: (message: string) => void } | undefined
  }
  catch {
    return undefined
  }
}

/** The refusal of every label action, the webhook and the client while Boxtal is switched off. */
export function boxtalDisabledError(): BoxtalActionError {
  return new BoxtalActionError(
    'boxtal_disabled',
    'Boxtal is switched off for this shop: its labels are shown here as they were, but nothing can be bought, cancelled, fetched or downloaded until it is switched on again.',
    409,
  )
}

/**
 * The plugin's module, with no data model. Medusa registers it from the
 * plugin's options (the same object the provider gets): routes, workflows and
 * jobs resolve it as `boxtal` for the checked options, the catalogue and a
 * client, which they cannot get from the provider inside the Fulfillment
 * Module.
 *
 * With `enabled: false` it holds the settings and no client: `enabled()` is
 * false, and `client()`, `reader()`, `pickupPoints()`, `documentPolicy()`,
 * `webhookSecret()` and `enabledOptions()` throw `boxtal_disabled`.
 */
export default class BoxtalModuleService {
  readonly #options: ValidatedBoxtalPluginOptions
  readonly #client?: BoxtalClient
  readonly #reader?: BoxtalReader
  readonly #pickupPoints?: BoxtalPickupPoints

  constructor(container: Record<string, unknown>, options: Record<string, unknown>) {
    this.#options = validateBoxtalPluginOptions(options)
    if (this.#options.enabled) {
      this.#client = new BoxtalClient({ ...this.#options, timeoutMs: this.#options.requestTimeoutMs })
      this.#reader = readerOf(this.#client)
      const client = this.#client
      const logger = loggerOf(container)
      this.#pickupPoints = new BoxtalPickupPoints(
        { searchParcelPoints: query => client.searchParcelPoints(query) },
        this.#options.pickupPoints,
        logger ? { logger } : {},
      )
    }
  }

  /** Whether Boxtal is switched on. Off, the plugin only withholds and shows what it wrote before. */
  enabled(): boolean {
    return this.#options.enabled
  }

  /** The checked options, defaults applied (no credential when Boxtal is off). */
  options(): ValidatedBoxtalPluginOptions {
    return structuredClone(this.#options)
  }

  /** The checked options of Boxtal switched on; throws `boxtal_disabled` when it is off. */
  enabledOptions(): ValidatedBoxtalOptions {
    if (!this.#options.enabled)
      throw boxtalDisabledError()
    return structuredClone(this.#options)
  }

  /** The offers the shop may sell. */
  catalogue(): BoxtalOffer[] {
    return this.#options.catalogue.map(offer => ({ ...offer }))
  }

  offer(code: string): BoxtalOffer | undefined {
    return this.catalogue().find(offer => offer.code === code)
  }

  /** The client for Boxtal's API, at the checked address, with the `requestTimeoutMs` time limit. */
  client(): BoxtalClient {
    if (!this.#client)
      throw boxtalDisabledError()
    return this.#client
  }

  /**
   * The read-only client: order, documents and tracking. What "fetch again",
   * the scheduled job and the webhook's read-backs use, so that none of them
   * can buy or cancel a label.
   */
  reader(): BoxtalReader {
    if (!this.#reader)
      throw boxtalDisabledError()
    return this.#reader
  }

  /**
   * The pickup-point search of this process: the Store API route's searches
   * (cached, throttled per cart and for the shop, waiting after Boxtal's 429
   * and 5xx) and the check of a chosen point before its label is bought
   * (`find`, never from the cache, whatever the visitors' searches used up). It
   * can only search points.
   */
  pickupPoints(): BoxtalPickupPoints {
    if (!this.#pickupPoints)
      throw boxtalDisabledError()
    return this.#pickupPoints
  }

  /**
   * Where the label PDF may be fetched from: HTTPS to `documentHosts`, or,
   * when the API itself is the loopback stand-in, that stand-in's origin alone.
   */
  documentPolicy(): DocumentFetchPolicy {
    const options = this.enabledOptions()
    return {
      allowedHosts: [...options.documentHosts],
      // `apiUrl` is a checked origin; plain http is only ever loopback.
      ...(new URL(options.apiUrl).protocol === 'http:' ? { onlyOrigin: options.apiUrl } : {}),
      timeoutMs: options.requestTimeoutMs,
    }
  }

  /** The webhook secret, for the signature check of `POST /hooks/boxtal`. */
  webhookSecret(): string {
    return this.enabledOptions().webhookSecret
  }

  apiUrl(): string {
    return this.enabledOptions().apiUrl
  }
}
