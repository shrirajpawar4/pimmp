/** Refunds owed and unclear payments. All of it works after the endpoint is deleted. */
import type { Hono } from 'hono'
import { isAddress } from 'viem'
import { z } from 'zod'

import { logError } from '../log.js'
import { MOVE_SCRIPT } from '../managed.js'
import {
  MAX_REFUND_RECORDS,
  type RefundOwedRecord,
  type UnknownSettlementRecord,
  getRawRedis,
  incrementRefundOwedCalls,
  recordPayment,
  refundListKey,
  unknownSettlementListKey,
} from '../replay.js'
import type { Bindings, ResolvedRecord } from '../types.js'
import { requireSession } from './auth.js'
import { toWireMethod } from './config.js'
import { CHECK_PER_MINUTE, loadOwned } from './endpoints.js'
import {
  ConsoleError,
  type ConsoleContext,
  type ConsoleEnv,
  guard,
  limit,
  readBody,
  safeDetail,
  sha256Hex,
} from './http.js'
import { checkSettlement } from './settlement-check.js'
import {
  addressUrl,
  inferChainId,
  isAtomic,
  money,
  parseEntry,
  resolvedListKey,
  transactionUrl,
} from './views.js'

const OPEN_SHOWN = 200
const RESOLVED_SHOWN = 50
const MAX_RESOLVED_RECORDS = 1000
const READ_PER_MINUTE = 120
const WRITE_PER_MINUTE = 30
const transactionSchema = z.strictObject({
  transaction: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
})

const isBase = (value: RefundOwedRecord | UnknownSettlementRecord) =>
  isAtomic(value.amountAtomic) &&
  typeof value.currency === 'string' &&
  typeof value.route === 'string' &&
  typeof value.at === 'string'

const isRefund = (value: RefundOwedRecord) => isBase(value)

const isUnclear = (value: UnknownSettlementRecord) =>
  isBase(value) &&
  typeof value.payer === 'string' &&
  isAddress(value.payer, { strict: false }) &&
  typeof value.recipient === 'string' &&
  isAddress(value.recipient, { strict: false }) &&
  typeof value.nonce === 'string' &&
  /^0x[0-9a-fA-F]{64}$/.test(value.nonce) &&
  typeof value.validBefore === 'string' &&
  // Unix seconds that still make a date.
  /^\d{1,11}$/.test(value.validBefore)

const isResolved = (value: ResolvedRecord) =>
  Boolean(value.record) && isBase(value.record) && typeof value.resolution === 'string'

export function registerIssueRoutes(app: Hono<ConsoleEnv>) {
  app.get('/endpoints/:id/issues', async (c) => {
    const id = await owned(c, 'console-read', READ_PER_MINUTE)
    const [refunds, unclear, resolved] = await guard(() => {
      const redis = getRawRedis(c.env)
      return Promise.all([
        redis.lrange<string>(refundListKey(id), 0, OPEN_SHOWN - 1),
        redis.lrange<string>(unknownSettlementListKey(id), 0, OPEN_SHOWN - 1),
        redis.lrange<string>(resolvedListKey(id), 0, RESOLVED_SHOWN - 1),
      ])
    })
    return c.json({
      refunds: await views(refunds, 'refunds', isRefund, refundView),
      unclear: await views(unclear, 'unclear', isUnclear, unclearView),
      resolved: await views(resolved, 'resolved', isResolved, resolvedView),
    })
  })

  app.post('/endpoints/:id/refunds/:issueId/resolve', async (c) => {
    const id = await owned(c, 'console-write', WRITE_PER_MINUTE)
    const { transaction } = await readBody(c, transactionSchema)
    const { raw, record } = await findIssue(c.env, refundListKey(id), c.req.param('issueId'), isRefund)
    const moved = await move(c.env, refundListKey(id), resolvedListKey(id), raw, {
      at: new Date().toISOString(),
      resolution: 'refunded',
      source: 'refund',
      record,
      ...(transaction ? { transaction } : {}),
    } satisfies ResolvedRecord, MAX_RESOLVED_RECORDS, false)
    if (moved !== 1) throw issueNotFound()
    return c.json({ resolved: true })
  })

  app.post('/endpoints/:id/unclear/:issueId/check', async (c) => {
    const id = await owned(c, 'console-check', CHECK_PER_MINUTE)
    const { transaction } = await readBody(c, transactionSchema)
    const source = unknownSettlementListKey(id)
    const { raw, record } = await findIssue(c.env, source, c.req.param('issueId'), isUnclear)
    const result = await checkSettlement(c.env, record, transaction)

    if (result.outcome === 'not_charged' || result.outcome === 'canceled') {
      const resolved: ResolvedRecord = {
        at: new Date().toISOString(),
        resolution: result.outcome,
        source: 'unclear',
        record,
      }
      if ((await move(c.env, source, resolvedListKey(id), raw, resolved, MAX_RESOLVED_RECORDS, false)) !== 1) {
        throw issueNotFound()
      }
    } else if (result.outcome === 'charged') {
      await oweRefund(c.env, id, raw, record, result.transaction)
    }
    return c.json(result)
  })
}

