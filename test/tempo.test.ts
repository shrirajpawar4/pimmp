import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'
import { Challenge, Credential, Errors, Method, Receipt } from 'mppx'
import { Methods as TempoMethods } from 'mppx/tempo'
import { getAddress } from 'viem'
import { ousd } from 'viem/tokens'

import app from '../src/index.js'
import { usdcBaseAdapter } from '../src/payments/index.js'
import {
  TEMPO_OUSD_ADDRESS,
  type TempoMethodFactory,
  buildTempoCharge,
  convertAtomicAmount,
  createTempoServerMethod,
  getTempoConfig,
} from '../src/payments/tempo.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { handleProxyRequest } from '../src/proxy.js'
import {
  createWalletOwner,
  getEndpoint,
  parseRegisterEndpointInput,
  registerEndpoint,
  updateEndpointTempoOffer,
} from '../src/registry.js'
import type { Bindings, ChallengeState, PimpEndpoint, StoredEndpoint } from '../src/types.js'
import { TestStore, createStoreEnv, installFetch } from './helpers/test-store.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const URL_BASE = 'https://pimpp.test/p/ep1'
const TXID = `0x${'ab'.repeat(32)}`
const TEMPO_HASH = `0x${'cd'.repeat(32)}`
const PAYER = getAddress('0x1111111111111111111111111111111111111111')
const RECIPIENT = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
const TEMPO_RECIPIENT = getAddress('0x2222222222222222222222222222222222222222')

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

describe('tempo currency', () => {
  it('uses the OUSD address and 6 decimals from mppx/viem', () => {
    assert.equal(TEMPO_OUSD_ADDRESS, getAddress(ousd(4217).address))
    assert.equal(TEMPO_OUSD_ADDRESS, getAddress(ousd(42431).address))
    assert.equal(ousd(4217).decimals, 6)
    assert.equal(getTempoConfig({}).decimals, 6)
  })

  it('selects network and chain from TEMPO_NETWORK', () => {
    assert.equal(getTempoConfig({}).chainId, 4217)
    assert.equal(getTempoConfig({ TEMPO_NETWORK: 'testnet' }).chainId, 42431)
    assert.equal(getTempoConfig({ TEMPO_NETWORK: 'testnet' }).testnet, true)
    assert.throws(() => getTempoConfig({ TEMPO_NETWORK: 'devnet' }), /TEMPO_NETWORK/)
    assert.throws(() => getTempoConfig({ TEMPO_RPC_URL: 'ftp://x' }), /http/)
  })

  it('converts USDC atomic prices to the Tempo currency decimals', () => {
    assert.equal(convertAtomicAmount('10000', 6, 6), 10000n)
    assert.equal(convertAtomicAmount('10000', 6, 18), 10000000000000000n)
    assert.equal(convertAtomicAmount('10000', 6, 2), 1n)
    assert.throws(() => convertAtomicAmount('10001', 6, 2), /cannot be represented/)
  })

  it('builds the tempo charge with a human amount and the atomic amount', () => {
    const config = getTempoConfig({})
    const built = buildTempoCharge({ id: 'ep1' }, { path: '/search', priceAtomic: '10000' }, config, TEMPO_RECIPIENT)
    assert.equal(built.route.amount, '0.01')
    assert.equal(built.charge.amount, '10000')
    assert.equal(built.charge.currency, TEMPO_OUSD_ADDRESS)
    assert.equal(built.charge.recipient, TEMPO_RECIPIENT)
  })
})

