// The label purchase's request and the reading of Boxtal's answers, on the
// built output (`pnpm build` first). Pure: no Medusa, no network.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const {
  BoxtalActionError,
  BoxtalApiError,
  BoxtalTransportError,
  buildParcel,
  buildShippingOrderRequest,
  classifyPurchaseFailure,
  readShippingOrder,
  requestFingerprint,
} = require('../.medusa/server/src/boxtal/index.js')

const HOME = {
  code: 'MONR-DomicileFrance',
  deliveryType: 'home',
  carrier: 'Mondial Relay',
  service: 'Domicile',
}
const UNITS = { weightUnit: 'g', dimensionUnit: 'cm' }
const PARTY = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.com',
  phone: '06 12 34 56 78',
  address1: '1 rue Imaginaire',
  address2: 'Bâtiment B',
  city: 'Paris',
  postalCode: '75001',
  countryCode: 'fr',
}
const INPUT = {
  offer: HOME,
  fulfillmentId: 'ful_1',
  sender: { ...PARTY, company: 'Shop' },
  recipient: PARTY,
  item: {
    weight: 800,
    length: 25,
    width: 35,
    height: 4,
  },
  declaredValue: { amount: 45, currencyCode: 'eur' },
  options: {
    ...UNITS,
    packageContent: { id: 'content:v1:10150', description: 'Clothes' },
    labelType: 'PDF_10x15',
  },
}

function refusalCode(run) {
  try {
    run()
  }
  catch (error) {
    assert.ok(error instanceof BoxtalActionError, error.message)
    return error.code
  }
  assert.fail('not refused')
}

describe('buildParcel', () => {
  it('converts the shop\'s units to kilograms and whole centimetres, longest side first', () => {
    assert.deepEqual(buildParcel({
      weight: 1234.5678,
      length: 10.2,
      width: 30,
      height: 20,
    }, HOME, UNITS), {
      weightKg: 1.235,
      lengthCm: 30,
      widthCm: 20,
      heightCm: 11,
    })
    assert.deepEqual(buildParcel({
      weight: 2,
      length: 400,
      width: 300,
      height: 50,
    }, HOME, { weightUnit: 'lb', dimensionUnit: 'mm' }), {
      weightKg: 0.907,
      lengthCm: 40,
      widthCm: 30,
      heightCm: 5,
    })
    assert.deepEqual(buildParcel({
      weight: 0.2,
      length: 1,
      width: 1,
      height: 1,
    }, HOME, { weightUnit: 'g', dimensionUnit: 'm' }), {
      weightKg: 0.001,
      lengthCm: 100,
      widthCm: 100,
      heightCm: 100,
    })
  })

  it('takes the default parcel for what the variant lacks', () => {
    const defaultParcel = {
      weightKg: 1.2,
      lengthCm: 40,
      widthCm: 30,
      heightCm: 10,
    }
    assert.deepEqual(buildParcel({}, HOME, { ...UNITS, defaultParcel }), defaultParcel)
    assert.deepEqual(buildParcel({ weight: 500, length: 20 }, HOME, { ...UNITS, defaultParcel }), { ...defaultParcel, weightKg: 0.5 })
  })

  it('refuses a parcel with no weight or no dimensions and no default parcel', () => {
    assert.equal(refusalCode(() => buildParcel({ length: 1, width: 1, height: 1 }, HOME, UNITS)), 'no_weight')
    assert.equal(refusalCode(() => buildParcel({
      weight: 0,
      length: 1,
      width: 1,
      height: 1,
    }, HOME, UNITS)), 'no_weight')
    assert.equal(refusalCode(() => buildParcel({ weight: 100, length: 1, width: 1 }, HOME, UNITS)), 'no_dimensions')
  })

  it('refuses a parcel outside the offer\'s declared limits, and none when the offer declares none', () => {
    const limited = {
      ...HOME,
      limits: { maxWeightKg: 1, maxLengthCm: 50, maxSumOfSidesCm: 100 },
    }
    assert.equal(refusalCode(() => buildParcel({
      weight: 1001,
      length: 10,
      width: 10,
      height: 10,
    }, limited, UNITS)), 'parcel_too_heavy')
    assert.equal(refusalCode(() => buildParcel({
      weight: 100,
      length: 51,
      width: 10,
      height: 10,
    }, limited, UNITS)), 'parcel_too_long')
    assert.equal(refusalCode(() => buildParcel({
      weight: 100,
      length: 50,
      width: 40,
      height: 11,
    }, limited, UNITS)), 'parcel_too_large')
    assert.ok(buildParcel({
      weight: 100,
      length: 50,
      width: 40,
      height: 10,
    }, limited, UNITS))
    assert.ok(buildParcel({
      weight: 90000,
      length: 500,
      width: 400,
      height: 300,
    }, HOME, UNITS))
  })
})

