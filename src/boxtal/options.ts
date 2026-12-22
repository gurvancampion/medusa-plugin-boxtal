import type { BoxtalOffer } from './catalogue'
import type { BoxtalLiveRatesOptions, ValidatedLiveRates } from './live-rates'
import type { BoxtalPickupPointsOptions, ValidatedPickupPointsOptions } from './pickup-points'
import { DEFAULT_CATALOGUE, validateCatalogue } from './catalogue'
import { DEFAULT_DOCUMENT_HOSTS } from './documents'
import { BoxtalQuoteProductionError, validateLiveRates } from './live-rates'
import { validatePickupPointsOptions } from './pickup-points'

/** Boxtal's two hosts. The test host bills nothing; the production one does. */
export const BOXTAL_TEST_HOST = 'https://api.boxtal.build'
export const BOXTAL_PRODUCTION_HOST = 'https://api.boxtal.com'

/** The unit of Medusa's variant `weight`, which Medusa leaves undefined. */
export type BoxtalWeightUnit = 'g' | 'kg' | 'lb' | 'oz'
/** The unit of Medusa's variant `length`, `width` and `height`, which Medusa leaves undefined. */
export type BoxtalDimensionUnit = 'mm' | 'cm' | 'm' | 'in'
export type BoxtalLabelType = 'PDF_A4' | 'PDF_10x15'

/** A packed parcel, in Boxtal's units. */
export interface BoxtalParcel {
  weightKg: number
  lengthCm: number
  widthCm: number
  heightCm: number
}

/** What a parcel holds, as Boxtal's `content`: a content category id (`GET /content-category`) and a free description. */
export interface BoxtalPackageContent {
  id: string
  description: string
}

export const WEIGHT_UNITS: readonly BoxtalWeightUnit[] = ['g', 'kg', 'lb', 'oz']
export const DIMENSION_UNITS: readonly BoxtalDimensionUnit[] = ['mm', 'cm', 'm', 'in']
export const LABEL_TYPES: readonly BoxtalLabelType[] = ['PDF_A4', 'PDF_10x15']

/** Default time limit of one request to Boxtal. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

/**
 * The options of the plugin, its module and its fulfilment provider: the host
 * passes the same object to all three. The plugin is always registered;
 * `enabled: false` switches Boxtal off (see `BoxtalDisabledOptions`) and then
 * the provider is not registered.
 */
export type BoxtalOptions = BoxtalEnabledOptions | BoxtalDisabledOptions

/**
 * Boxtal switched off: the plugin stays loaded, so that the data it wrote is
 * still withheld from the Store API and shown read-only in the admin, but
 * nothing calls Boxtal, no Boxtal option is offered and every label action is
 * refused. Needs no credential. Register the provider only when enabled.
 */
export type BoxtalDisabledOptions = { enabled: false } & BoxtalSettings

/** Boxtal switched on (the default): every credential is required. */
export type BoxtalEnabledOptions = {
  /** Default true. */
  enabled?: true
  /** The API v3 application's access key. */
  accessKey: string
  /** The API v3 application's secret key. */
  secretKey: string
  /** The secret of the webhook subscriptions, for the signature check. */
  webhookSecret: string
  /**
   * Where Boxtal's API is: a loopback `http` URL (the stand-in this package
   * ships), Boxtal's test host, or Boxtal's production host when
   * `allowProduction` is true. Anything else is refused.
   */
  apiUrl: string
  /** Opt-in for Boxtal's production hosts, of API v3 (`apiUrl`) and API v1 (`liveRates.apiUrl`). Default false. */
  allowProduction?: boolean
} & BoxtalSettings

