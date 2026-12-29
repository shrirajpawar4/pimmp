/**
 * Wallet sign-in (EIP-4361). The server builds and stores the message, so domain, chain, address,
 * expiry and nonce are bound by construction. Sessions are opaque and stored hashed.
 */
import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { createPublicClient, getAddress, http, isAddress, verifyMessage, zeroAddress } from 'viem'
import { base } from 'viem/chains'
import { createSiweMessage, generateSiweNonce } from 'viem/siwe'
import { z } from 'zod'

import { logWarn } from '../log.js'
import { type Command, execute, executeOne } from '../store.js'
import type { Bindings } from '../types.js'
import {
  ConsoleError,
  type ConsoleContext,
  type ConsoleEnv,
  guard,
  invalidRequest,
  limit,
  readBody,
  safeDetail,
  sha256Hex,
} from './http.js'

const COOKIE = 'pimpp_session'
export const SESSION_TTL_SECONDS = 12 * 60 * 60
export const NONCE_TTL_SECONDS = 5 * 60
const AUTH_PER_MINUTE = 20
const WRITE_PER_MINUTE = 30
const STATEMENT = 'Sign in to pimpp as the owner of this wallet. This costs nothing and moves no money.'
const COOKIE_PATTERN = /^[a-f0-9]{40}\.[A-Za-z0-9_-]{43}$/

type SessionRecord = { address: string; createdAt: number; expiresAt: number; epoch: number }

const nonceKey = (nonce: string) => `pimpp:console:nonce:${nonce}`
const epochKey = (address: string) => `pimpp:console:epoch:${address.toLowerCase()}`
const sessionKey = async (value: string) => `pimpp:console:session:${await sha256Hex(value)}`

export function registerAuthRoutes(app: Hono<ConsoleEnv>) {
  app.get('/session', async (c) => {
    const session = await readSession(c)
    return c.json(session ?? { address: null })
  })

  app.post('/auth/challenge', async (c) => {
    await limit(c, `console-auth:${clientIp(c)}`, AUTH_PER_MINUTE)
    const body = await readBody(c, z.strictObject({ address: z.string() }))
    if (!isAddress(body.address, { strict: false }) || body.address.toLowerCase() === zeroAddress) {
      throw invalidRequest('That is not a wallet address.')
    }
    const address = getAddress(body.address.toLowerCase())
    const { consoleHost, consoleOrigin } = c.get('config')
    const nonce = generateSiweNonce()
    const issuedAt = new Date()
    const expiresAt = issuedAt.getTime() + NONCE_TTL_SECONDS * 1000
    const message = createSiweMessage({
      address,
      chainId: base.id,
      domain: consoleHost,
      expirationTime: new Date(expiresAt),
      issuedAt,
      nonce,
      statement: STATEMENT,
      uri: consoleOrigin,
      version: '1',
    })
    await guard(() =>
      execute(
        c.env,
        [['set', nonceKey(nonce), JSON.stringify({ address, message }), { ex: NONCE_TTL_SECONDS }]],
        { unpaid: true },
      ),
    )
    return c.json({ nonce, message, expiresAt })
  })

  app.post('/auth/verify', async (c) => {
    await limit(c, `console-auth:${clientIp(c)}`, AUTH_PER_MINUTE)
    const body = await readBody(
      c,
      z.strictObject({
        nonce: z.string().regex(/^[a-f0-9]{96}$/),
        signature: z.string().max(8192).regex(/^0x[0-9a-fA-F]*$/),
      }),
    )
    // Consumed before verification: each nonce gets exactly one attempt.
    const stored = await guard(() =>
      executeOne<string | null>(c.env, ['getdel', nonceKey(body.nonce)]),
    )
    if (stored === null) {
      throw new ConsoleError(401, 'nonce_invalid', 'That sign-in request has expired. Start again.')
    }
    const { address, message } = JSON.parse(stored) as { address: `0x${string}`; message: string }
    const result = await verifySignature(c.env, address, message, body.signature as `0x${string}`)
    if (result === 'unavailable') {
      throw new ConsoleError(
        503,
        'verification_unavailable',
        'We could not check that signature right now. Try again shortly.',
      )
    }
    if (result === 'invalid') {
      throw new ConsoleError(
        401,
        'signature_invalid',
        'That signature does not match. A smart wallet must already have been used on Base.',
      )
    }

    const previous = readCookie(c)
    const value = `${address.slice(2).toLowerCase()}.${randomToken()}`
    const session = await guard(async () => {
      const createdAt = Date.now()
      const record: SessionRecord = {
        address,
        createdAt,
        expiresAt: createdAt + SESSION_TTL_SECONDS * 1000,
        epoch: Number((await executeOne<string | null>(c.env, ['get', epochKey(address)])) ?? 0),
      }
      const commands: Command[] = [
        ['set', await sessionKey(value), JSON.stringify(record), { ex: SESSION_TTL_SECONDS }],
      ]
      if (previous) commands.push(['del', await sessionKey(previous)])
      await execute(c.env, commands)
      return record
    })
    setCookie(c, COOKIE, value, { ...cookieOptions, maxAge: SESSION_TTL_SECONDS })
    return c.json({ address, expiresAt: session.expiresAt })
  })

  app.post('/auth/logout', async (c) => {
    const { address } = await requireSession(c)
    await limit(c, `console-write:${address.toLowerCase()}`, WRITE_PER_MINUTE)
    const { everywhere } = await readBody(c, z.strictObject({ everywhere: z.boolean().optional() }))
    const value = readCookie(c)!
    await guard(async () => {
      const commands: Command[] = everywhere ? [['incr', epochKey(address)]] : []
      commands.push(['del', await sessionKey(value)])
      await execute(c.env, commands)
    })
    deleteCookie(c, COOKIE, cookieOptions)
    return c.json({ address: null })
  })
}