describe('buildShippingOrderRequest', () => {
  it('builds one home parcel with the fulfilment id as externalId', () => {
    assert.deepEqual(buildShippingOrderRequest(INPUT), {
      shippingOfferCode: 'MONR-DomicileFrance',
      labelType: 'PDF_10x15',
      insured: false,
      shipment: {
        externalId: 'ful_1',
        fromAddress: {
          type: 'BUSINESS',
          contact: {
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@example.com',
            phone: '0612345678',
            company: 'Shop',
          },
          location: {
            street: '1 rue Imaginaire',
            city: 'Paris',
            postalCode: '75001',
            countryIsoCode: 'FR',
          },
          additionalInformation: 'Bâtiment B',
        },
        toAddress: {
          type: 'RESIDENTIAL',
          contact: {
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@example.com',
            phone: '0612345678',
          },
          location: {
            street: '1 rue Imaginaire',
            city: 'Paris',
            postalCode: '75001',
            countryIsoCode: 'FR',
          },
          additionalInformation: 'Bâtiment B',
        },
        packages: [
          {
            type: 'PARCEL',
            weight: 0.8,
            length: 35,
            width: 25,
            height: 4,
            value: { value: 45, currency: 'EUR' },
            content: { id: 'content:v1:10150', description: 'Clothes' },
            externalId: 'ful_1',
          },
        ],
      },
    })
  })

  it('refuses what Boxtal would refuse, before anything is sent', () => {
    assert.equal(refusalCode(() => buildShippingOrderRequest({
      ...INPUT,
      recipient: { ...PARTY, phone: ' ' },
    })), 'recipient_incomplete')
    assert.equal(refusalCode(() => buildShippingOrderRequest({
      ...INPUT,
      sender: { ...PARTY, email: null },
    })), 'sender_incomplete')
    assert.equal(refusalCode(() => buildShippingOrderRequest({ ...INPUT, options: UNITS })), 'no_package_content')
    assert.equal(refusalCode(() => buildShippingOrderRequest({
      ...INPUT,
      declaredValue: { amount: 45, currencyCode: 'usd' },
    })), 'currency_not_supported')
    assert.equal(refusalCode(() => buildShippingOrderRequest({
      ...INPUT,
      offer: { ...HOME, deliveryType: 'pickup_point', network: 'MONR_NETWORK' },
    })), 'pickup_point_missing')
    assert.equal(refusalCode(() => buildShippingOrderRequest({ ...INPUT, pickupPointCode: 'MR-1' })), 'pickup_point_not_expected')
  })

  it('sends a pickup offer to the point, keeping the buyer as the recipient', () => {
    const request = buildShippingOrderRequest({
      ...INPUT,
      offer: {
        code: 'MONR-CpourToi',
        deliveryType: 'pickup_point',
        network: 'MONR_NETWORK',
        carrier: 'Mondial Relay',
        service: 'Points Relais',
      },
      pickupPointCode: ' 012345 ',
    })
    assert.equal(request.shippingOfferCode, 'MONR-CpourToi')
    assert.equal(request.shipment.pickupPointCode, '012345')
    assert.equal(request.shipment.toAddress.location.postalCode, '75001')
    assert.equal(request.shipment.toAddress.contact.email, 'ada@example.com')
    assert.equal(request.shipment.dropoffPointCode, undefined)
  })

  it('names what is missing from the address', () => {
    assert.throws(() => buildShippingOrderRequest({
      ...INPUT,
      recipient: { ...PARTY, phone: '', postalCode: '' },
    }), /The order's shipping address has no phone, postcode, which Boxtal needs/)
  })
})

describe('requestFingerprint', () => {
  it('is the same for the same request whatever the key order, and differs otherwise', () => {
    assert.equal(requestFingerprint({
      a: 1,
      b: {
        c: [1, 2],
      },
    }), requestFingerprint({
      b: {
        c: [1, 2],
      },
      a: 1,
    }))
    assert.notEqual(requestFingerprint({ a: 1 }), requestFingerprint({ a: 2 }))
    assert.match(requestFingerprint({}), /^sha256:[0-9a-f]{64}$/)
  })
})

describe('readShippingOrder', () => {
  it('reads Boxtal\'s documented answer', () => {
    assert.deepEqual(readShippingOrder({
      status: 200,
      content: {
        id: 'TESTORDER0001',
        status: 'PENDING',
        shipmentId: 1000001,
        deliveryPriceExclTax: { value: 5.5, currency: 'EUR' },
        insurancePriceExclTax: null,
        estimatedDeliveryDate: '2026-01-20',
      },
    }), {
      id: 'TESTORDER0001',
      status: 'PENDING',
      shipmentId: '1000001',
      deliveryPriceExclTax: { value: 5.5, currency: 'EUR' },
      estimatedDeliveryDate: '2026-01-20',
    })
  })

  for (const body of [
    undefined,
    'text',
    { content: null },
    {
      content: { status: 'PENDING' },
    },
    {
      content: { id: '', status: 'PENDING' },
    },
    {
      content: { id: 'X', status: 'LOST' },
    },
  ]) {
    it(`finds no shipping order in ${JSON.stringify(body)}`, () => {
      assert.equal(readShippingOrder(body), undefined)
    })
  }
})

describe('classifyPurchaseFailure', () => {
  it('rejects only on a documented refusal or a request never sent', () => {
    const body = {
      errors: [
        {
          code: 'ValidationException',
          parameters: [
            { code: 'ValidationException.NotNull', field: 'shipment.fromAddress' },
          ],
        },
      ],
    }
    assert.deepEqual(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 422, body)), {
      outcome: 'rejected',
      reason: 'refused',
      httpStatus: 422,
      errors: [
        { code: 'ValidationException.NotNull', field: 'shipment.fromAddress' },
      ],
    })
    // Boxtal's own sample shape, with its `status` and `timestamp`.
    assert.equal(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 422, { status: 422, timestamp: '2026-12-18T10:00:00+0100', ...body })).outcome, 'rejected')
    assert.deepEqual(classifyPurchaseFailure(new BoxtalTransportError('POST', '/x', 'not_sent')), { outcome: 'rejected', reason: 'not_sent' })
  })

  it('leaves a status Boxtal does not document for the purchase unknown, whatever its body', () => {
    // POST /shipping/v3.1/shipping-order documents 200 and 422 only.
    for (const status of [400, 401, 403, 404, 409]) {
      assert.deepEqual(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', status, {
        errors: [
          { code: 'ValidationException' },
        ],
      })), { outcome: 'unknown', reason: 'unexpected_status', httpStatus: status })
    }
  })

  it('leaves a 422 unknown when its body is not Boxtal\'s error shape', () => {
    for (const body of [
      undefined,
      '<html>422 Unprocessable</html>',
      {},
      { errors: [] },
      { errors: 'ValidationException' },
      {
        errors: [
          { message: 'no code' },
        ],
      },
      {
        errors: [
          { code: 42 },
        ],
      },
      {
        errors: [
          { code: 'ValidationException', parameters: 'shipment' },
        ],
      },
      {
        status: 400,
        errors: [
          { code: 'ValidationException' },
        ],
      },
      [
        { code: 'ValidationException' },
      ],
      // Bodies that only look like Boxtal's error.
      {
        errors: [
          {
            code: '',
            parameters: [null],
          },
        ],
      },
      {
        status: 422,
        errors: [
          {
            code: 'InternalError',
            parameters: [42],
          },
        ],
      },
      // Around them: each part of Error and ErrorParameter broken alone.
      {
        errors: [
          { code: '' },
        ],
      },
      {
        errors: [
          { code: '   ' },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [null],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: ['ValidationException.NotNull'],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [[]],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [{}],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: '' },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: 7 },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: 'X.NotNull', field: 12 },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: 'X.NotNull', value: {} },
            ],
          },
        ],
      },
      // Contradictory 422 carrying an order in `content` alongside valid real-shaped errors.
      {
        status: 422,
        timestamp: '2026-01-15T09:00:00.000000+01:00',
        content: { id: 'SYNTHETIC_ORDER', status: 'CONFIRMED' },
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'ValidationException.NotBlank',
                field: 'shipment.fromAddress.location.countryIsoCode',
                message: 'missing value',
                value: null,
                parameters: [],
              },
            ],
          },
        ],
      },
      {
        status: 422,
        content: {},
        errors: [
          { code: 'ValidationException' },
        ],
      },
      // Ambiguous / undocumented outer error codes stay unknown.
      {
        status: 422,
        timestamp: '2026-01-15T09:00:00+0100',
        errors: [
          { code: 'UnexpectedException', parameters: null },
        ],
      },
      {
        status: 422,
        errors: [
          { code: 'InternalServerError', parameters: [] },
        ],
      },
      // Invalid message or value shapes on ErrorParameter.
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: 'X.NotNull', message: 123 },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: 'X.NotNull', value: [] },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'X.NotNull',
                parameters: [42],
              },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'X.NotNull',
                parameters: [null],
              },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              { code: 'X.NotNull', field: 'a' },
              null,
            ],
          },
        ],
      },
      {
        errors: [
          { code: 'ValidationException' },
          null,
        ],
      },
      {
        errors: [
          { code: 'ValidationException' },
          { code: '' },
        ],
      },
      {
        errors: [[]],
      },
      {
        status: '422',
        errors: [
          { code: 'ValidationException' },
        ],
      },
      {
        status: 422,
        timestamp: 1700000000,
        errors: [
          { code: 'ValidationException' },
        ],
      },
    ])
      assert.deepEqual(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 422, body)), { outcome: 'unknown', reason: 'unexpected_status', httpStatus: 422 }, JSON.stringify(body))
  })

  it('accepts Boxtal\'s documented shapes, `parameters: null` included (Boxtal\'s own examples send it)', () => {
    for (const body of [
      // The 422 shapes of Boxtal's test environment, with invented times: `value: null`, `message`, `parameters: []` or string[].
      {
        timestamp: '2026-01-15T09:00:00.000000+01:00',
        status: 422,
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'ValidationException.NotBlank',
                field: 'shipment.fromAddress.location.countryIsoCode',
                message: 'missing value',
                value: null,
                parameters: [],
              },
            ],
          },
        ],
      },
      {
        timestamp: '2026-01-15T09:00:01.000000+01:00',
        status: 422,
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'ValidationException.AtLeastOneExists',
                field: 'shippingOfferCode',
                message: 'missing value',
                value: null,
                parameters: ['shippingOfferCode', 'shippingOfferId'],
              },
            ],
          },
        ],
      },
      {
        timestamp: '2026-01-15T09:00:02.000000+01:00',
        status: 422,
        errors: [
          {
            code: 'RequestValidationException',
            parameters: [
              { code: 'ValidationException.PickupPointCode', field: 'shipment.pickupPointCode', value: 'Invalid shipment.pickupPointCode' },
            ],
          },
        ],
      },
      {
        errors: [
          { code: 'ValidationException' },
        ],
      },
      {
        errors: [
          { code: 'ValidationException', parameters: null },
        ],
      },
      {
        errors: [
          { code: 'ValidationException', parameters: [] },
        ],
      },
      {
        errors: [
          { code: 'InvalidRequestException', parameters: null },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'ValidationException.NotNull',
                field: null,
                message: null,
                value: null,
                parameters: null,
              },
            ],
          },
        ],
      },
      {
        errors: [
          {
            code: 'ValidationException',
            parameters: [
              {
                code: 'ValidationException.NotNull',
                field: 'shipment.fromAddress',
                value: 'x',
                parameters: 'y',
              },
            ],
          },
        ],
      },
    ])
      assert.equal(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 422, body)).outcome, 'rejected', JSON.stringify(body))

    // Projected errors carry code and field only, without free text (`message`, `value`).
    const realRefusal = classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 422, {
      timestamp: '2026-01-15T09:00:00.000000+01:00',
      status: 422,
      errors: [
        {
          code: 'ValidationException',
          parameters: [
            {
              code: 'ValidationException.NotBlank',
              field: 'shipment.fromAddress.location.countryIsoCode',
              message: 'sensitive free text should not leak',
              value: 'sensitive value',
              parameters: [],
            },
          ],
        },
      ],
    }))
    assert.deepEqual(realRefusal, {
      outcome: 'rejected',
      reason: 'refused',
      httpStatus: 422,
      errors: [
        { code: 'ValidationException.NotBlank', field: 'shipment.fromAddress.location.countryIsoCode' },
      ],
    })
  })

  it('leaves every other failure unknown', () => {
    assert.deepEqual(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 503, {})), { outcome: 'unknown', reason: 'server_error', httpStatus: 503 })
    assert.deepEqual(classifyPurchaseFailure(new BoxtalApiError('POST', '/x', 429, {})), { outcome: 'unknown', reason: 'unexpected_status', httpStatus: 429 })
    assert.deepEqual(classifyPurchaseFailure(new BoxtalTransportError('POST', '/x', 'timeout')), { outcome: 'unknown', reason: 'timeout' })
    assert.deepEqual(classifyPurchaseFailure(new BoxtalTransportError('POST', '/x', 'connection_lost')), { outcome: 'unknown', reason: 'connection_lost' })
    assert.deepEqual(classifyPurchaseFailure(new Error('anything')), { outcome: 'unknown', reason: 'unexpected_error' })
  })
})