describe('tempo registration', () => {
  const base = { baseUrl: 'https://api.example.com/v1', routePricesUsdc: { '/search': '0.01' } }

  it('accepts tempo: true and defaults the recipient to the usdcbase recipient', async () => {
    const env = createKvEnv()
    const input = parseRegisterEndpointInput({
      ...base,
      payment: { method: 'usdcbase', recipient: RECIPIENT, tempo: true },
    })
    const registered = await registerEndpoint(env, 'https://pimpp.dev/register', input)
    const stored = JSON.parse(env.stored.get(registered.id)!) as StoredEndpoint
    assert.deepEqual(stored.payment!.tempo, { recipient: RECIPIENT })
  })

  it('accepts an explicit tempo recipient', async () => {
    const env = createKvEnv()
    const input = parseRegisterEndpointInput({
      ...base,
      payment: { method: 'usdcbase', recipient: RECIPIENT, tempo: { recipient: TEMPO_RECIPIENT } },
    })
    const registered = await registerEndpoint(env, 'https://pimpp.dev/register', input)
    const stored = JSON.parse(env.stored.get(registered.id)!) as StoredEndpoint
    assert.deepEqual(stored.payment!.tempo, { recipient: TEMPO_RECIPIENT })
  })

  it('stores no tempo field when not requested', async () => {
    const env = createKvEnv()
    const input = parseRegisterEndpointInput({
      ...base,
      payment: { method: 'usdcbase', recipient: RECIPIENT },
    })
    const registered = await registerEndpoint(env, 'https://pimpp.dev/register', input)
    const stored = JSON.parse(env.stored.get(registered.id)!) as StoredEndpoint
    assert.equal('tempo' in stored.payment!, false)
  })

  it('rejects an invalid tempo recipient with a 400', async () => {
    installFetch(new TestStore())
    const response = await app.request(
      'https://pimpp.dev/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...base,
          payment: { method: 'usdcbase', recipient: RECIPIENT, tempo: { recipient: '0xnope' } },
        }),
      },
      createKvEnv(),
    )
    assert.equal(response.status, 400)
    assert.match(((await response.json()) as { error: string }).error, /tempo\.recipient/)
  })

  it('still rejects the removed tempo-usd method id', async () => {
    installFetch(new TestStore())
    const response = await app.request(
      'https://pimpp.dev/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...base,
          payment: { method: 'tempo-usd', recipient: RECIPIENT, tempo: true },
        }),
      },
      createKvEnv(),
    )
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), {
      error: 'payment method tempo-usd is no longer supported; use usdcbase',
    })
  })
})

describe('enable-tempo helper', () => {
  async function seeded() {
    const env = createKvEnv()
    const registered = await registerEndpoint(
      env,
      'https://pimpp.dev/register',
      parseRegisterEndpointInput({
        baseUrl: 'https://api.example.com/v1',
        payment: { method: 'usdcbase', recipient: RECIPIENT },
        routePricesUsdc: { '/search': '0.01' },
      }),
    )
    return { env, id: registered.id }
  }

  it('is a dry run by default', async () => {
    const { env, id } = await seeded()
    const before = env.stored.get(id)
    const result = await updateEndpointTempoOffer(env.ENDPOINTS, id, { apply: false, recipient: true })
    assert.deepEqual(result.after, { recipient: RECIPIENT })
    assert.equal(env.stored.get(id), before)
  })

  it('writes only payment.tempo when applied and can disable again', async () => {
    const { env, id } = await seeded()
    const before = JSON.parse(env.stored.get(id)!)
    await updateEndpointTempoOffer(env.ENDPOINTS, id, {
      apply: true,
      recipient: TEMPO_RECIPIENT,
    })
    const enabled = JSON.parse(env.stored.get(id)!)
    assert.deepEqual(enabled.payment.tempo, { recipient: TEMPO_RECIPIENT })
    assert.deepEqual(enabled.payments.at(-1), { method: 'tempo', recipient: TEMPO_RECIPIENT })
    const { payment: _p1, payments: _s1, ...enabledRest } = enabled
    const { payment: _p2, payments: _s2, ...beforeRest } = before
    assert.deepEqual(enabledRest, beforeRest)
    await updateEndpointTempoOffer(env.ENDPOINTS, id, { apply: true, recipient: null })
    const disabled = JSON.parse(env.stored.get(id)!)
    assert.equal('tempo' in disabled.payment, false)
    assert.equal(
      disabled.payments.some((entry: { method: string }) => entry.method === 'tempo'),
      false,
    )
  })

  it('rejects unknown endpoints and invalid recipients', async () => {
    const { env, id } = await seeded()
    await assert.rejects(
      updateEndpointTempoOffer(env.ENDPOINTS, 'missing', { apply: true, recipient: true }),
      /not found/,
    )
    await assert.rejects(
      updateEndpointTempoOffer(env.ENDPOINTS, id, { apply: true, recipient: '0xnope' }),
      /valid EVM address/,
    )
  })
})

