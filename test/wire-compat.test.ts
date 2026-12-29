import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { Challenge } from 'mppx'
import { Mppx } from 'mppx/server'
import { getAddress } from 'viem'

import app from '../src/index.js'
import { resolveChallengeSecret } from '../src/mpp.js'
import { usdcBaseAdapter } from '../src/payments/index.js'
import { getEndpoint, parseRegisterEndpointInput, registerEndpoint } from '../src/registry.js'
import type { Bindings } from '../src/types.js'
import { TestStore, createStoreEnv, installFetch } from './helpers/test-store.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const NOW = Date.parse('2026-06-01T00:00:00.000Z')
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
const TEMPO_RECIPIENT = getAddress('0x2222222222222222222222222222222222222222')

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW })
})

afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

/**
 * Pins the wire output of the gateway before the multi-method payment refactor. Challenge ids and
 * nonces are random per issuance, so they are stripped before comparing.
 */
describe('wire compatibility baseline', () => {
  it('usdcbase-only 402 is structurally unchanged', async () => {
    const { env, redis } = await seeded({})
    const response = await unpaid(env, redis)
    assert.equal(response.status, 402)
    assert.deepEqual(summarize(response, ['usdcbase']), {
      cacheControl: 'no-store',
      challenges: [
        {
          expires: '2026-06-01T00:05:00.000Z',
          intent: 'charge',
          method: 'usdcbase',
          realm: 'pimpp.test',
          request: {
            amount: '10000',
            currency: 'usdc',
            methodDetails: {
              chainId: 8453,
              network: 'base',
              token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            },
            recipient: RECIPIENT,
          },
        },
      ],
      contentType: 'application/problem+json',
      headerNames: summarizeHeaderNames(response),
    })
  })

  it('402 body is a problem document without the challenge ids', async () => {
    const { env, redis } = await seeded({})
    const text = (await (await unpaid(env, redis)).text()).replaceAll(currentId, 'ENDPOINT')
    const { challengeId, ...body } = JSON.parse(text) as Record<string, unknown>
    assert.equal(typeof challengeId, 'string')
    assert.deepEqual(body, {
      type: 'https://paymentauth.org/problems/payment-required',
      title: 'Payment Required',
      status: 402,
      detail: 'Payment is required (Proxy access for ENDPOINT/search).',
      hint: 'Use a supported wallet to pay for this resource using one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md',
    })
  })

  it('usdcbase + tempo 402 is structurally unchanged', async () => {
    const { env, redis } = await seeded({ TEMPO_ENABLED: 'true', TEMPO_NETWORK: 'testnet' }, { tempo: true })
    const response = await unpaid(env, redis)
    assert.equal(response.status, 402)
    const summary = summarize(response, ['usdcbase', 'tempo'])
    assert.equal(summary.cacheControl, 'no-store')
    assert.deepEqual(summary.challenges[1], {
      expires: '2026-06-01T00:05:00.000Z',
      intent: 'charge',
      method: 'tempo',
      realm: 'pimpp.test',
      request: {
        amount: '10000',
        currency: '0x20c0000000000000000000006a37DA5C996874BE',
        methodDetails: { chainId: 42431, supportedModes: ['pull'] },
        recipient: TEMPO_RECIPIENT,
      },
    })
    assert.equal(summary.challenges[0]!.method, 'usdcbase')
    assert.equal(summary.contentType, 'application/problem+json')
    assert.deepEqual(summary.headerNames, summarizeHeaderNames(response))
  })

  it('usdcbase + tempo with TEMPO_ENABLED off is the usdcbase-only 402', async () => {
    const plain = await seeded({}, {})
    const a = summarize(await unpaid(plain.env, plain.redis), ['usdcbase'])
    const optedIn = await seeded({}, { tempo: true })
    const b = summarize(await unpaid(optedIn.env, optedIn.redis), ['usdcbase'])
    assert.deepEqual(b, a)
  })

  it('single active entry uses the per-method handler, not compose', async () => {
    // compose() rebuilds the 402 (fresh headers, merged body); a single entry must keep the
    // handler mppx builds for `charge` (see mppx Mppx.js composeHandlers).
    const { env, redis, id } = await seeded({ TEMPO_ENABLED: 'true' })
    const response = await unpaid(env, redis)
    const endpoint = (await getEndpoint(env, id))!
    const entry = endpoint.payments[0]!
    const mppx = Mppx.create({
      methods: [usdcBaseAdapter.createServerMethod({ deps: {}, endpoint, entry, env, state: {} })] as never,
      realm: 'pimpp.test',
      secretKey: resolveChallengeSecret(env.PIMP_SECRET),
    }) as unknown as { charge(options: unknown): (request: Request) => Promise<{ challenge: Response }> }
    const offer = usdcBaseAdapter.buildOffer({
      endpoint,
      entry,
      env,
      matchedRoute: { path: '/search', priceAtomic: '10000' },
    })
    const expires = new Date(Date.now() + 300 * 1000).toISOString()
    const baseline = (await mppx.charge({ ...offer.mppxRequest, expires })(new Request(`https://pimpp.test/p/${id}/search`))).challenge

    assert.equal(response.status, 402)
    assert.deepEqual(summarize(response, ['usdcbase']), summarize(baseline, ['usdcbase']))
    const strip = async (r: Response) => {
      const { challengeId: _id, ...body } = JSON.parse(await r.clone().text())
      return body
    }
    assert.deepEqual(await strip(response), await strip(baseline))
  })

  it('/.well-known/payment exact JSON text, tempo off', async () => {
    const response = await app.request('https://pimpp.test/.well-known/payment', {}, createStoreEnv())
    assert.equal(
      await response.text(),
      '{"intent":"charge","method":"usdcbase","network":"base","token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","methods":[{"intent":"charge","method":"usdcbase","network":"base","chainId":8453,"token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}]}',
    )
  })

  it('/.well-known/payment exact JSON text, tempo on (testnet)', async () => {
    const response = await app.request(
      'https://pimpp.test/.well-known/payment',
      {},
      createStoreEnv({ TEMPO_ENABLED: 'true', TEMPO_NETWORK: 'testnet' }),
    )
    assert.equal(
      await response.text(),
      '{"intent":"charge","method":"usdcbase","network":"base","token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","methods":[{"intent":"charge","method":"usdcbase","network":"base","chainId":8453,"token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"},{"intent":"charge","method":"tempo","network":"testnet","chainId":42431,"currency":"0x20c0000000000000000000006a37DA5C996874BE","optIn":true}]}',
    )
  })

  it('/.well-known/payment exact JSON text, x402 on (mainnet and testnet)', async () => {
    const usdcbase =
      '{"intent":"charge","method":"usdcbase","network":"base","chainId":8453,"token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}'
    const prefix =
      '{"intent":"charge","method":"usdcbase","network":"base","token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","methods":['
    const cases: Array<[Partial<Bindings>, string]> = [
      [
        { CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: btoa('k'.repeat(64)) },
        '{"intent":"charge","method":"evm","network":"base","chainId":8453,"token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","protocols":["mpp","x402"],"x402":{"version":2,"scheme":"exact","network":"eip155:8453","paymentFlow":"upfront"},"optIn":true}',
      ],
      [
        { X402_NETWORK: 'testnet' },
        '{"intent":"charge","method":"evm","network":"base-sepolia","chainId":84532,"token":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","protocols":["mpp","x402"],"x402":{"version":2,"scheme":"exact","network":"eip155:84532","paymentFlow":"upfront"},"optIn":true}',
      ],
    ]
    for (const [overrides, offer] of cases) {
      const response = await app.request(
        'https://pimpp.test/.well-known/payment',
        {},
        createStoreEnv({ ...overrides, X402_ENABLED: 'true' }),
      )
      assert.equal(await response.text(), `${prefix}${usdcbase},${offer}]}`)
    }
  })

  it('usdcbase + evm 402 keeps usdcbase unchanged and adds PAYMENT-REQUIRED', async () => {
    const plain = await seeded({}, {})
    const before = summarize(await unpaid(plain.env, plain.redis), ['usdcbase'])
    const { env, redis } = await seeded(
      { X402_ENABLED: 'true', X402_NETWORK: 'testnet' },
      { evm: true },
    )
    const response = await app.request(`https://pimpp.test/p/${currentId}/search?q=1`, {}, env)
    assert.equal(response.status, 402)
    const summary = summarize(response, ['usdcbase', 'evm'])
    assert.deepEqual(summary.challenges[0], before.challenges[0])

    const required = JSON.parse(atob(response.headers.get('payment-required')!))
    assert.equal(required.x402Version, 2)
    assert.equal(required.resource.url, `https://pimpp.test/p/${currentId}/search?q=1`)
    assert.deepEqual(required.accepts, [
      {
        amount: '10000',
        asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        extra: {
          paymentFlow: 'upfront',
          assetTransferMethod: 'eip3009',
          name: 'USDC',
          version: '2',
        },
        maxTimeoutSeconds: 300,
        network: 'eip155:84532',
        payTo: RECIPIENT,
        scheme: 'exact',
      },
    ])
    assert.ok(required.extensions.mppx)
    assert.equal(redis.commands.length > 0, true)
  })

  it('usdcbase + evm with x402 off or misconfigured is the usdcbase-only 402', async () => {
    const plain = await seeded({}, {})
    const a = summarize(await unpaid(plain.env, plain.redis), ['usdcbase'])
    for (const overrides of [{}, { X402_ENABLED: 'true' }, { X402_ENABLED: 'true', X402_NETWORK: 'nope' }]) {
      console.log = () => {}
      const optedIn = await seeded(overrides, { evm: true })
      const response = await unpaid(optedIn.env, optedIn.redis)
      assert.equal(response.headers.get('payment-required'), null)
      assert.deepEqual(summarize(response, ['usdcbase']), a)
    }
  })

  it('status keeps the legacy payment object with the same keys in the same order', async () => {
    const { env, redis, id } = await seeded({}, { tempo: true })
    installFetch(redis)
    const response = await app.request(`https://pimpp.test/p/${id}/status`, {}, env)
    assert.equal(response.status, 200)
    const body = (await response.json()) as { payment: unknown }
    assert.equal(
      JSON.stringify(body.payment),
      JSON.stringify({
        chainId: 8453,
        currency: 'usdc',
        method: 'usdcbase',
        network: 'base',
        recipient: RECIPIENT,
        token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      }),
    )
  })
})

