/**
 * `POST /auth/privy`: two Privy tokens in, our own session out. A Privy session id is exchanged
 * only once, so a refreshed, replayed or copied token cannot make another session. The Privy user
 * id is the identity; accounts are never linked by email.
 */
import type { Hono } from 'hono'
import { z } from 'zod'

import { logWarn } from '../log.js'
import { type Command, execute, executeOne } from '../store.js'
import { AUTH_PER_MINUTE, clientIp, createSession, readCookie, requireSession, sessionView } from './auth.js'
import { getPrivyConfig } from './config.js'
import {
  ConsoleError,
  type ConsoleEnv,
  guard,
  invalidRequest,
  limit,
  readBody,
  sha256Hex,
} from './http.js'
import { PrivyError, verifyPrivy } from './privy.js'

/** Longer than a Privy refresh token lives, so a session id stays used for as long as it can return. */
const USED_TTL_SECONDS = 31 * 24 * 60 * 60
const MAX_TOKEN_LENGTH = 16_384
const ACCOUNT_PATTERN = /^acct_[a-f0-9]{32}$/

const tokenSchema = z.string().min(1).max(MAX_TOKEN_LENGTH)
const exchangeSchema = z.strictObject({
  accessToken: tokenSchema,
  identityToken: tokenSchema,
  purpose: z.enum(['signin', 'reauth']).optional(),
})

export function registerPrivyAuthRoutes(app: Hono<ConsoleEnv>) {
  app.post('/auth/privy', async (c) => {
    await limit(c, `console-auth:${clientIp(c)}`, AUTH_PER_MINUTE)
    const body = await readBody(c, exchangeSchema)
    const privy = getPrivyConfig(c.env)
    if (!privy) {
      throw new ConsoleError(400, 'provider_unavailable', 'That sign-in method is not available here.')
    }
    /** Reauth: the account the sign-in must end in. */
    let expect: string | undefined
    if (body.purpose === 'reauth') {
      const session = await requireSession(c)
      if (session.method !== 'privy') throw invalidRequest('Sign in with your wallet again instead.')
      expect = session.owner
    }

    const { did, sid, wallets } = await verify(privy.appId, body.accessToken, body.identityToken)

    const used = `pimpp:console:privy-used:${await sha256Hex(sid)}`
    const claimed = await guard(() =>
      executeOne<boolean>(c.env, ['set', used, '1', { nx: true, ex: USED_TTL_SECONDS }], { unpaid: true }),
    )
    if (claimed !== true) {
      throw new ConsoleError(401, 'signin_used', 'That sign-in was already used. Start again.')
    }

    const identity = `pimpp:identity:privy:${did}`
    // Reauth and a paused sign-up must not write a row.
    const account = await guard(async () =>
      expect || !privy.signup
        ? await executeOne<string | null>(c.env, ['get', identity])
        : ((
            await execute(c.env, [
              ['set', identity, newAccountId(), { nx: true }],
              ['get', identity],
            ])
          )[1] as string | null),
    )
    if (expect && account !== expect) {
      throw new ConsoleError(
        403,
        'account_mismatch',
        'That is a different account from the one you were using. Nothing changed.',
      )
    }
    if (account === null) {
      throw new ConsoleError(
        403,
        'signup_closed',
        'New sign-ups are paused. Existing accounts can still sign in.',
      )
    }
    if (!ACCOUNT_PATTERN.test(account)) throw new Error('bad account record')

    // The first created wallet is permanent: a later one can never silently become the payout.
    const walletKey = `pimpp:account-wallet:${account}`
    const first = wallets[0]
    const commands: Command[] = [['get', walletKey]]
    if (first) commands.unshift(['set', walletKey, first, { nx: true }])
    const stored = (await guard(() => execute(c.env, commands))).at(-1) as string | null
    const wallet = wallets.find((address) => address === stored) ?? null
    if (stored !== null && wallet === null) logWarn('CONSOLE', 'created wallet missing')

    const previous = readCookie(c)
    const previousHash = previous ? await sha256Hex(previous) : undefined
    return c.json(sessionView(await createSession(c, account, 'privy', previousHash, wallet)))
  })
}

async function verify(appId: string, accessToken: string, identityToken: string) {
  try {
    return await verifyPrivy(appId, accessToken, identityToken)
  } catch (error) {
    if (!(error instanceof PrivyError)) throw error
    logWarn('CONSOLE', `sign-in ${error.kind} method=privy reason=${error.reason}`)
    if (error.kind === 'unavailable') {
      throw new ConsoleError(
        503,
        'verification_unavailable',
        'We could not check that sign-in right now. Try again shortly.',
      )
    }
    throw new ConsoleError(401, 'signin_invalid', 'That sign-in could not be verified. Start again.')
  }
}

function newAccountId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `acct_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
