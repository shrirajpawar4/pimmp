import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { Challenge, Credential } from 'mppx'

import app from '../src/index.js'
import { deleteManaged, endpointDrainKey, readDocument, withPricing } from '../src/managed.js'
import { usdcBaseAdapter } from '../src/payments/index.js'
import type { ManagedRecord, Pricing } from '../src/types.js'
import { managedContext, seedManaged, updateManaged } from './helpers/managed-fixtures.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const originalError = console.error
const BASE = 'https://pimpp.test/p/managed001'
const TXID = `0x${'ab'.repeat(32)}`
const BAD_TXID = `0x${'ee'.repeat(32)}`

beforeEach(() => {
  console.log = () => {}
  console.error = () => {}
  mock.method(usdcBaseAdapter, 'verifyTransfer', async ({ txid }: { txid: string }) => ({
    valid: txid !== BAD_TXID,
  }))
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
  console.error = originalError
})

type Env = ReturnType<typeof managedContext>['env']

async function quote(env: Env, path = '/search') {
  const response = await app.request(`${BASE}${path}`, {}, env)
  assert.equal(response.status, 402)
  return Challenge.fromResponse(response)
}

function credential(challenge: Challenge.Challenge, txid = TXID) {
  return Credential.serialize({ challenge, payload: { txid } })
}

/** The same challenge presented under the pre-rename method id. */
function legacyCredential(challenge: Challenge.Challenge, txid = TXID) {
  return credential({ ...challenge, method: 'usdc-base' } as Challenge.Challenge, txid)
}

function pay(env: Env, authorization: string, path = '/search') {
  return app.request(`${BASE}${path}`, { headers: { authorization } }, env)
}

function reprice(env: Env, pricing: Pricing, now = Date.now()) {
  return updateManaged(env, 'managed001', (record) => withPricing(record, pricing, now, 360)!)
}

async function remove(env: Env) {
  const raw = (await readDocument(env, 'managed001'))!
  assert.equal(await deleteManaged(env, raw, JSON.parse(raw) as ManagedRecord), 'ok')
}

function amount(response: Response) {
  return (Challenge.fromResponse(response).request as { amount: string }).amount
}

describe('price changes and paid usdcbase buyers', () => {
  it('delivers an old-price credential once', async () => {
    const { env, upstreamCalls } = managedContext()
    await seedManaged(env)
    const old = credential(await quote(env))
    await reprice(env, { routePricesAtomic: { '/search': '20000' } })

    const first = await pay(env, old)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('x-pimpp-payment-status'), 'consumed')

    const second = await pay(env, old)
    assert.equal(second.status, 402)
    assert.equal(amount(second), '20000')
    assert.equal(upstreamCalls.length, 1)
  })

  it('refuses an old price after its window', async () => {
    const { env, upstreamCalls } = managedContext()
    await seedManaged(env)
    const old = credential(await quote(env))
    await reprice(env, { routePricesAtomic: { '/search': '20000' } }, Date.now() - 361_000)

    const response = await pay(env, old)
    assert.equal(response.status, 402)
    assert.equal(amount(response), '20000')
    assert.equal(upstreamCalls.length, 0)
  })

  for (const [name, build] of [
    ['usdcbase', credential],
    ['usdc-base', legacyCredential],
  ] as const) {
    it(`never answers an old ${name} quote with a new quote at the old price`, async () => {
      const { env, redis, upstreamCalls } = managedContext()
      await seedManaged(env)
      const challenge = await quote(env)
      await reprice(env, { routePricesAtomic: { '/search': '20000' } })
      redis.commands.length = 0

      const response = await pay(env, build(challenge, BAD_TXID))
      assert.equal(response.status, 402)
      assert.equal(amount(response), '20000')
      const stored = redis.commands.filter(
        (command) => String(command[0]).toLowerCase() === 'set' && String(command[1]).startsWith('challenge:'),
      )
      assert.equal(stored.length, 1)
      assert.equal(upstreamCalls.length, 0)
    })
  }

  it('never re-quotes the old price for a forged challenge id', async () => {
    const { env, upstreamCalls } = managedContext()
    await seedManaged(env)
    const challenge = await quote(env)
    await reprice(env, { routePricesAtomic: { '/search': '20000' } })

    const response = await pay(env, credential({ ...challenge, id: 'x'.repeat(43) }))
    assert.equal(response.status, 402)
    assert.equal(amount(response), '20000')
    assert.equal(upstreamCalls.length, 0)
  })

  it('gives an unpaid request the new price', async () => {
    const { env } = managedContext()
    await seedManaged(env)
    await reprice(env, { routePricesAtomic: { '/search': '20000' } })
    assert.equal(amount(await app.request(`${BASE}/search`, {}, env)), '20000')
  })

  it('accepts the legacy usdc-base credential through an older view', async () => {
    const { env } = managedContext()
    await seedManaged(env)
    const old = legacyCredential(await quote(env))
    await reprice(env, { routePricesAtomic: { '/search': '20000' } })

    const response = await pay(env, old)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-pimpp-payment-status'), 'consumed')
  })
})

