/**
 * Finds out on chain what happened to an EIP-3009 authorization the facilitator never confirmed.
 * "Used" is also what a cancelled authorization reports, so a charge is claimed only from a
 * transaction that shows the transfer.
 */
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { evm } from 'mppx/server'
import {
  createPublicClient,
  encodeEventTopics,
  getAddress,
  http,
  isAddress,
  pad,
  parseAbi,
  TransactionReceiptNotFoundError,
  toHex,
} from 'viem'
import { base, baseSepolia } from 'viem/chains'

import { logWarn } from '../log.js'
import type { UnknownSettlementRecord } from '../replay.js'
import type { Bindings } from '../types.js'
import { ConsoleError, safeDetail } from './http.js'
import { inferChainId } from './views.js'

const ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])
export const USED_TOPIC = encodeEventTopics({ abi: ABI, eventName: 'AuthorizationUsed' })[0]!
export const CANCELED_TOPIC = encodeEventTopics({ abi: ABI, eventName: 'AuthorizationCanceled' })[0]!
export const TRANSFER_TOPIC = encodeEventTopics({ abi: ABI, eventName: 'Transfer' })[0]!

const SEARCH_BEFORE_SECONDS = 60
const SEARCH_AFTER_SECONDS = 300
const MAX_LOG_RANGE = 200n
const MAX_LOG_RANGES = 12
const MAX_PROBES = 12
/** A search bound this close to the wanted time is good enough. */
const BOUND_SLACK_SECONDS = 30
/** Only sizes the first step back; every step is checked against real timestamps. */
const BLOCKS_PER_SECOND_GUESS = 5

export type CheckOutcome =
  | { outcome: 'not_charged' | 'canceled' | 'used_unverified' }
  | { outcome: 'charged'; transaction: string }
  | { outcome: 'pending'; checkAgainAt: string }

function unavailable() {
  return new ConsoleError(503, 'check_unavailable', 'We cannot check that payment on chain right now.')
}

function chainFor(env: Bindings, record: UnknownSettlementRecord) {
  const chainId = inferChainId(record.currency, record.chainId)
  if (chainId === base.id && env.BASE_RPC_URL) {
    return { chain: base, rpcUrl: env.BASE_RPC_URL, usdc: getAddress(USDC_BASE_ADDRESS) }
  }
  if (chainId === baseSepolia.id) {
    return { chain: baseSepolia, rpcUrl: undefined, usdc: getAddress(evm.assets.baseSepolia.USDC.address) }
  }
  throw unavailable()
}

type Transaction = `0x${string}`

