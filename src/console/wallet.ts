/**
 * The wallet Privy made for a seller: its balance, and a check of where they want to send from it.
 * Money moves from the browser through Privy, never through this Worker.
 */
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import type { Hono } from 'hono'
import { createPublicClient, encodeFunctionData, erc20Abi, formatUnits, http } from 'viem'
import { base } from 'viem/chains'
import { z } from 'zod'

import { logWarn } from '../log.js'
import type { Bindings } from '../types.js'
import { readSession } from './auth.js'
import {
  type ConsoleContext,
  type ConsoleEnv,
  invalidRequest,
  limit,
  notFound,
  readBody,
  safeDetail,
} from './http.js'
import { checkPayout, parsePayout } from './payout.js'

const BALANCE_PER_MINUTE = 30
const CHECK_PER_MINUTE = 10
const RPC_TIMEOUT_MS = 10_000

export function registerWalletRoutes(app: Hono<ConsoleEnv>) {
  app.get('/wallet', async (c) => {
    const { owner, wallet } = await createdWallet(c)
    await limit(c, `console-wallet:${owner}`, BALANCE_PER_MINUTE)
    return c.json({ address: wallet, usdc: await readUsdc(c.env, wallet) })
  })

  app.post('/wallet/check', async (c) => {
    const { owner, wallet } = await createdWallet(c)
    await limit(c, `console-check:${owner}`, CHECK_PER_MINUTE)
    const body = await readBody(c, z.strictObject({ address: z.string().max(256), confirm: z.literal(true).optional() }))
    const address = parsePayout(body.address, 'send')
    if (address === wallet) throw invalidRequest('That is the wallet you are sending from.', 'payout')
    if (!body.confirm) await checkPayout(c.env, address, 'send')
    return c.json({ address })
  })
}

/** Anyone without one, signed in or not, gets the same 404. */
async function createdWallet(c: ConsoleContext) {
  const session = await readSession(c)
  if (!session?.wallet) throw notFound()
  return { owner: session.owner, wallet: session.wallet }
}

/** A plain decimal, or null when the balance could not be read. */
async function readUsdc(env: Bindings, address: `0x${string}`) {
  if (!env.BASE_RPC_URL) return null
  const client = createPublicClient({
    chain: base,
    transport: http(env.BASE_RPC_URL, { retryCount: 1, timeout: RPC_TIMEOUT_MS }),
  })
  try {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [address] })
    const result: unknown = await client.request({
      method: 'eth_call',
      params: [{ to: USDC_BASE_ADDRESS, data }, 'latest'],
    })
    if (typeof result === 'string' && /^0x[0-9a-fA-F]{64}$/.test(result)) return formatUnits(BigInt(result), 6)
    logWarn('CONSOLE', 'balance read failed error=unreadable reply')
  } catch (error) {
    logWarn('CONSOLE', `balance read failed error=${safeDetail(error)}`)
  }
  return null
}
