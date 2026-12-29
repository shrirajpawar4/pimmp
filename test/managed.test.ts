import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import app from '../src/index.js'
import {
  MAX_ENDPOINTS_PER_OWNER,
  claimManaged,
  createManaged,
  deleteManaged,
  endpointDocKey,
  endpointDrainKey,
  getDrainSeconds,
  moveManaged,
  ownerIndexKey,
  readDocument,
  resolveEndpoint,
  saveManaged,
  withPricing,
  withTerms,
} from '../src/managed.js'
import { hydrateEndpoint, resolveStoredOwner, updateEndpointEvmOffer, updateEndpointTempoOffer } from '../src/registry.js'
import { OWNER, managedContext, managedRecord, seedManaged, updateManaged } from './helpers/managed-fixtures.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const URL_SEARCH = 'https://pimpp.test/p/managed001/search'

beforeEach(() => {
  console.log = () => {}
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

describe('resolving an endpoint', () => {
  it('treats an unmanaged KV record as active and behaves as before', async () => {
    const { env, kv } = managedContext()
    const { name, status, rev, managedAt, ...unmanaged } = managedRecord()
    kv.store.set(unmanaged.id, JSON.stringify(unmanaged))

    const resolved = await resolveEndpoint(env, unmanaged.id)
    assert.equal(resolved?.status, 'active')
    assert.equal((await app.request(URL_SEARCH, {}, env)).status, 402)
    const statusBody = (await (await app.request('https://pimpp.test/p/managed001/status', {}, env)).json()) as object
    assert.equal('status' in statusBody, false)
  })

  it('prefers the Redis document to a stale KV copy', async () => {
    const { env, kv } = managedContext()
    await seedManaged(env)
    const stale = kv.store.get('managed001')!
    await updateManaged(env, 'managed001', (record) => ({ ...record, status: 'paused' }))
    kv.store.set('managed001', stale)

    assert.equal((await resolveEndpoint(env, 'managed001'))?.status, 'paused')
    assert.equal((await app.request(URL_SEARCH, {}, env)).status, 503)
    const statusBody = (await (await app.request('https://pimpp.test/p/managed001/status', {}, env)).json()) as {
      status?: string
    }
    assert.equal(statusBody.status, 'paused')
  })

  it('answers 503 when the store fails, without falling back or calling the upstream', async () => {
    const { env, redis, upstreamCalls } = managedContext()
    await seedManaged(env)
    redis.fail = () => true

    const response = await app.request(URL_SEARCH, {}, env)
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), '5')
    assert.deepEqual(await response.json(), { error: 'payment service temporarily unavailable' })
    assert.equal(upstreamCalls.length, 0)

    const status = await app.request('https://pimpp.test/p/managed001/status', {}, env)
    assert.equal(status.status, 200)
    assert.equal(((await status.json()) as { callCountPartial?: boolean }).callCountPartial, true)
  })

  it('still honours a pause from the copy if the document is lost', async () => {
    const { env, redis } = managedContext()
    await seedManaged(env, { status: 'paused' })
    redis.store.delete(endpointDocKey('managed001'))
    assert.equal((await resolveEndpoint(env, 'managed001'))?.status, 'paused')
  })

  it('returns null for an unknown id', async () => {
    const { env } = managedContext()
    assert.equal(await resolveEndpoint(env, 'nothing00'), null)
  })
})

