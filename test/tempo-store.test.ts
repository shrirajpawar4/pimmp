import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Store } from 'mppx/server'

import { getTempoBackend } from '../src/mpp.js'
import { createTempoReplayStore } from '../src/tempo-store.js'
import { TestStore, createStoreEnv, installFetch } from './helpers/test-store.js'

/** The real adapter over a fresh store. */
function createBackend() {
  const data = new TestStore()
  installFetch(data)
  return { ...getTempoBackend(createStoreEnv()), data }
}

describe('tempo replay store', () => {
  it('honors ttlMs on put and stays unexpiring without it', async () => {
    const backend = createBackend()
    const store = createTempoReplayStore(backend)
    const before = Date.now()
    await store.put('ttl' as never, { a: 1 } as never, { ttlMs: 60_000 } as never)
    await store.put('forever' as never, { a: 1 } as never)
    const expiresAt = backend.data.expiresAt('ttl')!
    assert.ok(expiresAt >= before + 60_000 && expiresAt <= Date.now() + 60_000)
    assert.equal(backend.data.store.get('forever')!.expiresAt, undefined)
  })

  it('round-trips values and deletes them', async () => {
    const store = createTempoReplayStore(createBackend())
    await store.put('k' as never, { a: 1 } as never)
    assert.deepEqual(await store.get('k' as never), { a: 1 })
    await store.delete('k' as never)
    assert.equal(await store.get('k' as never), null)
  })

  it('claims a replay key exactly once and honors ownership on release', async () => {
    const backend = createBackend()
    const store = createTempoReplayStore(backend, 'pimpp:tempo:')
    const key = 'mppx:charge:0xabc' as never
    const expires = Date.now() + 60_000

    assert.equal(await Store.tryClaim(store, key, expires, 'owner-a'), true)
    assert.equal(await Store.tryClaim(store, key, expires, 'owner-b'), false)
    assert.ok(backend.data.store.has('pimpp:tempo:mppx:charge:0xabc'))

    await Store.releaseClaim(store, key, 'owner-b')
    assert.equal(await Store.tryClaim(store, key, expires, 'owner-b'), false)
    await Store.releaseClaim(store, key, 'owner-a')
    assert.equal(await Store.tryClaim(store, key, expires, 'owner-b'), true)
  })

  it('rejects claims whose expiry has passed', async () => {
    const store = createTempoReplayStore(createBackend())
    assert.equal(await Store.tryClaim(store, 'k' as never, Date.now() - 1), false)
  })

  it('applies update compare-and-swap and retries after a conflict', async () => {
    const backend = createBackend()
    const store = createTempoReplayStore(backend)
    const key = 'counter' as never
    const bump = (current: unknown) => ({
      op: 'set' as const,
      result: ((current as number | null) ?? 0) + 1,
      value: ((current as number | null) ?? 0) + 1,
    })

    assert.equal(await store.update(key, bump as never), 1)
    assert.equal(await store.update(key, bump as never), 2)

    // Concurrent writer sneaks in between the read and the swap once.
    let raced = false
    const originalGet = backend.get.bind(backend)
    backend.get = async (k) => {
      const value = await originalGet(k)
      if (!raced) {
        raced = true
        await backend.set(k, `m:${JSON.stringify(10)}`)
      }
      return value
    }
    assert.equal(await store.update(key, bump as never), 11)
  })

  it('does not write on noop', async () => {
    const backend = createBackend()
    const store = createTempoReplayStore(backend)
    const result = await store.update('k' as never, (() => ({ op: 'noop', result: 'x' })) as never)
    assert.equal(result, 'x')
    assert.equal(backend.data.store.size, 0)
  })
})

describe('tempo storage adapter', () => {
  it('sends PX for puts with ttlMs so the key really expires', async () => {
    const fake = new TestStore()
    installFetch(fake)
    const store = createTempoReplayStore(getTempoBackend(createStoreEnv()))
    const before = Date.now()
    await store.put('settled' as never, { a: 1 } as never, { ttlMs: 90_000 } as never)
    const expiresAt = fake.expiresAt('settled')!
    assert.ok(expiresAt >= before + 90_000 && expiresAt <= Date.now() + 90_000)
  })
})