describe('usdcbase rename compatibility', () => {
  const base = { baseUrl: 'https://api.example.com/v1', routePricesUsdc: { '/search': '0.01' } }

  it('stores the deprecated usdc-base registration alias as usdcbase', async () => {
    const env = createKvEnv()
    const registered = await registerEndpoint(
      env,
      'https://pimpp.dev/register',
      parseRegisterEndpointInput({ ...base, payment: { method: 'usdc-base', recipient: RECIPIENT } }),
    )
    assert.equal((JSON.parse(env.stored.get(registered.id)!) as StoredEndpoint).payment!.method, 'usdcbase')
  })

  it('loads a stored usdc-base record as usdcbase and offers method="usdcbase"', async () => {
    const redis = new TestStore()
    const env = createKvEnv()
    const endpoint = createEndpoint()
    const legacy = {
      ...legacyRecord(endpoint),
      upstreamHeaders: undefined,
      upstreamQuery: undefined,
    }
    env.stored.set('ep1', JSON.stringify(legacy))
    const loaded = (await getEndpoint(env, 'ep1'))!
    assert.equal(loaded.payments[0]!.method, 'usdcbase')
    assert.equal(env.stored.get('ep1'), JSON.stringify(legacy))

    installFetch(redis)
    const response = await unpaid(env, loaded)
    assert.equal(response.status, 402)
    assert.deepEqual(Challenge.fromResponseList(response).map((c) => c.method), ['usdcbase'])
    assert.match(response.headers.get('www-authenticate')!, /method="usdcbase"/)
  })

  it('still returns 410 for an unknown stored method', async () => {
    const endpoint = { ...createEndpoint(), payments: [] }
    const response = await handleProxyRequest(
      new Request(`${URL_BASE}/search`),
      createStoreEnv(),
      endpoint as unknown as PimpEndpoint,
      '/search',
    )
    assert.equal(response.status, 410)
  })

  it('lets enable-tempo update a record that still says usdc-base', async () => {
    const env = createKvEnv()
    const endpoint = createEndpoint()
    env.stored.set('legacy', JSON.stringify(legacyRecord(endpoint)))
    const result = await updateEndpointTempoOffer(env.ENDPOINTS, 'legacy', { apply: true, recipient: true })
    assert.deepEqual(result.after, { recipient: RECIPIENT })
    assert.equal(JSON.parse(env.stored.get('legacy')!).payment.method, 'usdc-base')
  })
})