let currentId = ''

async function seeded(
  envOverrides: Partial<Bindings>,
  options: { evm?: boolean; tempo?: boolean } = {},
) {
  const redis = new TestStore()
  const stored = new Map<string, string>()
  const env = {
    ...createStoreEnv(envOverrides),
    ENDPOINTS: {
      async get(key: string) {
        return stored.get(key) ?? null
      },
      async put(key: string, value: string) {
        stored.set(key, value)
      },
    } as unknown as KVNamespace,
    GATEWAY_CACHE: {} as KVNamespace,
  } as Bindings
  const registered = await registerEndpoint(
    env,
    'https://pimpp.test/register',
    parseRegisterEndpointInput({
      baseUrl: 'https://api.example.com/v1',
      ...(options.evm
        ? { payments: [{ method: 'usdcbase', recipient: RECIPIENT }, { method: 'x402' }] }
        : {
            payment: {
              method: 'usdcbase',
              recipient: RECIPIENT,
              ...(options.tempo ? { tempo: { recipient: TEMPO_RECIPIENT } } : {}),
            },
          }),
      routePricesUsdc: { '/search': '0.01' },
    }),
  )
  currentId = registered.id
  installFetch(redis)
  return { env, id: registered.id, redis }
}

function unpaid(env: Bindings, _redis: TestStore) {
  return app.request(`https://pimpp.test/p/${currentId}/search`, {}, env)
}

function summarizeHeaderNames(response: Response) {
  return [...response.headers.keys()].sort()
}

function summarize(response: Response, methods: string[]) {
  const challenges = Challenge.fromResponseList(response)
  assert.deepEqual(challenges.map((c) => c.method), methods)
  return {
    cacheControl: response.headers.get('cache-control'),
    challenges: challenges.map((challenge) => ({
      expires: challenge.expires,
      intent: challenge.intent,
      method: challenge.method,
      realm: challenge.realm,
      request: JSON.parse(JSON.stringify(challenge.request).replaceAll(currentId, 'ENDPOINT')),
    })),
    contentType: response.headers.get('content-type'),
    headerNames: summarizeHeaderNames(response),
  }
}