describe('a cheap route cannot buy a dearer one', () => {
  const routes = { '/': '1000', '/search': '50000' }
  for (const [name, build] of [
    ['usdcbase', credential],
    ['usdc-base', legacyCredential],
  ] as const) {
    it(`with a ${name} credential, before and after a change of pricing mode`, async () => {
      const { env, upstreamCalls } = managedContext()
      await seedManaged(env, { routePricesAtomic: routes })
      const cheap = build(await quote(env, ''))

      assert.equal((await pay(env, cheap)).status, 402)
      await reprice(env, { priceAtomic: '90000' })
      assert.equal((await pay(env, cheap)).status, 402)
      await reprice(env, { routePricesAtomic: { '/search': '70000' } })
      assert.equal((await pay(env, cheap)).status, 402)
      assert.equal(upstreamCalls.length, 0)
    })
  }
})

describe('paused endpoints', () => {
  const pause = (env: Env) =>
    updateManaged(env, 'managed001', (record) => ({ ...record, status: 'paused' }))

  it('answers an unpaid request 503 with no challenge and stores nothing', async () => {
    const { env, redis } = managedContext()
    await seedManaged(env)
    await pause(env)
    redis.commands.length = 0

    const response = await app.request(`${BASE}/search`, {}, env)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'endpoint paused' })
    for (const header of ['retry-after', 'www-authenticate', 'payment-required']) {
      assert.equal(response.headers.get(header), null, header)
    }
    assert.equal(redis.commands.filter((command) => String(command[0]).toLowerCase() !== 'get').length, 0)
  })

  it('delivers a quoted usdcbase payment, and a bad one gets no new quote', async () => {
    const { env } = managedContext()
    await seedManaged(env)
    const challenge = await quote(env)
    await pause(env)

    const bad = await pay(env, credential(challenge, BAD_TXID))
    assert.equal(bad.status, 503)
    assert.equal(bad.headers.get('www-authenticate'), null)
    assert.equal((await pay(env, credential(challenge))).status, 200)
  })

  for (const [name, overrides, payments, header] of [
    ['x402', { X402_ENABLED: 'true', X402_NETWORK: 'testnet' }, 'evm', 'payment-signature'],
    ['tempo', { TEMPO_ENABLED: 'true' }, 'tempo', 'authorization'],
  ] as const) {
    it(`never settles a ${name} credential`, async () => {
      const { env, redis, upstreamCalls } = managedContext(overrides)
      const base = await seedManaged(env)
      await updateManaged(env, base.id, (record) => ({
        ...record,
        payments: [...record.payments!, { method: payments, recipient: record.owner.address }],
      }))
      const unpaid = await app.request(`${BASE}/search`, {}, env)
      const challenge = Challenge.fromResponseList(unpaid).find((entry) => entry.method === payments)!
      await pause(env)
      redis.commands.length = 0

      const value =
        header === 'authorization'
          ? Credential.serialize({ challenge, payload: { type: 'transaction', signature: '0x12' } })
          : Buffer.from('{}').toString('base64')
      const response = await app.request(`${BASE}/search`, { headers: { [header]: value } }, env)

      assert.equal(response.status, 503)
      assert.deepEqual(await response.json(), { error: 'endpoint paused' })
      // No settlement claim, no facilitator or RPC call, no upstream call.
      assert.equal(redis.commands.filter((command) => String(command[0]).toLowerCase() !== 'get').length, 0)
      assert.equal(upstreamCalls.length, 0)
    })
  }
})

describe('deleted endpoints', () => {
  it('answers 410', async () => {
    const { env } = managedContext()
    await seedManaged(env)
    await remove(env)
    for (const path of ['/search', '/status']) {
      const response = await app.request(`${BASE}${path}`, {}, env)
      assert.equal(response.status, 410)
      assert.deepEqual(await response.json(), { error: 'endpoint deleted' })
    }
  })

  it('serves a quoted payment during the drain only', async () => {
    const { env, redis, upstreamCalls } = managedContext()
    await seedManaged(env)
    const challenge = await quote(env)
    await remove(env)
    assert.equal((await pay(env, credential(challenge))).status, 200)

    redis.store.delete(endpointDrainKey('managed001'))
    const late = await pay(env, credential(challenge, `0x${'cd'.repeat(32)}`))
    assert.equal(late.status, 410)
    assert.equal(upstreamCalls.length, 1)
  })

  it('stays stopped when the KV copy survives', async () => {
    const { env, kv } = managedContext()
    await seedManaged(env)
    const copy = kv.store.get('managed001')!
    await remove(env)
    kv.store.set('managed001', copy)
    assert.equal((await app.request(`${BASE}/search`, {}, env)).status, 410)
  })
})