describe('402 challenges', () => {
  it('issues exactly one usdcbase challenge when tempo is off', async () => {
    const { redis, env } = setup({}, true)
    installFetch(redis)
    const response = await unpaid(env, createEndpoint({ tempo: true }))
    assert.equal(response.status, 402)
    const challenges = Challenge.fromResponseList(response)
    assert.deepEqual(
      challenges.map((challenge) => challenge.method),
      ['usdcbase'],
    )
  })

  it('issues exactly one challenge when tempo is on but the endpoint did not opt in', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis)
    const response = await unpaid(env, createEndpoint())
    const challenges = Challenge.fromResponseList(response)
    assert.deepEqual(
      challenges.map((challenge) => challenge.method),
      ['usdcbase'],
    )
  })

  it('issues usdcbase then tempo and stores state for both', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis)
    const response = await unpaid(env, createEndpoint({ tempo: true }))
    assert.equal(response.status, 402)
    const challenges = Challenge.fromResponseList(response)
    assert.deepEqual(
      challenges.map((challenge) => challenge.method),
      ['usdcbase', 'tempo'],
    )

    const [usdc, tempo] = challenges.map((challenge) => storedState(redis, challenge.id))
    assert.equal(usdc.paymentMethod, 'usdcbase')
    assert.equal(usdc.chargeRequest.amount, '10000')
    assert.equal(usdc.chargeRequest.currency, 'usdc')
    assert.equal(tempo.paymentMethod, 'tempo')
    assert.equal(tempo.chargeRequest.amount, '10000')
    assert.equal(tempo.chargeRequest.currency, TEMPO_OUSD_ADDRESS)
    assert.equal(tempo.chargeRequest.recipient, RECIPIENT)
    assert.equal(tempo.endpointId, 'ep1')
    assert.equal(tempo.routePath, '/search')
  })

  it('lists the tempo offer in /.well-known/payment only when enabled', async () => {
    const off = await app.request('https://pimpp.dev/.well-known/payment', {}, createKvEnv())
    const offBody = (await off.json()) as { methods: Array<{ method: string }> }
    assert.deepEqual(offBody.methods.map((m) => m.method), ['usdcbase'])

    const on = await app.request(
      'https://pimpp.dev/.well-known/payment',
      {},
      createKvEnv({ TEMPO_ENABLED: 'true', TEMPO_NETWORK: 'testnet' }),
    )
    const onBody = (await on.json()) as {
      methods: Array<{ chainId?: number; currency?: string; method: string; network?: string }>
    }
    assert.deepEqual(onBody.methods.map((m) => m.method), ['usdcbase', 'tempo'])
    assert.equal(onBody.methods[1]?.chainId, 42431)
    assert.equal(onBody.methods[1]?.network, 'testnet')
    assert.equal(onBody.methods[1]?.currency, TEMPO_OUSD_ADDRESS)
  })
})

describe('cross-method misuse', () => {
  it('rejects a usdcbase credential built from the tempo challenge', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const verify = mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint({ tempo: true })

    const challenges = Challenge.fromResponseList(await unpaid(env, endpoint, deps()))
    const tempoChallenge = challenges.find((challenge) => challenge.method === 'tempo')!
    // The challenge is HMAC-bound to method "tempo": a usdcbase style payload must not pass.
    const credential = Credential.serialize({ challenge: tempoChallenge, payload: { txid: TXID } })
    const response = await paid(env, endpoint, credential, deps())

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
    assert.equal(verify.mock.callCount(), 0)
  })

  it('rejects a usdcbase challenge id re-labelled as tempo before anything is broadcast', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const endpoint = createEndpoint({ tempo: true })
    const broadcasts: string[] = []

    const challenges = Challenge.fromResponseList(await unpaid(env, endpoint, deps()))
    const usdcChallenge = challenges.find((challenge) => challenge.method === 'usdcbase')!
    const credential = Credential.serialize({
      challenge: usdcChallenge,
      payload: { hash: TEMPO_HASH, type: 'hash' },
    })
    const response = await paid(env, endpoint, credential, deps(broadcasts))

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
    assert.equal(broadcasts.length, 0)
  })

  it('refuses to broadcast a tempo credential whose challenge state is not tempo', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const endpoint = createEndpoint({ tempo: true })
    const broadcasts: string[] = []

    const challenges = Challenge.fromResponseList(await unpaid(env, endpoint, deps()))
    const tempoChallenge = challenges.find((challenge) => challenge.method === 'tempo')!
    // Simulate a tampered/expired store entry: the tempo challenge id now maps to usdc state.
    const key = `challenge:${tempoChallenge.id}`
    const state = JSON.parse(redis.get(key)!) as ChallengeState
    redis.store.set(key, { value: JSON.stringify({ ...state, paymentMethod: 'usdcbase' }) })

    const credential = Credential.serialize({
      challenge: tempoChallenge,
      payload: { hash: TEMPO_HASH, type: 'hash' },
    })
    const response = await paid(env, endpoint, credential, deps(broadcasts))

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
    assert.equal(broadcasts.length, 0)
  })
})