/** The options that are not about reaching Boxtal: the same whether Boxtal is on or off. */
export type BoxtalSettings = {
  /** The offers the shop may sell. Default: `DEFAULT_CATALOGUE`. */
  catalogue?: BoxtalOffer[]
  /**
   * Time limit of one request to Boxtal, in milliseconds. Default 15000. A
   * label purchase that gets no answer in time is never sent again: its
   * outcome becomes `unknown`.
   */
  requestTimeoutMs?: number
  /**
   * How long a label action waits for another one on the same order, in
   * seconds. Default: the request time limit plus 10 s.
   */
  lockTimeoutSeconds?: number
  /** Unit of the variants' `weight`. Default `g`. */
  weightUnit?: BoxtalWeightUnit
  /** Unit of the variants' `length`, `width` and `height`. Default `cm`. */
  dimensionUnit?: BoxtalDimensionUnit
  /**
   * The packed parcel used when the variant has no weight (its weight) or not
   * all three dimensions (its dimensions). None by default: such a purchase
   * is refused.
   */
  defaultParcel?: BoxtalParcel
  /**
   * The parcel's content, sent with every label purchase. Required to buy a
   * label; a purchase without it is refused with a message naming it.
   */
  packageContent?: BoxtalPackageContent
  /** The label format. Default: none sent, so Boxtal uses the account's preference. */
  labelType?: BoxtalLabelType
  /**
   * True (default): a label is bought only for an order whose payment is
   * captured. False: an authorized payment is enough.
   */
  requireCapturedPayment?: boolean
  /**
   * The hosts the label PDF may be fetched from, over HTTPS only (a redirect
   * elsewhere is refused). Host names, `*.example.com` for any subdomain.
   * Default: `DEFAULT_DOCUMENT_HOSTS` (`document.boxtal.com`,
   * `document.boxtal.build`). Plain HTTP is accepted for a loopback host
   * only when `apiUrl` is the loopback stand-in.
   */
  documentHosts?: string[]
  /**
   * True (default): the plugin registers its handlers on the three Medusa
   * workflow hooks it needs (`registerBoxtalHooks`). False: the host
   * registers its own handlers on them and calls the plugin's exported ones
   * inside (Medusa takes one handler per hook).
   */
  registerHooks?: boolean
  /**
   * Live checkout prices from Boxtal's API v1 quotation, for shipping options
   * with `price_type: calculated` (see `BoxtalLiveRatesOptions`). Without its
   * keys, every calculated price is the option's fallback.
   */
  liveRates?: BoxtalLiveRatesOptions
  /**
   * The pickup-point search of the Store API route and the checks of a
   * chosen point (see `BoxtalPickupPointsOptions`): cache, throttles,
   * back-off, number of points answered.
   */
  pickupPoints?: BoxtalPickupPointsOptions
}

/** The settings once checked, with their defaults applied. */
export interface ValidatedBoxtalSettings {
  catalogue: BoxtalOffer[]
  requestTimeoutMs: number
  lockTimeoutSeconds: number
  weightUnit: BoxtalWeightUnit
  dimensionUnit: BoxtalDimensionUnit
  defaultParcel?: BoxtalParcel
  packageContent?: BoxtalPackageContent
  labelType?: BoxtalLabelType
  requireCapturedPayment: boolean
  documentHosts: string[]
  registerHooks: boolean
  liveRates: ValidatedLiveRates
  pickupPoints: ValidatedPickupPointsOptions
}

/** The options of a plugin with Boxtal on, once checked: what the provider, the client and the label actions need. */
export interface ValidatedBoxtalOptions extends ValidatedBoxtalSettings {
  enabled: true
  accessKey: string
  secretKey: string
  webhookSecret: string
  /** Origin of the API, with no trailing slash. */
  apiUrl: string
  allowProduction: boolean
}

/** The options of a plugin with Boxtal off, once checked: the settings, no credential. */
export interface ValidatedDisabledBoxtalOptions extends ValidatedBoxtalSettings {
  enabled: false
}

export type ValidatedBoxtalPluginOptions = ValidatedBoxtalOptions | ValidatedDisabledBoxtalOptions

/** Every option name, of either shape. */
export type BoxtalOptionName = keyof BoxtalEnabledOptions | 'enabled'

const PREFIX = 'medusa-plugin-boxtal'

/**
 * Why the options were refused. `option` names the option at fault and
 * `reason` says what is wrong with it, so a host can word its own message
 * (naming its environment variable, for example). Never holds a value.
 */