describe('managed writes', () => {
  it('lets one of two concurrent saves win', async () => {
    const { env } = managedContext()
    await seedManaged(env)
    const raw = (await readDocument(env, 'managed001'))!
    const record = JSON.parse(raw)
    const results = await Promise.all([
      saveManaged(env, raw, { ...record, name: 'one', rev: 2 }),
      saveManaged(env, raw, { ...record, name: 'two', rev: 2 }),
    ])
    assert.deepEqual(results.sort(), [false, true])
  })

  it('refuses a create past the owner limit and leaves no copy', async () => {
    const { env, redis, kv } = managedContext()
    redis.zsets.set(
      ownerIndexKey(OWNER),
      new Map(Array.from({ length: MAX_ENDPOINTS_PER_OWNER }, (_, index) => [`old${index}`, index])),
    )
    assert.equal(await createManaged(env, managedRecord()), 'limit')
    assert.equal(kv.store.size, 0)
    assert.equal(await readDocument(env, 'managed001'), null)
  })

  it('removes the copy when the save fails', async () => {
    const { env, redis, kv } = managedContext()
    redis.fail = (command) => String(command[0]).toLowerCase() === 'save'
    await assert.rejects(createManaged(env, managedRecord()))
    assert.equal(kv.store.size, 0)
  })

  it('keeps unknown fields and entries through claim and save', async () => {
    const { env, kv } = managedContext()
    const { name, status, rev, managedAt, ...unmanaged } = managedRecord()
    const extra = { method: 'future', recipient: 'x', flag: 1 }
    kv.store.set(
      unmanaged.id,
      JSON.stringify({ ...unmanaged, somethingNew: { a: 1 }, payments: [...unmanaged.payments!, extra] }),
    )
    const claimed = await claimManaged(env, unmanaged.id, OWNER.toLowerCase())
    assert.equal(claimed.kind, 'ok')
    await updateManaged(env, unmanaged.id, (record) => ({ ...record, name: 'renamed' }))

    for (const raw of [await readDocument(env, unmanaged.id), kv.store.get(unmanaged.id)]) {
      const record = JSON.parse(raw!)
      assert.deepEqual(record.somethingNew, { a: 1 })
      assert.deepEqual(record.payments[1], extra)
      assert.equal(record.name, 'renamed')
      assert.equal(record.rev, 2)
    }
  })

  it('succeeds and retries once when the copy cannot be written', async () => {
    const { env, kv } = managedContext()
    await seedManaged(env)
    let puts = 0
    kv.fail = (operation) => operation === 'put' && ++puts > 0
    await updateManaged(env, 'managed001', (record) => ({ ...record, status: 'paused' }))
    assert.equal(puts, 2)
    assert.equal(JSON.parse((await readDocument(env, 'managed001'))!).status, 'paused')
  })

  it('leaves a tombstone without secrets and a drain copy that expires', async () => {
    const { env, redis, kv } = managedContext()
    const record = await seedManaged(env, {
      upstreamHeaders: { authorization: { ciphertext: 'MARKER', iv: 'MARKERIV' } },
      originUrl: 'https://api.example.com/v1?key=MARKERQUERY',
    })
    const raw = (await readDocument(env, record.id))!
    assert.equal(await deleteManaged(env, raw, record), 'ok')

    const tombstone = (await readDocument(env, record.id))!
    assert.doesNotMatch(tombstone, /MARKER/)
    assert.equal(JSON.parse(tombstone).status, 'deleted')
    assert.equal(kv.store.has(record.id), false)
    const expiresIn = redis.expiresAt(endpointDrainKey(record.id))! - Date.now()
    assert.ok(Math.abs(expiresIn - getDrainSeconds(env) * 1000) < 5_000)
  })

  it('does not revive a deleted endpoint when the KV delete fails', async () => {
    const { env, kv } = managedContext()
    const record = await seedManaged(env)
    kv.fail = (operation) => operation === 'delete'
    const raw = (await readDocument(env, record.id))!
    assert.equal(await deleteManaged(env, raw, record), 'cleanup_pending')
    assert.equal(kv.store.has(record.id), true)
    assert.equal((await resolveEndpoint(env, record.id))?.status, 'deleted')
  })

  it('makes the enable scripts refuse managed records', async () => {
    const { env, kv } = managedContext()
    await seedManaged(env)
    const before = kv.store.get('managed001')
    for (const update of [updateEndpointTempoOffer, updateEndpointEvmOffer]) {
      await assert.rejects(
        update(env.ENDPOINTS, 'managed001', { apply: true, recipient: true }),
        /endpoint managed001 is managed in the console; change it there/,
      )
    }
    assert.equal(kv.store.get('managed001'), before)
  })
})

describe('withPricing', () => {
  it('remembers five old prices and refuses a sixth inside the window', () => {
    let record = managedRecord({ priceAtomic: '1000', routePricesAtomic: undefined })
    const now = 1_000_000
    for (let change = 1; change <= 5; change++) {
      record = withPricing(record, { priceAtomic: String(1000 + change) }, now, 360)!
    }
    assert.equal(record.previousPricing!.length, 5)
    assert.equal(withPricing(record, { priceAtomic: '9999' }, now, 360), null)

    const later = withPricing(record, { priceAtomic: '9999' }, now + 361_000, 360)!
    assert.deepEqual(later.previousPricing, [{ priceAtomic: '1005', until: now + 361_000 + 360_000 }])
  })

  it('does nothing when the pricing is the same', () => {
    const record = managedRecord({ routePricesAtomic: { '/a': '1', '/b': '2' } })
    assert.equal(withPricing(record, { routePricesAtomic: { '/b': '2', '/a': '1' } }, 0, 360), record)
  })
})

const ACCOUNT = { type: 'account' as const, chainId: 8453, address: `acct_${'ab'.repeat(16)}` }