describe('tempo delivery', () => {
  it('consumes the payment and returns a receipt when the upstream answers 200', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis, () => new Response('ok', { status: 200 }))
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)

    const response = await paid(env, endpoint, credential, deps())

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
    const receipt = Receipt.deserialize(response.headers.get('payment-receipt')!)
    assert.equal(receipt.method, 'tempo')
    assert.equal(receipt.reference, TEMPO_HASH)
    assert.equal(redis.get('calls:ep1'), '1')
    assert.equal(redis.lists.get('pimpp:refunds:ep1'), undefined)
    assert.equal(redis.get(`spent:${TEMPO_HASH}`), null)
  })

  it('records a refund and keeps the receipt for an upstream 503', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis, () => new Response('down', { status: 503 }))
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)
    const logs = captureLogs()

    const response = await paid(env, endpoint, credential, deps())

    assert.equal(response.status, 503)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'refund-owed')
    assert.equal(Receipt.deserialize(response.headers.get('payment-receipt')!).reference, TEMPO_HASH)
    const [record] = (redis.lists.get('pimpp:refunds:ep1') ?? []).map((raw) => JSON.parse(raw))
    assert.equal(record.upstreamStatus, 503)
    assert.equal(record.reference, TEMPO_HASH)
    assert.equal(record.payer, PAYER)
    assert.equal(record.amountAtomic, '10000')
    assert.equal(record.currency, TEMPO_OUSD_ADDRESS)
    assert.equal(record.recipient, RECIPIENT)
    assert.equal(record.route, '/search')
    assert.equal(typeof record.challengeId, 'string')
    assert.ok(Date.parse(record.at))
    assert.equal(redis.get('calls:ep1'), null)
    assert.equal(redis.get('calls_released:ep1'), null)
    assert.ok(logs.some((line) => line.includes('REFUND')))
    assert.equal(redis.commands.some((command) => ['cas', 'releaseOwned'].includes(String(command[0]))), false)
  })

  it('records a refund for a network failure with the existing 502 shape and no retry hint', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis, () => {
      throw new Error('connection reset')
    })
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)

    const response = await paid(env, endpoint, credential, deps())

    assert.equal(response.status, 502)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'refund-owed')
    assert.ok(response.headers.get('payment-receipt'))
    assert.deepEqual(await response.json(), { error: 'upstream unavailable', payment: 'refund-owed' })
    const [record] = (redis.lists.get('pimpp:refunds:ep1') ?? []).map((raw) => JSON.parse(raw))
    assert.equal(record.upstreamStatus, 'network')
  })

  it('caps the refund list at 1000 entries', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis, () => new Response('down', { status: 500 }))
    redis.lists.set('pimpp:refunds:ep1', Array.from({ length: 1000 }, (_, i) => String(i)))
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)

    await paid(env, endpoint, credential, deps())

    assert.equal(redis.lists.get('pimpp:refunds:ep1')?.length, 1000)
  })

  it('leaves usdcbase release semantics untouched when tempo is enabled', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis, () => new Response('down', { status: 503 }))
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint({ tempo: true })
    const challenges = Challenge.fromResponseList(await unpaid(env, endpoint, deps()))
    const usdcChallenge = challenges.find((challenge) => challenge.method === 'usdcbase')!
    const credential = Credential.serialize({ challenge: usdcChallenge, payload: { txid: TXID } })

    const response = await paid(env, endpoint, credential, deps())

    assert.equal(response.status, 503)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'released')
    assert.equal(response.headers.get('payment-receipt'), null)
    assert.equal(redis.get(`spent:${TXID}`), null)
    assert.equal(redis.lists.get('pimpp:refunds:ep1'), undefined)
  })
})

describe('tempo replay protection', () => {
  it('does not deliver a second time when the same credential is resent', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok', { status: 200 }))
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)
    const options = deps()

    const first = await paid(env, endpoint, credential, options)
    const second = await paid(env, endpoint, credential, options)

    assert.equal(first.status, 200)
    assert.equal(second.status, 409)
    assert.deepEqual(await second.json(), { error: 'payment already used', payment: 'consumed' })
    assert.equal(second.headers.get('x-pimpp-payment-status'), 'consumed')
    assert.equal(Receipt.deserialize(second.headers.get('payment-receipt')!).reference, TEMPO_HASH)
    assert.equal(upstreamCalls.length, 1)
    assert.equal(redis.get('calls:ep1'), '1')
  })

  it('writes exactly one refund record when the 503 request is replayed', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('down', { status: 503 }))
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)
    const options = deps()

    const first = await paid(env, endpoint, credential, options)
    const second = await paid(env, endpoint, credential, options)

    assert.equal(first.status, 503)
    assert.equal(first.headers.get('x-pimpp-payment-status'), 'refund-owed')
    assert.equal(second.status, 409)
    assert.equal(upstreamCalls.length, 1)
    assert.equal(redis.lists.get('pimpp:refunds:ep1')?.length, 1)
  })
})