/** `__Host-` cookie: host-only on the API host, which is why `/g` must never forward it. */
const cookieOptions = {
  httpOnly: true,
  path: '/',
  prefix: 'host',
  sameSite: 'Strict',
  secure: true,
} as const

export async function requireSession(c: ConsoleContext) {
  const session = await readSession(c)
  if (!session) throw new ConsoleError(401, 'not_signed_in', 'Sign in with your wallet first.')
  return session
}

async function readSession(c: ConsoleContext) {
  const value = readCookie(c)
  if (!value) return null
  const prefix = `0x${value.slice(0, 40)}`
  const [raw, epoch] = (await guard(async () =>
    execute(c.env, [
      ['get', await sessionKey(value)],
      ['get', epochKey(prefix)],
    ]),
  )) as [string | null, string | null]
  if (raw === null) return null
  const session = JSON.parse(raw) as SessionRecord
  if (
    session.expiresAt <= Date.now() ||
    session.address.toLowerCase() !== prefix ||
    session.epoch !== Number(epoch ?? 0)
  ) {
    return null
  }
  return { address: session.address, expiresAt: session.expiresAt }
}

function readCookie(c: ConsoleContext) {
  const value = getCookie(c, COOKIE, 'host')
  return value && COOKIE_PATTERN.test(value) ? value : null
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function clientIp(c: ConsoleContext) {
  return c.req.header('cf-connecting-ip') ?? 'unknown'
}

/**
 * Ordinary wallets are checked locally. Otherwise only a contract already deployed on Base is
 * accepted: the same address on another chain may not be controlled by the same owner here.
 */
async function verifySignature(
  env: Bindings,
  address: `0x${string}`,
  message: string,
  signature: `0x${string}`,
): Promise<'ok' | 'invalid' | 'unavailable'> {
  try {
    if (await verifyMessage({ address, message, signature })) return 'ok'
  } catch {
    // Not an ECDSA signature.
  }
  if (!env.BASE_RPC_URL) return 'invalid'
  // viem reports a failed eth_call as an invalid signature, so watch the transport for outages.
  let rpcFailed = false
  const transport = http(env.BASE_RPC_URL, { retryCount: 1, timeout: 10_000 })
  const client = createPublicClient({
    chain: base,
    transport: (options) => {
      const inner = transport(options)
      return {
        ...inner,
        request: (async (args, requestOptions) => {
          try {
            return await inner.request(args, requestOptions)
          } catch (error) {
            if (!isRevert(error)) rpcFailed = true
            throw error
          }
        }) as typeof inner.request,
      }
    },
  })
  try {
    const code = await client.getCode({ address })
    if (!code || code === '0x') return 'invalid'
    const valid = await client.verifyMessage({ address, message, signature })
    if (valid) return 'ok'
    return rpcFailed ? 'unavailable' : 'invalid'
  } catch (error) {
    logWarn('CONSOLE', `signature check failed error=${safeDetail(error)}`)
    return 'unavailable'
  }
}

function isRevert(error: unknown) {
  const { code, message, details } = (error ?? {}) as { code?: unknown; message?: string; details?: string }
  return code === 3 || /execution reverted/i.test(`${details ?? ''} ${message ?? ''}`)
}
