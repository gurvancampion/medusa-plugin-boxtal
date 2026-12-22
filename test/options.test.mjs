// The plugin's option checks, on the built output (`pnpm build` first).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { BoxtalOptionsError, DEFAULT_CATALOGUE, validateBoxtalOptions, validateBoxtalPluginOptions } = require('../.medusa/server/src/boxtal/index.js')
const { default: BoxtalModuleService } = require('../.medusa/server/src/modules/boxtal/service.js')

const VALID = {
  accessKey: 'made-up-access-key',
  secretKey: 'made-up-secret-key',
  webhookSecret: 'made-up-webhook-secret',
  apiUrl: 'http://127.0.0.1:4010',
}
const SECRETS = [VALID.accessKey, VALID.secretKey, VALID.webhookSecret]

function refusal(options) {
  try {
    validateBoxtalOptions(options)
  }
  catch (error) {
    assert.ok(error instanceof BoxtalOptionsError)
    for (const secret of SECRETS)
      assert.ok(!error.message.includes(secret), 'the message prints a secret')
    return error
  }
  assert.fail('the options were accepted')
}

describe('validateBoxtalOptions', () => {
  it('accepts the stand-in on loopback and applies the defaults', () => {
    const options = validateBoxtalOptions({ ...VALID, apiUrl: 'http://localhost:4010/' })

    assert.equal(options.apiUrl, 'http://localhost:4010')
    assert.equal(options.allowProduction, false)
    assert.deepEqual(options.catalogue, DEFAULT_CATALOGUE)
  })

  it('accepts Boxtal\'s test host', () => {
    assert.equal(validateBoxtalOptions({ ...VALID, apiUrl: 'https://api.boxtal.build' }).apiUrl, 'https://api.boxtal.build')
  })

  for (const name of [
    'accessKey',
    'secretKey',
    'webhookSecret',
    'apiUrl',
  ]) {
    it(`names ${name} when it is missing`, () => {
      const error = refusal({ ...VALID, [name]: ' ' })
      assert.equal(error.option, name)
      assert.equal(error.reason, 'missing')
      assert.match(error.message, new RegExp(`option ${name} is missing`))
    })
  }

  it('refuses Boxtal\'s production host without allowProduction, and accepts it with', () => {
    const error = refusal({ ...VALID, apiUrl: 'https://api.boxtal.com' })
    assert.equal(error.reason, 'production_not_allowed')

    assert.equal(validateBoxtalOptions({ ...VALID, apiUrl: 'https://api.boxtal.com', allowProduction: true }).apiUrl, 'https://api.boxtal.com')
  })

  for (const apiUrl of [
    'https://example.com',
    'http://api.boxtal.build',
    'http://192.168.1.10:4010',
    'https://api.boxtal.build/shipping',
    'not a url',
  ]) {
    it(`refuses ${apiUrl}`, () => {
      const error = refusal({ ...VALID, apiUrl })
      assert.equal(error.option, 'apiUrl')
      assert.equal(error.reason, 'invalid')
    })
  }

  it('refuses a catalogue with a pickup offer and no network, naming the offer', () => {
    const error = refusal({
      ...VALID,
      catalogue: [
        {
          code: 'X-Pickup',
          deliveryType: 'pickup_point',
          carrier: 'X',
          service: 'X',
        },
      ],
    })
    assert.equal(error.option, 'catalogue')
    assert.match(error.message, /X-Pickup/)
  })

  it('refuses a catalogue that repeats a code or has an unknown delivery type', () => {
    const offer = {
      code: 'X-Home',
      deliveryType: 'home',
      carrier: 'X',
      service: 'X',
    }
    assert.match(refusal({
      ...VALID,
      catalogue: [offer, offer],
    }).message, /repeats/)
    assert.match(refusal({
      ...VALID,
      catalogue: [
        { ...offer, deliveryType: 'drone' },
      ],
    }).message, /deliveryType/)
  })

  it('takes a replacement catalogue', () => {
    const catalogue = [
      {
        code: 'X-Home',
        deliveryType: 'home',
        carrier: 'X',
        service: 'X',
      },
    ]
    assert.deepEqual(validateBoxtalOptions({ ...VALID, catalogue }).catalogue, catalogue)
  })
})