describe('tempo network error', () => {
  it('releases a usdcbase payment on a network error when the endpoint also offers tempo', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis, () => {
      throw new Error('connection reset')
    })
    mock.method(usdcBaseAdapter, 'verifyTransfer', async () => ({ valid: true }))
    const endpoint = createEndpoint({ tempo: true })
    const challenges = Challenge.fromResponseList(await unpaid(env, endpoint, deps()))
    const usdcChallenge = challenges.find((challenge) => challenge.method === 'usdcbase')!
    const credential = Credential.serialize({ challenge: usdcChallenge, payload: { txid: TXID } })

    const response = await paid(env, endpoint, credential, deps())

    assert.equal(response.status, 502)
    assert.equal((await response.json() as { payment: string }).payment, 'released')
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'released')
    assert.equal(redis.get(`spent:${TXID}`), null)
    assert.equal(redis.lists.get('pimpp:refunds:ep1'), undefined)
  })
})

describe('challenge expiry and tempo modes', () => {
  it('passes expires equal to the challenge TTL to both offers and stores state at least that long', async () => {
    const { redis, env } = setup({ PIMP_CHALLENGE_TTL_SECONDS: '120', TEMPO_ENABLED: 'true' })
    installFetch(redis)
    const before = Date.now()
    const response = await unpaid(env, createEndpoint({ tempo: true }))
    const after = Date.now()
    const challenges = Challenge.fromResponseList(response)
    assert.deepEqual(challenges.map((challenge) => challenge.method), ['usdcbase', 'tempo'])
    for (const challenge of challenges) {
      const expires = Date.parse(challenge.expires!)
      assert.ok(expires >= before + 120_000 && expires <= after + 120_000, `expires ${challenge.expires}`)
      const stored = redis.expiresAt(`challenge:${challenge.id}`)!
      assert.ok(stored >= expires, 'stored challenge state must outlive the mppx expiry')
      assert.equal(storedState(redis, challenge.id).expiresAt, expires)
    }
  })

  it('offers the tempo charge in pull mode only', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    installFetch(redis)
    const challenges = Challenge.fromResponseList(await unpaid(env, createEndpoint({ tempo: true })))
    const tempo = challenges.find((challenge) => challenge.method === 'tempo')!
    const request = tempo.request as { methodDetails?: { supportedModes?: string[] } }
    assert.deepEqual(request.methodDetails?.supportedModes, ['pull'])
  })

  it('rejects a push (hash) credential with the real mppx tempo method before any RPC', async () => {
    const { redis, env } = setup({ TEMPO_ENABLED: 'true' })
    const { upstreamCalls } = installFetch(redis, () => new Response('ok'))
    const endpoint = createEndpoint({ tempo: true })
    const credential = await tempoCredential(env, endpoint)

    const response = await paid(env, endpoint, credential, { createTempoMethod: createTempoServerMethod })

    assert.notEqual(response.status, 200)
    assert.equal(upstreamCalls.length, 0)
  })
})

function setup(envOverrides: Partial<Bindings> = {}, _unused = false) {
  const redis = new TestStore()
  const env = createStoreEnv(envOverrides)
  return { env, redis }
}

function createKvEnv(overrides: Partial<Bindings> = {}) {
  const stored = new Map<string, string>()
  const env = {
    ...createStoreEnv(overrides),
    ENDPOINTS: {
      async get(key: string) {
        return stored.get(key) ?? null
      },
      async put(key: string, value: string) {
        stored.set(key, value)
      },
    } as unknown as KVNamespace,
    GATEWAY_CACHE: {} as KVNamespace,
  }
  return Object.assign(env, { stored }) as Bindings & { stored: Map<string, string> }
}

