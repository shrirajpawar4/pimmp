import { getAddress } from 'viem'

import { createManaged, readDocument, saveManaged } from '../../src/managed.js'
import { createDefaultUsdcBasePayment } from '../../src/payments/usdc-base.js'
import { createWalletOwner, toLegacyPaymentMirror } from '../../src/registry.js'
import type { Bindings, EndpointPaymentEntry, ManagedRecord } from '../../src/types.js'
import { FakeKv } from './fake-kv.js'
import { TestStore, createStoreEnv, installFetch } from './test-store.js'

export const OWNER = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')

export function managedRecord(overrides: Partial<ManagedRecord> = {}): ManagedRecord {
  const usdc = createDefaultUsdcBasePayment(OWNER)
  const payments: EndpointPaymentEntry[] = (overrides.payments as EndpointPaymentEntry[]) ?? [usdc]
  return {
    callCount: 0,
    createdAt: 1,
    id: 'managed001',
    originUrl: 'https://api.example.com/v1',
    owner: createWalletOwner(usdc),
    payment: toLegacyPaymentMirror(payments),
    payments,
    routePricesAtomic: { '/search': '10000' },
    name: 'My API',
    status: 'active',
    rev: 1,
    managedAt: 1,
    ...overrides,
  }
}

export function managedContext(
  overrides: Partial<Bindings> = {},
  upstream: (request: Request) => Promise<Response> | Response = () => new Response('ok'),
) {
  const redis = new TestStore()
  const kv = new FakeKv()
  const env = createStoreEnv({ ENDPOINTS: kv.namespace, ...overrides })
  const { upstreamCalls } = installFetch(redis, upstream)
  return { redis, kv, env, upstreamCalls }
}

export async function seedManaged(env: Bindings, overrides: Partial<ManagedRecord> = {}) {
  const record = managedRecord(overrides)
  if ((await createManaged(env, record)) !== 'ok') throw new Error('seed failed')
  return record
}

/** Writes a change the way the console does: compare-and-swap, rev +1. */
export async function updateManaged(
  env: Bindings,
  id: string,
  change: (record: ManagedRecord) => ManagedRecord,
) {
  const raw = (await readDocument(env, id))!
  const current = JSON.parse(raw) as ManagedRecord
  const next = { ...change(current), rev: current.rev + 1 }
  if (!(await saveManaged(env, raw, next))) throw new Error('update lost a race')
  return next
}