describe('the label options', () => {
  it('defaults to grams, centimetres, a 15 s request limit, no default parcel and a captured payment', () => {
    const options = validateBoxtalOptions(VALID)
    assert.equal(options.weightUnit, 'g')
    assert.equal(options.dimensionUnit, 'cm')
    assert.equal(options.requestTimeoutMs, 15000)
    assert.equal(options.lockTimeoutSeconds, 25)
    assert.equal(options.defaultParcel, undefined)
    assert.equal(options.packageContent, undefined)
    assert.equal(options.labelType, undefined)
    assert.equal(options.requireCapturedPayment, true)
  })

  it('takes units, a default parcel, the package content and the label format', () => {
    const options = validateBoxtalOptions({
      ...VALID,
      weightUnit: 'kg',
      dimensionUnit: 'mm',
      defaultParcel: {
        weightKg: 1.2,
        lengthCm: 40,
        widthCm: 30,
        heightCm: 10,
      },
      packageContent: { id: 'content:v1:10150', description: ' Books ' },
      labelType: 'PDF_10x15',
      requestTimeoutMs: 1500,
    })
    assert.deepEqual(options.defaultParcel, {
      weightKg: 1.2,
      lengthCm: 40,
      widthCm: 30,
      heightCm: 10,
    })
    assert.deepEqual(options.packageContent, { id: 'content:v1:10150', description: 'Books' })
    assert.equal(options.lockTimeoutSeconds, 12)
  })

  for (const [option, value] of [
    ['weightUnit', 'stone'],
    ['dimensionUnit', 'ft'],
    ['labelType', 'ZPL'],
    [
      'defaultParcel',
      {
        weightKg: 1,
        lengthCm: 40,
        widthCm: 0,
        heightCm: 10,
      },
    ],
    [
      'packageContent',
      { id: '', description: 'x' },
    ],
    ['requestTimeoutMs', 10],
    ['requireCapturedPayment', 'yes'],
  ]) {
    it(`refuses ${option} ${JSON.stringify(value)}`, () => {
      const error = refusal({ ...VALID, [option]: value })
      assert.equal(error.option, option)
      assert.equal(error.reason, 'invalid')
    })
  }

  it('takes offer limits in a catalogue entry and refuses a limit that is not a positive number', () => {
    const offer = {
      code: 'X-Home',
      deliveryType: 'home',
      carrier: 'X',
      service: 'X',
      limits: { maxWeightKg: 30, maxSumOfSidesCm: 150 },
    }
    assert.deepEqual(validateBoxtalOptions({
      ...VALID,
      catalogue: [offer],
    }).catalogue[0].limits, { maxWeightKg: 30, maxSumOfSidesCm: 150 })
    assert.match(refusal({
      ...VALID,
      catalogue: [
        {
          ...offer,
          limits: { maxWeightKg: -1 },
        },
      ],
    }).message, /maxWeightKg/)
  })
})

describe('the default catalogue', () => {
  it('has home and pickup offers, each pickup offer with its network', () => {
    assert.ok(DEFAULT_CATALOGUE.some(offer => offer.deliveryType === 'home'))
    assert.ok(DEFAULT_CATALOGUE.some(offer => offer.deliveryType === 'pickup_point'))
    for (const offer of DEFAULT_CATALOGUE)
      assert.equal(typeof offer.network === 'string', offer.deliveryType === 'pickup_point', offer.code)
  })
})

describe('the enabled option', () => {
  it('switched off needs no credential, applies the defaults and still checks the other options', () => {
    const options = validateBoxtalPluginOptions({ enabled: false })

    assert.equal(options.enabled, false)
    assert.deepEqual(options.catalogue, DEFAULT_CATALOGUE)
    assert.equal(options.requestTimeoutMs, 15000)
    assert.ok(!('accessKey' in options) && !('apiUrl' in options))
    assert.throws(() => validateBoxtalPluginOptions({ enabled: false, requestTimeoutMs: 5 }), error => error instanceof BoxtalOptionsError && error.option === 'requestTimeoutMs')
  })

  it('defaults to on, which needs every credential', () => {
    assert.equal(validateBoxtalPluginOptions(VALID).enabled, true)
    assert.equal(validateBoxtalPluginOptions({ ...VALID, enabled: true }).enabled, true)
    assert.equal(refusal({ ...VALID, enabled: true, secretKey: '' }).option, 'secretKey')
  })

  it('refuses a switch that is not a boolean', () => {
    assert.throws(() => validateBoxtalPluginOptions({ enabled: 'false' }), error => error instanceof BoxtalOptionsError && error.option === 'enabled')
  })

  it('is refused by the provider\'s check: the provider is registered only when on', () => {
    const error = refusal({ enabled: false })
    assert.equal(error.option, 'enabled')
    assert.match(error.message, /registered only when Boxtal is enabled/)
  })

  it('switched off, the module builds no client and refuses every call to Boxtal', () => {
    const module = new BoxtalModuleService({}, { enabled: false })

    assert.equal(module.enabled(), false)
    assert.deepEqual(module.catalogue(), DEFAULT_CATALOGUE)
    for (const call of [
      () => module.client(),
      () => module.reader(),
      () => module.webhookSecret(),
      () => module.documentPolicy(),
      () => module.enabledOptions(),
    ])
      assert.throws(call, error => error.code === 'boxtal_disabled' && error.status === 409)
    assert.equal(new BoxtalModuleService({}, VALID).enabled(), true)
  })
})