/** A record as written before `payments` existed: single `usdc-base` payment object. */
function legacyRecord(endpoint: PimpEndpoint) {
  const { payments, ...rest } = endpoint
  const usdc = payments.find((entry) => entry.method === 'usdcbase')!
  const tempo = payments.find((entry) => entry.method === 'tempo')
  return {
    ...rest,
    payment: { ...usdc, method: 'usdc-base', ...(tempo ? { tempo: { recipient: tempo.recipient } } : {}) },
  }
}

function createEndpoint(options: { tempo?: boolean } = {}): PimpEndpoint {
  const payment = createDefaultUsdcBasePayment(RECIPIENT)
  return {
    callCount: 0,
    createdAt: 1,
    id: 'ep1',
    originUrl: 'https://api.example.com',
    owner: createWalletOwner(payment),
    payments: [payment, ...(options.tempo ? [{ method: 'tempo' as const, recipient: RECIPIENT }] : [])],
    routePricesAtomic: { '/search': '10000' },
    upstreamHeaders: {},
    upstreamQuery: {},
  }
}

function storedState(redis: TestStore, challengeId: string) {
  const raw = redis.get(`challenge:${challengeId}`)
  assert.ok(raw, `no stored state for ${challengeId}`)
  return JSON.parse(raw) as ChallengeState
}

/**
 * Stub for the real mppx tempo method so no test touches Tempo RPC. It mimics mppx's behavior for
 * a credential sent twice: the inner broadcast rejects the replay (CredentialReplayedError) and
 * mppx itself then recovers the saved receipt and answers 200 (the recovery hook is registered
 * under the same global symbol the real Charge uses).
 */
function deps(broadcasts: string[] = []) {
  const settled = new Map<string, Receipt.Receipt>()
  const createTempoMethod: TempoMethodFactory = ({ config, hooks, recipient }) => {
    const method = Method.toServer(TempoMethods.charge, {
      defaults: { currency: config.currency, decimals: config.decimals, recipient },
      async broadcast({ credential }) {
        await hooks.assertChallenge(credential.challenge.id)
        if (settled.has(credential.challenge.id)) {
          throw new Errors.CredentialReplayedError({ reason: 'Transaction hash has already been used' })
        }
        broadcasts.push(credential.challenge.id)
        hooks.onPaymentSuccess({ payer: PAYER, reference: TEMPO_HASH })
        const receipt = Receipt.from({
          method: 'tempo',
          reference: TEMPO_HASH,
          status: 'success',
          timestamp: new Date().toISOString(),
        })
        settled.set(credential.challenge.id, receipt)
        hooks.onSettled()
        return receipt
      },
    })
    return Object.assign(method, {
      [Symbol.for('mppx.paymentReplay')]: async ({ credential }: { credential: Credential.Credential }) =>
        settled.get(credential.challenge.id),
    }) as never
  }
  return { createTempoMethod }
}

function unpaid(env: Bindings, endpoint: PimpEndpoint, options = deps()) {
  return handleProxyRequest(new Request(`${URL_BASE}/search`), env, endpoint, '/search', undefined, options)
}

function paid(env: Bindings, endpoint: PimpEndpoint, credential: string, options = deps()) {
  return handleProxyRequest(
    new Request(`${URL_BASE}/search`, { headers: { authorization: credential } }),
    env,
    endpoint,
    '/search',
    undefined,
    options,
  )
}

async function tempoCredential(env: Bindings, endpoint: PimpEndpoint) {
  const response = await unpaid(env, endpoint)
  assert.equal(response.status, 402)
  const challenge = Challenge.fromResponseList(response).find((entry) => entry.method === 'tempo')!
  return Credential.serialize({ challenge, payload: { hash: TEMPO_HASH, type: 'hash' } })
}

function captureLogs() {
  const logs: string[] = []
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  return logs
}