export async function checkSettlement(
  env: Bindings,
  record: UnknownSettlementRecord,
  requestTransaction?: string,
): Promise<CheckOutcome> {
  const { chain, rpcUrl, usdc } = chainFor(env, record)
  if (record.currency.toLowerCase() !== usdc.toLowerCase()) throw unavailable()
  const client = createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 1, timeout: 10_000 }) })
  const payer = getAddress(record.payer)
  const recipient = getAddress(record.recipient)
  const nonce = record.nonce.toLowerCase() as Transaction
  const amount = BigInt(record.amountAtomic)
  const validBefore = Number(record.validBefore)

  let safe: Block
  let used: boolean
  try {
    const block = await client.getBlock({ blockTag: 'safe' })
    safe = { number: block.number, timestamp: Number(block.timestamp) }
    used = await client.readContract({
      abi: ABI,
      address: usdc,
      functionName: 'authorizationState',
      args: [payer, nonce],
      blockNumber: safe.number,
    })
  } catch (error) {
    logWarn('CONSOLE', `settlement check failed error=${safeDetail(error)}`)
    throw unavailable()
  }

  if (!used) {
    // A transfer needs `now < validBefore`: once the safe chain is past it, it can never happen.
    return safe.timestamp >= validBefore
      ? { outcome: 'not_charged' }
      : { outcome: 'pending', checkAgainAt: new Date((validBefore + 60) * 1000).toISOString() }
  }

  /** What one transaction proves about this authorization, or null if nothing. */
  async function prove(transaction: Transaction): Promise<CheckOutcome | null> {
    let receipt
    try {
      receipt = await client.getTransactionReceipt({ hash: transaction })
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return null
      logWarn('CONSOLE', `settlement receipt failed error=${safeDetail(error)}`)
      throw unavailable()
    }
    if (receipt.status !== 'success' || receipt.blockNumber > safe.number) return null
    const logs = receipt.logs.filter((log) => log.address.toLowerCase() === usdc.toLowerCase())
    const has = (...topics: string[]) =>
      logs.some((log) => topics.every((topic, index) => log.topics[index]?.toLowerCase() === topic.toLowerCase()))
    if (has(CANCELED_TOPIC, pad(payer), nonce)) return { outcome: 'canceled' }
    const transferred = logs.some(
      (log) =>
        log.topics[0] === TRANSFER_TOPIC &&
        log.topics[1]?.toLowerCase() === pad(payer).toLowerCase() &&
        log.topics[2]?.toLowerCase() === pad(recipient).toLowerCase() &&
        BigInt(log.data) === amount,
    )
    return has(USED_TOPIC, pad(payer), nonce) && transferred ? { outcome: 'charged', transaction } : null
  }

  const known = [requestTransaction, record.transaction].find(
    (value): value is Transaction => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value),
  )
  if (known) return (await prove(known)) ?? { outcome: 'used_unverified' }

  // Log search is optional: many RPCs refuse it.
  let candidates: Transaction[]
  try {
    const at = Math.floor(Date.parse(record.at) / 1000)
    const getBlock = async (number: bigint): Promise<Block> => {
      const block = await client.getBlock({ blockNumber: number })
      return { number: block.number, timestamp: Number(block.timestamp) }
    }
    const from = (await bracket(getBlock, safe, at - SEARCH_BEFORE_SECONDS, 'before')).number
    const end = Math.min(validBefore, at + SEARCH_AFTER_SECONDS)
    const to = (await bracket(getBlock, safe, end, 'after')).number
    candidates = []
    let start = from
    for (let range = 0; range < MAX_LOG_RANGES && start <= to && candidates.length === 0; range++) {
      const stop = start + MAX_LOG_RANGE - 1n < to ? start + MAX_LOG_RANGE - 1n : to
      const logs = (await client.request({
        method: 'eth_getLogs',
        params: [
          {
            address: usdc,
            fromBlock: toHex(start),
            toBlock: toHex(stop),
            topics: [[USED_TOPIC, CANCELED_TOPIC], pad(payer), nonce],
          },
        ],
      })) as Array<{ transactionHash: Transaction }>
      candidates = logs.map((log) => log.transactionHash)
      start = stop + 1n
    }
  } catch (error) {
    logWarn('CONSOLE', `settlement log search failed error=${safeDetail(error)}`)
    return { outcome: 'used_unverified' }
  }

  for (const candidate of candidates) {
    const proof = await prove(candidate)
    if (proof) return proof
  }
  return { outcome: 'used_unverified' }
}

type Block = { number: bigint; timestamp: number }

/**
 * A block at or before (`before`) or at or after (`after`) a time, by bisection on timestamps with
 * an interpolated guess. Block time is not assumed. After the probe limit the bound is still on the
 * correct side, only looser.
 */
async function bracket(
  getBlock: (number: bigint) => Promise<Block>,
  latest: Block,
  time: number,
  side: 'before' | 'after',
): Promise<Block> {
  if (time >= latest.timestamp) return latest
  let high = latest
  let low: Block | null = null
  let probes = 0
  let step = BigInt(Math.ceil((latest.timestamp - time) * BLOCKS_PER_SECOND_GUESS))

  while (!low && probes < MAX_PROBES) {
    const number = high.number > step ? high.number - step : 0n
    const block = await getBlock(number)
    probes += 1
    if (block.timestamp <= time || number === 0n) {
      low = block
    } else {
      high = block
      const perSecond = Number(latest.number - block.number) / Math.max(1, latest.timestamp - block.timestamp)
      step = BigInt(Math.ceil((block.timestamp - time) * perSecond * 1.1) + 1) * BigInt(probes)
    }
  }
  if (!low) throw new Error('no block found before the payment')

  const closeEnough = () =>
    side === 'before' ? time - low!.timestamp <= BOUND_SLACK_SECONDS : high.timestamp - time <= BOUND_SLACK_SECONDS
  let interpolate = true
  while (probes < MAX_PROBES && !closeEnough() && high.number - low.number > 1n) {
    const span = high.number - low.number
    const fraction = (time - low.timestamp) / Math.max(1, high.timestamp - low.timestamp)
    let number = low.number + (interpolate ? BigInt(Math.floor(Number(span) * fraction)) : span / 2n)
    if (number <= low.number) number = low.number + 1n
    if (number >= high.number) number = high.number - 1n
    const block = await getBlock(number)
    probes += 1
    if (block.timestamp <= time) low = block
    else high = block
    // Fall back to halving when the guess did not narrow much.
    interpolate = high.number - low.number <= span / 2n
  }
  return side === 'before' ? low : high
}