export class BoxtalOptionsError extends Error {
  constructor(
    readonly option: BoxtalOptionName,
    readonly reason: 'missing' | 'invalid' | 'production_not_allowed',
    message: string,
  ) {
    super(`${PREFIX}: ${message}`)
    this.name = 'BoxtalOptionsError'
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Checks the plugin's options, Boxtal on or off, and returns them with their
 * defaults, or throws a message that names the option at fault and never
 * prints a value. `enabled: false` needs no credential; its other options are
 * checked as when on.
 */
export function validateBoxtalPluginOptions(input: unknown): ValidatedBoxtalPluginOptions {
  const options = (input ?? {}) as Partial<Record<BoxtalOptionName, unknown>>
  const enabled = options.enabled ?? true
  if (typeof enabled !== 'boolean')
    throw new BoxtalOptionsError('enabled', 'invalid', 'the option enabled must be true or false.')
  const allowProduction = options.allowProduction ?? false
  if (typeof allowProduction !== 'boolean')
    throw new BoxtalOptionsError('allowProduction', 'invalid', 'the option allowProduction must be true or false.')
  if (!enabled)
    return { enabled: false, ...validateSettings(options, allowProduction) }

  const text = (name: 'accessKey' | 'secretKey' | 'webhookSecret' | 'apiUrl'): string => {
    const value = options[name]
    if (typeof value !== 'string' || !value.trim())
      throw new BoxtalOptionsError(name, 'missing', `the option ${name} is missing.`)
    return value.trim()
  }

  const accessKey = text('accessKey')
  const secretKey = text('secretKey')
  const webhookSecret = text('webhookSecret')
  const apiUrl = checkApiUrl(text('apiUrl'), allowProduction)

  return { enabled: true, accessKey, secretKey, webhookSecret, apiUrl, allowProduction, ...validateSettings(options, allowProduction) }
}

/**
 * Checks the options of Boxtal switched on, as the fulfilment provider and
 * the client need them. `enabled: false` is refused: the provider is
 * registered only when Boxtal is on.
 */
export function validateBoxtalOptions(input: unknown): ValidatedBoxtalOptions {
  const options = validateBoxtalPluginOptions(input)
  if (!options.enabled)
    throw new BoxtalOptionsError('enabled', 'invalid', 'the Boxtal fulfilment provider is registered only when Boxtal is enabled: leave it out of the Fulfillment Module\'s providers when the option enabled is false.')
  return options
}

function validateSettings(options: Partial<Record<BoxtalOptionName, unknown>>, allowProduction: boolean): ValidatedBoxtalSettings {
  let catalogue: BoxtalOffer[]
  try {
    catalogue = validateCatalogue(options.catalogue ?? DEFAULT_CATALOGUE)
  }
  catch (error) {
    throw new BoxtalOptionsError('catalogue', 'invalid', `the option catalogue is wrong: ${(error as Error).message}.`)
  }

  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  if (typeof requestTimeoutMs !== 'number' || !Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 120_000)
    throw new BoxtalOptionsError('requestTimeoutMs', 'invalid', 'the option requestTimeoutMs must be a whole number of milliseconds between 100 and 120000.')
  const lockTimeoutSeconds = options.lockTimeoutSeconds ?? Math.ceil(requestTimeoutMs / 1000) + 10
  if (typeof lockTimeoutSeconds !== 'number' || !Number.isFinite(lockTimeoutSeconds) || lockTimeoutSeconds < 1 || lockTimeoutSeconds > 600)
    throw new BoxtalOptionsError('lockTimeoutSeconds', 'invalid', 'the option lockTimeoutSeconds must be a number of seconds between 1 and 600.')

  const weightUnit = oneOf('weightUnit', options.weightUnit ?? 'g', WEIGHT_UNITS)
  const dimensionUnit = oneOf('dimensionUnit', options.dimensionUnit ?? 'cm', DIMENSION_UNITS)
  const labelType = options.labelType === undefined ? undefined : oneOf('labelType', options.labelType, LABEL_TYPES)

  let defaultParcel: BoxtalParcel | undefined
  if (options.defaultParcel !== undefined) {
    const parcel = (options.defaultParcel ?? {}) as Record<string, unknown>
    for (const field of ['weightKg', 'lengthCm', 'widthCm', 'heightCm'] as const) {
      const value = parcel[field]
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
        throw new BoxtalOptionsError('defaultParcel', 'invalid', `the option defaultParcel needs a positive number ${field}.`)
    }
    defaultParcel = {
      weightKg: parcel.weightKg as number,
      lengthCm: parcel.lengthCm as number,
      widthCm: parcel.widthCm as number,
      heightCm: parcel.heightCm as number,
    }
  }

  let packageContent: BoxtalPackageContent | undefined
  if (options.packageContent !== undefined) {
    const content = (options.packageContent ?? {}) as Record<string, unknown>
    for (const field of ['id', 'description'] as const) {
      if (typeof content[field] !== 'string' || !(content[field] as string).trim())
        throw new BoxtalOptionsError('packageContent', 'invalid', `the option packageContent needs a non-empty ${field}.`)
    }
    packageContent = { id: (content.id as string).trim(), description: (content.description as string).trim() }
  }

  const requireCapturedPayment = options.requireCapturedPayment ?? true
  if (typeof requireCapturedPayment !== 'boolean')
    throw new BoxtalOptionsError('requireCapturedPayment', 'invalid', 'the option requireCapturedPayment must be true or false.')

  const hosts = options.documentHosts ?? DEFAULT_DOCUMENT_HOSTS
  if (!Array.isArray(hosts) || !hosts.length || hosts.some(host => typeof host !== 'string' || !/^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host.trim())))
    throw new BoxtalOptionsError('documentHosts', 'invalid', 'the option documentHosts must be a non-empty list of host names (such as document.boxtal.com, or *.example.com for its subdomains), with no scheme, port or path.')
  const documentHosts = (hosts as string[]).map(host => host.trim().toLowerCase())

  const registerHooks = options.registerHooks ?? true
  if (typeof registerHooks !== 'boolean')
    throw new BoxtalOptionsError('registerHooks', 'invalid', 'the option registerHooks must be true or false.')

  let liveRates: ValidatedLiveRates
  try {
    liveRates = validateLiveRates(options.liveRates, { allowProduction })
  }
  catch (error) {
    throw new BoxtalOptionsError('liveRates', error instanceof BoxtalQuoteProductionError ? 'production_not_allowed' : 'invalid', `the option ${(error as Error).message}.`)
  }

  let pickupPoints: ValidatedPickupPointsOptions
  try {
    pickupPoints = validatePickupPointsOptions(options.pickupPoints)
  }
  catch (error) {
    throw new BoxtalOptionsError('pickupPoints', 'invalid', `the option ${(error as Error).message}.`)
  }

  return {
    catalogue,
    requestTimeoutMs,
    lockTimeoutSeconds,
    weightUnit,
    dimensionUnit,
    ...(defaultParcel ? { defaultParcel } : {}),
    ...(packageContent ? { packageContent } : {}),
    ...(labelType ? { labelType } : {}),
    requireCapturedPayment,
    documentHosts,
    registerHooks,
    liveRates,
    pickupPoints,
  }
}

function oneOf<T extends string>(option: BoxtalOptionName, value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T))
    throw new BoxtalOptionsError(option, 'invalid', `the option ${option} must be one of ${allowed.join(', ')}.`)
  return value as T
}

/**
 * The API address, as an origin: loopback `http` (the stand-in), Boxtal's
 * test host, or its production host with the opt-in. The message never
 * repeats the address, which may hold credentials.
 */
function checkApiUrl(value: string, allowProduction: boolean): string {
  let url: URL
  try {
    url = new URL(value)
  }
  catch {
    throw new BoxtalOptionsError('apiUrl', 'invalid', 'the option apiUrl is not a URL.')
  }
  if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash)
    throw new BoxtalOptionsError('apiUrl', 'invalid', 'the option apiUrl must be an origin only (scheme, host and port), with no credentials, path or query.')

  const origin = url.origin
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
    return origin
  if (origin === BOXTAL_TEST_HOST)
    return origin
  if (origin === BOXTAL_PRODUCTION_HOST) {
    if (!allowProduction)
      throw new BoxtalOptionsError('apiUrl', 'production_not_allowed', 'the option apiUrl points at Boxtal\'s production host, which is refused unless the option allowProduction is true.')
    return origin
  }
  throw new BoxtalOptionsError('apiUrl', 'invalid', `the option apiUrl must be a loopback http URL (the stand-in), ${BOXTAL_TEST_HOST}, or ${BOXTAL_PRODUCTION_HOST} with allowProduction.`)
}
