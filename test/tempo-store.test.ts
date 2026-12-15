import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Store } from 'mppx/server'

import { type ReplayRedis, createTempoReplayStore } from '../src/tempo-store.js'

/** In-memory ReplayRedis. The Lua scripts are emulated by recognising them. */
function createRedis() {
  const data = new Map<string, { expiresAt?: number; value: string }>()
  const read = (key: string) => {
    const entry = data.get(key)
    if (!entry) return null
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      data.delete(key)
      return null
    }
    return entry.value
  }
  const redis: ReplayRedis & { data: typeof data } = {
    data,
    async del(...keys) {
      for (const key of keys) data.delete(key)
      return keys.length
    },
    async eval(script, keys, args) {
      const key = keys[0]!
      const current = read(key)
      if (script.includes('cjson')) {
        if (current === null) return 0
        const decoded = JSON.parse(current.slice(2)) as { owner?: string }
        if (decoded.owner === args[0]) return data.delete(key) ? 1 : 0
        return 0
      }
      if (args[0] === 'absent' ? current !== null : current !== args[1]) return 0
      if (args[2] === 'del') data.delete(key)
      else data.set(key, { value: args[3]! })
      return 1
    },
    async get(key) {
      return read(key)
    },
    async set(key, value, options) {
      if (options?.nx && read(key) !== null) return null
      data.set(key, {
        expiresAt: options?.px !== undefined ? Date.now() + options.px : options?.pxat,
        value,
      })
      return 'OK'
    },
  }
  return redis
}

describe('tempo replay store', () => {
  it('honors ttlMs on put and stays unexpiring without it', async () => {
    const redis = createRedis()
    const store = createTempoReplayStore(redis)
    const before = Date.now()
    await store.put('ttl' as never, { a: 1 } as never, { ttlMs: 60_000 } as never)
    await store.put('forever' as never, { a: 1 } as never)
    const expiresAt = redis.data.get('ttl')!.expiresAt!
    assert.ok(expiresAt >= before + 60_000 && expiresAt <= Date.now() + 60_000)
    assert.equal(redis.data.get('forever')!.expiresAt, undefined)
  })

  it('round-trips values and deletes them', async () => {
    const store = createTempoReplayStore(createRedis())
    await store.put('k' as never, { a: 1 } as never)
    assert.deepEqual(await store.get('k' as never), { a: 1 })
    await store.delete('k' as never)
    assert.equal(await store.get('k' as never), null)
  })

  it('claims a replay key exactly once and honors ownership on release', async () => {
    const redis = createRedis()
    const store = createTempoReplayStore(redis, 'pimpp:tempo:')
    const key = 'mppx:charge:0xabc' as never
    const expires = Date.now() + 60_000

    assert.equal(await Store.tryClaim(store, key, expires, 'owner-a'), true)
    assert.equal(await Store.tryClaim(store, key, expires, 'owner-b'), false)
    assert.ok(redis.data.has('pimpp:tempo:mppx:charge:0xabc'))

    await Store.releaseClaim(store, key, 'owner-b')
    assert.equal(await Store.tryClaim(store, key, expires, 'owner-b'), false)
    await Store.releaseClaim(store, key, 'owner-a')
    assert.equal(await Store.tryClaim(store, key, expires, 'owner-b'), true)
  })

  it('rejects claims whose expiry has passed', async () => {
    const store = createTempoReplayStore(createRedis())
    assert.equal(await Store.tryClaim(store, 'k' as never, Date.now() - 1), false)
  })

  it('applies update compare-and-swap and retries after a conflict', async () => {
    const redis = createRedis()
    const store = createTempoReplayStore(redis)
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
    const originalGet = redis.get.bind(redis)
    redis.get = async (k) => {
      const value = await originalGet(k)
      if (!raced) {
        raced = true
        await redis.set(k, `m:${JSON.stringify(10)}`)
      }
      return value
    }
    assert.equal(await store.update(key, bump as never), 11)
  })

  it('does not write on noop', async () => {
    const redis = createRedis()
    const store = createTempoReplayStore(redis)
    const result = await store.update('k' as never, (() => ({ op: 'noop', result: 'x' })) as never)
    assert.equal(result, 'x')
    assert.equal(redis.data.size, 0)
  })
})

describe('tempo redis adapter over Upstash REST', () => {
  it('sends PX for puts with ttlMs so the key really expires', async () => {
    const { FakeRedis, createRedisEnv, installFetch } = await import('./helpers/fake-redis.js')
    const { getTempoRedis } = await import('../src/mpp.js')
    const fake = new FakeRedis()
    installFetch(fake)
    const store = createTempoReplayStore(getTempoRedis(createRedisEnv()))
    const before = Date.now()
    await store.put('settled' as never, { a: 1 } as never, { ttlMs: 90_000 } as never)
    const expiresAt = fake.expiresAt('settled')!
    assert.ok(expiresAt >= before + 90_000 && expiresAt <= Date.now() + 90_000)
  })
})