async function owned(c: ConsoleContext, scope: string, perMinute: number) {
  const { address } = await requireSession(c)
  await limit(c, `${scope}:${address.toLowerCase()}`, perMinute)
  const { record } = await loadOwned(c.env, c.req.param('id'), address)
  return record.id
}

/** A charged authorization that was never delivered becomes a refund the seller owes. */
async function oweRefund(
  env: Bindings,
  id: string,
  raw: string,
  record: UnknownSettlementRecord,
  transaction: string,
) {
  const chainId = inferChainId(record.currency, record.chainId)!
  const refund: RefundOwedRecord = {
    amountAtomic: record.amountAtomic,
    at: record.at,
    currency: record.currency,
    payer: record.payer,
    recipient: record.recipient,
    reference: transaction,
    route: record.route,
    upstreamStatus: 'settlement-unknown',
    chainId,
    method: 'evm',
  }
  // Refused when full, so no owed refund is ever dropped.
  const moved = await move(env, unknownSettlementListKey(id), refundListKey(id), raw, refund, MAX_REFUND_RECORDS, true)
  if (moved === -1) {
    throw new ConsoleError(409, 'refund_list_full', 'Resolve some refunds first, then check this payment again.')
  }
  if (moved !== 1) throw issueNotFound()
  try {
    await incrementRefundOwedCalls(env, id)
    await recordPayment(env, id, {
      at: record.at,
      method: 'evm',
      route: record.route,
      amountAtomic: record.amountAtomic,
      currency: record.currency,
      chainId,
      outcome: 'refund-owed',
      payer: record.payer,
      reference: transaction,
    })
  } catch (error) {
    logError('EARNINGS', `record failed id=${id} error=${safeDetail(error)}`)
  }
}

/** 1 moved, 0 another request won, -1 the destination is full. */
async function move(
  env: Bindings,
  from: string,
  to: string,
  raw: string,
  next: object,
  cap: number,
  refuseWhenFull: boolean,
) {
  const result = await guard(() =>
    getRawRedis(env).eval<string[], number>(
      MOVE_SCRIPT,
      [from, to],
      [raw, JSON.stringify(next), String(cap), refuseWhenFull ? '1' : '0'],
    ),
  )
  return Number(result)
}

function issueNotFound() {
  return new ConsoleError(404, 'issue_not_found', 'That item is no longer open.')
}

async function findIssue<T>(
  env: Bindings,
  key: string,
  issueId: string | undefined,
  isValid: (value: T) => boolean,
) {
  if (!issueId || !/^[a-f0-9]{64}$/.test(issueId)) throw issueNotFound()
  const entries = await guard(() => getRawRedis(env).lrange<string>(key, 0, -1))
  for (const raw of entries) {
    if ((await sha256Hex(raw)) !== issueId) continue
    const record = parseEntry<T>(raw, isValid, key)
    if (record) return { raw, record }
    break
  }
  throw issueNotFound()
}

/** Ids are the hash of the exact stored entry; malformed entries are skipped. */
async function views<T, V>(
  entries: string[],
  list: string,
  isValid: (value: T) => boolean,
  build: (id: string, record: T) => V,
) {
  const out: V[] = []
  for (const raw of entries) {
    const record = parseEntry<T>(raw, isValid, list)
    if (record) out.push(build(await sha256Hex(raw), record))
  }
  return out
}

function refundView(id: string, record: RefundOwedRecord) {
  const chainId = inferChainId(record.currency, record.chainId)
  const referenceUrl = transactionUrl(chainId, record.reference)
  return {
    ...money(record.amountAtomic, record.currency, record.chainId),
    id,
    at: record.at,
    route: record.route,
    upstreamStatus: record.upstreamStatus,
    ...(record.method ? { method: toWireMethod(record.method) } : {}),
    ...(record.payer ? { payer: record.payer } : {}),
    ...(record.reference ? { reference: record.reference } : {}),
    ...(referenceUrl ? { referenceUrl } : {}),
  }
}

function unclearView(id: string, record: UnknownSettlementRecord) {
  const payerUrl = addressUrl(inferChainId(record.currency, record.chainId), record.payer)
  return {
    ...money(record.amountAtomic, record.currency, record.chainId),
    id,
    at: record.at,
    route: record.route,
    payer: record.payer,
    validBefore: new Date(Number(record.validBefore) * 1000).toISOString(),
    ...(record.transaction ? { transaction: record.transaction } : {}),
    ...(payerUrl ? { payerUrl } : {}),
  }
}

function resolvedView(id: string, resolved: ResolvedRecord) {
  const { record } = resolved
  const transactionLink = transactionUrl(inferChainId(record.currency, record.chainId), resolved.transaction)
  return {
    ...money(record.amountAtomic, record.currency, record.chainId),
    id,
    at: resolved.at,
    route: record.route,
    source: resolved.source,
    resolution: resolved.resolution,
    ...(record.payer ? { payer: record.payer } : {}),
    ...(resolved.transaction ? { transaction: resolved.transaction } : {}),
    ...(transactionLink ? { transactionUrl: transactionLink } : {}),
  }
}