describe('account endpoints', () => {
  it('keeps the account id and the change time out of the KV copy', async () => {
    const { env, kv } = managedContext()
    await seedManaged(env, { owner: ACCOUNT, payoutChangedAt: 5 })
    const copy = kv.store.get('managed001')!
    assert.ok(!copy.includes(ACCOUNT.address))
    assert.ok(!copy.includes('payoutChangedAt'))
    assert.equal(JSON.parse(copy).owner.address, 'account')
    await updateManaged(env, 'managed001', (record) => ({ ...record, name: 'again' }))
    assert.ok(!kv.store.get('managed001')!.includes(ACCOUNT.address))
    assert.equal(JSON.parse((await readDocument(env, 'managed001'))!).owner.address, ACCOUNT.address)
  })

  it('never gives the KV copy of an account endpoint to the wallet it pays', async () => {
    const { env, redis } = managedContext()
    await seedManaged(env, { owner: ACCOUNT })
    redis.store.delete(endpointDocKey('managed001'))
    assert.deepEqual(await claimManaged(env, 'managed001', OWNER), { kind: 'not_found' })
    assert.deepEqual(await moveManaged(env, 'managed001', OWNER, ACCOUNT), { kind: 'not_found' })
    assert.equal(await readDocument(env, 'managed001'), null)
  })

  it('is still read by the owner resolution an older Worker uses', async () => {
    const { env } = managedContext()
    const record = managedRecord({ owner: ACCOUNT })
    assert.deepEqual(resolveStoredOwner(record, []), ACCOUNT)
    assert.deepEqual((await hydrateEndpoint(env, record)).owner, ACCOUNT)
  })

  it('moves once, keeping everything else, and fixes both lists', async () => {
    const { env, redis, kv } = managedContext()
    const extra = { method: 'future', recipient: 'x' }
    const before = managedRecord()
    await seedManaged(env, { payments: [...before.payments!, extra] as never, previousPricing: [], status: 'paused' })
    const seeded = JSON.parse((await readDocument(env, 'managed001'))!)

    const result = await moveManaged(env, 'managed001', OWNER.toLowerCase(), ACCOUNT)
    assert.equal(result.kind, 'ok')
    const after = JSON.parse((await readDocument(env, 'managed001'))!)
    assert.deepEqual(after, { ...seeded, owner: ACCOUNT, rev: 2 })
    assert.equal(redis.zsets.get(ownerIndexKey(OWNER)), undefined)
    assert.deepEqual([...redis.zsets.get(ownerIndexKey(ACCOUNT.address))!.keys()], ['managed001'])
    assert.equal(JSON.parse(kv.store.get('managed001')!).owner.address, 'account')
    assert.equal((await moveManaged(env, 'managed001', OWNER, ACCOUNT)).kind, 'not_owner')
  })

  it('answers limit, deleted and conflict without moving', async () => {
    const full = managedContext()
    await seedManaged(full.env)
    full.redis.zsets.set(
      ownerIndexKey(ACCOUNT.address),
      new Map(Array.from({ length: MAX_ENDPOINTS_PER_OWNER }, (_, index) => [`old${index}`, index])),
    )
    assert.equal((await moveManaged(full.env, 'managed001', OWNER, ACCOUNT)).kind, 'limit')
    assert.deepEqual([...full.redis.zsets.get(ownerIndexKey(OWNER))!.keys()], ['managed001'])

    const gone = managedContext()
    const record = await seedManaged(gone.env)
    await deleteManaged(gone.env, (await readDocument(gone.env, record.id))!, record)
    assert.equal((await moveManaged(gone.env, record.id, OWNER, ACCOUNT)).kind, 'deleted')
    assert.equal((await moveManaged(gone.env, record.id, ACCOUNT.address, ACCOUNT)).kind, 'not_found')

    const busy = managedContext()
    await seedManaged(busy.env)
    let saves = 0
    busy.redis.fail = (command) => {
      if (command[0] !== 'save') return false
      // Another write lands just before each save.
      saves += 1
      const entry = busy.redis.store.get(endpointDocKey('managed001'))!
      entry.value = JSON.stringify({ ...JSON.parse(entry.value), rev: 100 + saves })
      return false
    }
    assert.equal((await moveManaged(busy.env, 'managed001', OWNER, ACCOUNT)).kind, 'conflict')
    assert.equal(saves, 3)
  })

  it('records the old recipient in a single entry when price and payee change together', () => {
    const record = managedRecord()
    const payments = record.payments!.map((entry) => ({ ...entry, recipient: `0x${'3'.repeat(40)}` }))
    const next = withTerms(record, { pricing: { priceAtomic: '5' }, payments: payments as never }, 0, 360)!
    assert.deepEqual(next.previousPricing, [
      { routePricesAtomic: { '/search': '10000' }, payTo: OWNER, until: 360_000 },
    ])
    assert.equal(next.priceAtomic, '5')
    assert.equal(next.routePricesAtomic, undefined)
  })
})
