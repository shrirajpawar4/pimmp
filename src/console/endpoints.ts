/**
 * Endpoint API. The owner always comes from the session, never from a request body. Who is paid is
 * stored separately, and changing it needs a recent sign-in.
 */
import type { Hono } from 'hono'
import { Challenge } from 'mppx'
import { nanoid } from 'nanoid'
import { getAddress, isAddress, zeroAddress } from 'viem'
import { z } from 'zod'

import { encryptMap } from '../crypto.js'
import { handleEndpointRequest } from '../lifecycle.js'
import {
  claimManaged,
  createManaged,
  deleteManaged,
  getDrainSeconds,
  moveManaged,
  readDocument,
  removeCopy,
  resolveEndpoint,
  saveManaged,
  usdcRecipient,
  withTerms,
} from '../managed.js'
import { getPaymentAdapter, isKnownPaymentMethod, normalizePaymentMethodId } from '../payments/index.js'
import {
  MAX_ROUTE_PRICES,
  getEndpointIdLength,
  getPriceBoundsAtomic,
  normalizePrice,
  normalizeStoredPayments,
  toLegacyPaymentMirror,
  validateOriginUrl,
  validateUpstreamHeaders,
} from '../registry.js'
import { normalizeRoutePath } from '../routes.js'
import { execute, executeOne } from '../store.js'
import type {
  Bindings,
  EndpointPaymentEntry,
  ManagedRecord,
  Pricing,
  Tombstone,
} from '../types.js'
import {
  NONCE_TTL_SECONDS,
  type SessionInfo,
  requireFresh,
  requireSession,
  verifySignature,
  walletChallenge,
} from './auth.js'
import {
  type ConsoleConfig,
  type WireMethodId,
  fromWireMethod,
  toWireMethod,
} from './config.js'
import {
  ConsoleError,
  type ConsoleContext,
  type ConsoleEnv,
  guard,
  invalidRequest,
  limit,
  notFound,
  readBody,
} from './http.js'
import { checkPayout, parsePayout } from './payout.js'
import { endpointView, listEndpoints, money, paidUrl } from './views.js'

const READ_PER_MINUTE = 120
const WRITE_PER_MINUTE = 30
const CREATE_PER_MINUTE = 10
export const CHECK_PER_MINUTE = 10
const ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/
const PRICE_PATTERN = /^\d+(\.\d{1,6})?$/
const MAX_NAME_LENGTH = 60
const MAX_ATTEMPTS = 3

const priceSchema = z.string().max(64)
const confirmSchema = z.literal(true).optional()
const pricingSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('all'), price: priceSchema, confirmAllPaths: confirmSchema }),
  z.strictObject({
    mode: z.literal('routes'),
    routes: z
      .array(z.strictObject({ path: z.string().max(512), price: priceSchema }))
      .min(1)
      .max(MAX_ROUTE_PRICES),
    confirmAllPaths: confirmSchema,
  }),
])
const fields = {
  name: z.string().max(256),
  baseUrl: z.string().max(4096),
  credential: z.strictObject({ headerName: z.string().max(256), value: z.string() }).nullable(),
  pricing: pricingSchema,
  methods: z.array(z.enum(['usdcbase', 'x402', 'tempo'])).max(3),
}
const payoutFields = {
  payout: z.string().max(256).optional(),
  confirmPayout: z.literal(true).optional(),
}
const createSchema = z.strictObject({ ...fields, credential: fields.credential.optional(), ...payoutFields })
const editSchema = z.strictObject({
  rev: z.number().int(),
  name: fields.name.optional(),
  baseUrl: fields.baseUrl.optional(),
  credential: fields.credential.optional(),
  pricing: fields.pricing.optional(),
  methods: fields.methods.optional(),
  ...payoutFields,
})
const moveKey = (nonce: string) => `pimpp:console:move:${nonce}`
const emptySchema = z.strictObject({})

export function registerEndpointRoutes(app: Hono<ConsoleEnv>) {
  app.get('/endpoints', async (c) => {
    const { owner } = await signedIn(c, 'console-read', READ_PER_MINUTE)
    const endpoints = await guard(() => listEndpoints(c.env, c.get('config'), owner))
    return c.json({ endpoints })
  })

  app.post('/endpoints', async (c) => {
    const session = await signedIn(c, 'console-create', CREATE_PER_MINUTE)
    const body = await readBody(c, createSchema)
    const record = await buildRecord(c.env, c.get('config'), session, body)
    const result = await guard(() => createManaged(c.env, record))
    if (result === 'limit') throw tooManyEndpoints()
    if (result === 'conflict') throw conflict()
    return c.json(await view(c, record), 201)
  })

  app.post('/endpoints/claim', async (c) => {
    const session = await signedIn(c, 'console-create', CREATE_PER_MINUTE)
    const body = await readBody(c, z.strictObject({ endpoint: z.string().max(2048) }))
    const id = parseClaimTarget(body.endpoint, c.get('config'))
    const result = await guard(() => claimManaged(c.env, id, session.owner))
    if (result.kind === 'ok') return c.json(await view(c, result.record))
    if (result.kind === 'not_owner' && session.method !== 'wallet' && result.ownerType === 'wallet') {
      throw new ConsoleError(
        403,
        'wallet_proof_required',
        paysItsOwner(result)
          ? `That endpoint pays ${result.owner}. Sign with that wallet to move it here.`
          : 'Sign with the wallet that manages that endpoint to move it here.',
        'endpoint',
      )
    }
    throw refused(result)
  })

  app.post('/endpoints/move/challenge', async (c) => {
    const session = await signedIn(c, 'console-create', CREATE_PER_MINUTE)
    if (session.method === 'wallet') {
      throw new ConsoleError(403, 'account_required', 'Sign in with email, Google or GitHub to move an endpoint.')
    }
    const body = await readBody(c, z.strictObject({ endpoint: z.string().max(2048), address: z.string().max(256) }))
    const id = parseClaimTarget(body.endpoint, c.get('config'))
    if (!isAddress(body.address, { strict: false }) || body.address.toLowerCase() === zeroAddress) {
      throw invalidRequest('That is not a wallet address.')
    }
    const address = getAddress(body.address.toLowerCase())
    const { consoleHost, consoleOrigin } = c.get('config')
    // Whether this wallet manages this endpoint is not revealed until it has signed.
    const { nonce, message, expiresAt } = walletChallenge(
      address,
      consoleHost,
      consoleOrigin,
      `Move pimpp endpoint ${id} to the pimpp account signed in here. That account will control it. This costs nothing and moves no money.`,
    )
    const stored = JSON.stringify({ address, message, endpoint: id, owner: session.owner })
    await guard(() => execute(c.env, [['set', moveKey(nonce), stored, { ex: NONCE_TTL_SECONDS }]]))
    return c.json({ nonce, message, expiresAt })
  })

  app.post('/endpoints/move', async (c) => {
    const session = await signedIn(c, 'console-create', CREATE_PER_MINUTE)
    const body = await readBody(
      c,
      z.strictObject({
        nonce: z.string().regex(/^[a-f0-9]{96}$/),
        signature: z.string().max(8192).regex(/^0x[0-9a-fA-F]*$/),
      }),
    )
    // Consumed before anything else: each nonce gets exactly one attempt.
    const stored = await guard(() => executeOne<string | null>(c.env, ['getdel', moveKey(body.nonce)]))
    const move = stored === null ? null : (JSON.parse(stored) as MoveRequest)
    if (!move || move.owner !== session.owner) {
      throw new ConsoleError(401, 'nonce_invalid', 'That request has expired. Start again.')
    }
    const signature = body.signature as `0x${string}`
    const verified = await verifySignature(c.env, move.address, move.message, signature)
    if (verified === 'unavailable') {
      throw new ConsoleError(
        503,
        'verification_unavailable',
        'We could not check that signature right now. Try again shortly.',
      )
    }
    if (verified === 'invalid') {
      throw new ConsoleError(
        401,
        'signature_invalid',
        'That signature does not match. A smart wallet must already have been used on Base.',
      )
    }
    const target = { type: 'account' as const, chainId: 8453, address: session.owner }
    const result = await guard(() => moveManaged(c.env, move.endpoint, move.address, target))
    if (result.kind === 'ok') return c.json(await view(c, result.record))
    if (result.kind === 'conflict') throw conflict()
    throw refused(result)
  })

  app.get('/endpoints/:id', async (c) => {
    const { owner } = await signedIn(c, 'console-read', READ_PER_MINUTE)
    const { record } = await loadOwned(c.env, c.req.param('id'), owner)
    return c.json(await view(c, record))
  })

  app.patch('/endpoints/:id', async (c) => {
    const session = await signedIn(c, 'console-write', WRITE_PER_MINUTE)
    const body = await readBody(c, editSchema)
    const { raw, record } = await loadOwned(c.env, c.req.param('id'), session.owner)
    if (record.status === 'deleted') throw deleted()
    if (record.rev !== body.rev) throw conflict()
    const next = await applyEdit(c.env, c.get('config'), session, record, body)
    if (!(await guard(() => saveManaged(c.env, raw, next)))) throw conflict()
    return c.json(await view(c, next))
  })

  for (const [action, status] of [
    ['pause', 'paused'],
    ['resume', 'active'],
  ] as const) {
    app.post(`/endpoints/:id/${action}`, async (c) => {
      const { owner } = await signedIn(c, 'console-write', WRITE_PER_MINUTE)
      await readBody(c, emptySchema)
      const id = c.req.param('id')!
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const { raw, record } = await loadOwned(c.env, id, owner)
        if (record.status === 'deleted') throw deleted()
        if (record.status === status) return c.json(await view(c, record))
        const next: ManagedRecord = { ...record, status, rev: record.rev + 1 }
        if (await guard(() => saveManaged(c.env, raw, next))) return c.json(await view(c, next))
      }
      throw conflict()
    })
  }

  app.delete('/endpoints/:id', async (c) => {
    const { owner } = await signedIn(c, 'console-write', WRITE_PER_MINUTE)
    await readBody(c, emptySchema)
    const id = c.req.param('id')
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { raw, record } = await loadOwned(c.env, id, owner)
      const result =
        record.status === 'deleted'
          ? // Repeating a delete retries the removal of the copy and its encrypted secrets.
            (await guard(() => removeCopy(c.env, id)))
            ? 'ok'
            : 'cleanup_pending'
          : await guard(() => deleteManaged(c.env, raw, record))
      if (result === 'ok') return c.json({ deleted: true })
      if (result === 'cleanup_pending') {
        throw new ConsoleError(
          503,
          'cleanup_pending',
          'The endpoint is stopped, but its stored data is not removed yet. Delete it again shortly.',
        )
      }
    }
    throw conflict()
  })

  app.post('/endpoints/:id/test', async (c) => {
    const { owner } = await signedIn(c, 'console-check', CHECK_PER_MINUTE)
    await readBody(c, emptySchema)
    const { record } = await loadOwned(c.env, c.req.param('id'), owner)
    if (record.status !== 'active') {
      throw new ConsoleError(409, 'not_active', 'Resume this endpoint before testing it.')
    }
    return c.json(await testEndpoint(c, record))
  })
}

/** Runs inside the Worker: no upstream call and no payment happen. */
async function testEndpoint(c: ConsoleContext, record: ManagedRecord) {
  const resolved = await guard(() => resolveEndpoint(c.env, record.id))
  if (!resolved) throw notFound()
  const first = Object.keys(record.routePricesAtomic ?? {})[0] ?? '/'
  const suffix = first === '/' ? '' : first
  const url = `${paidUrl(c.get('config'), record.id)}${suffix}`
  const ip = c.req.header('cf-connecting-ip')
  const request = new Request(url, { headers: ip ? { 'cf-connecting-ip': ip } : {} })
  const response = await handleEndpointRequest(request, c.env, resolved, suffix)

  const challenges = response.status === 402 ? Challenge.fromResponseList(response) : []
  const offers = challenges.map((challenge) => {
    const quote = challenge.request as {
      amount: string
      currency: string
      methodDetails?: { chainId?: number; token?: string }
    }
    return {
      ...money(quote.amount, quote.methodDetails?.token ?? quote.currency, quote.methodDetails?.chainId),
      method: toWireMethod(challenge.method as EndpointPaymentEntry['method']),
    }
  })
  return { ok: offers.length > 0, status: response.status, url: request.url, offers }
}

async function signedIn(c: ConsoleContext, scope: string, perMinute: number) {
  const session = await requireSession(c)
  await limit(c, `${scope}:${session.owner.toLowerCase()}`, perMinute)
  return session
}

type MoveRequest = { address: `0x${string}`; message: string; endpoint: string; owner: string }
type Refusal = Exclude<Awaited<ReturnType<typeof claimManaged>>, { kind: 'ok' }>

/** Only a wallet that is also the payout recipient is public, so only that one is named. */
function paysItsOwner(result: Extract<Refusal, { kind: 'not_owner' }>) {
  return result.ownerType === 'wallet' && result.payout?.toLowerCase() === result.owner.toLowerCase()
}

/** Why a claim or move did not happen. */
function refused(result: Refusal) {
  switch (result.kind) {
    case 'not_owner':
      return new ConsoleError(
        403,
        'not_owner',
        paysItsOwner(result)
          ? `That endpoint pays a different wallet: ${result.owner}.`
          : 'That endpoint is managed by another account.',
        'endpoint',
      )
    case 'deleted':
      return deleted()
    case 'limit':
      return tooManyEndpoints()
    default:
      return new ConsoleError(
        404,
        'not_found',
        'We could not find that endpoint. If you just created it, wait a minute and try again.',
        'endpoint',
      )
  }
}

function view(c: ConsoleContext, record: ManagedRecord | Tombstone) {
  return guard(() => endpointView(c.env, c.get('config'), record))
}

/** Someone else's endpoint is indistinguishable from one that does not exist. */
export async function loadOwned(env: Bindings, id: string | undefined, owner: string) {
  if (!id || !ID_PATTERN.test(id)) throw notFound()
  const raw = await guard(() => readDocument(env, id))
  if (raw === null) throw notFound()
  const record = JSON.parse(raw) as ManagedRecord | Tombstone
  if (record.owner.address.toLowerCase() !== owner.toLowerCase()) throw notFound()
  return { raw, record }
}

function parseClaimTarget(value: string, config: ConsoleConfig) {
  const target = value.trim()
  if (ID_PATTERN.test(target)) return target
  let url: URL | null = null
  try {
    url = new URL(target)
  } catch {
    // Reported below.
  }
  const [, prefix, id] = url?.pathname.split('/') ?? []
  if (url?.origin === config.publicOrigin && prefix === 'p' && id && ID_PATTERN.test(id)) return id
  throw invalidRequest('Enter an endpoint id or its paid URL.', 'endpoint')
}

async function buildRecord(
  env: Bindings,
  config: ConsoleConfig,
  session: SessionInfo,
  body: z.infer<typeof createSchema>,
): Promise<ManagedRecord> {
  const name = parseName(body.name)
  const originUrl = parseBaseUrl(body.baseUrl, config)
  const headers = body.credential ? parseCredential(body.credential) : {}
  const pricing = parsePricing(body.pricing, env)
  if (body.pricing.mode === 'all' && body.credential && !body.pricing.confirmAllPaths) throw confirmAllPaths()
  const methods = parseMethods(body.methods, env)
  const payout = await newPayout(env, session, body)
  const payments = buildPayments(env, payout, methods, [])
  refuseTempoToCreatedWallet(env, session, payments)
  const now = Date.now()
  return {
    callCount: 0,
    createdAt: now,
    id: nanoid(getEndpointIdLength(env)),
    originUrl,
    owner: {
      type: session.method === 'wallet' ? 'wallet' : 'account',
      chainId: 8453,
      address: session.owner,
    },
    payment: toLegacyPaymentMirror(payments),
    payments,
    ...pricing,
    upstreamHeaders: await encryptMap(headers, env.PIMP_DATA_KEY),
    upstreamQuery: {},
    name,
    status: 'active',
    rev: 1,
    managedAt: now,
  }
}

async function applyEdit(
  env: Bindings,
  config: ConsoleConfig,
  session: SessionInfo,
  record: ManagedRecord,
  body: z.infer<typeof editSchema>,
): Promise<ManagedRecord> {
  let next: ManagedRecord = { ...record }
  if (body.name !== undefined) next.name = parseName(body.name)

  const hasUrlQuery = new URL(record.originUrl).search !== ''
  const hasSecret =
    Object.keys(record.upstreamHeaders ?? {}).length > 0 ||
    Object.keys(record.upstreamQuery ?? {}).length > 0 ||
    hasUrlQuery
  // An unchanged URL is left alone, so a claimed `http:` one can stay until it is edited.
  const urlChanged = body.baseUrl !== undefined && !sameUrl(body.baseUrl, record.originUrl)
  if (urlChanged) {
    next.originUrl = parseBaseUrl(body.baseUrl!, config)
    // Otherwise a stolen session could point the stored key at another server.
    if (hasSecret && body.credential === undefined) {
      throw new ConsoleError(
        422,
        'credential_required',
        'Changing the base URL needs the API key again, or remove the key.',
        'credential',
      )
    }
  }

  if (body.credential !== undefined) {
    const headers = body.credential ? parseCredential(body.credential) : {}
    next.upstreamHeaders = await encryptMap(headers, env.PIMP_DATA_KEY)
    next.upstreamQuery = {}
  }

  const pricing = body.pricing ? parsePricing(body.pricing, env) : null
  const anyPath = body.pricing
    ? body.pricing.mode === 'all'
    : Object.keys(record.routePricesAtomic ?? {}).length === 0
  const keyed =
    body.credential === undefined ? hasSecret : body.credential !== null || (hasUrlQuery && !urlChanged)
  if (anyPath && keyed && (body.pricing || body.credential) && !body.pricing?.confirmAllPaths) {
    throw confirmAllPaths()
  }

  const methods = body.methods === undefined ? null : parseMethods(body.methods, env)

  // Resending the current address is not a change and needs nothing.
  let payout: `0x${string}` | null = null
  const wanted = body.payout?.trim().toLowerCase()
  if (
    wanted !== undefined &&
    normalizeStoredPayments(record).some((entry) => entry.recipient?.toLowerCase() !== wanted)
  ) {
    requireFresh(session)
    payout = parsePayout(body.payout!)
  }

  const current = usdcRecipient(record)
  let payments: Array<{ method: string } & Record<string, unknown>> | undefined
  if (methods || payout) {
    const existing = (
      Array.isArray(record.payments) ? record.payments : normalizeStoredPayments(record)
    ) as Array<{ method: string } & Record<string, unknown>>
    payments = methods
      ? (buildPayments(env, current ?? record.owner.address, methods, existing) as typeof existing)
      : existing
    // Every entry this server understands, disabled ones included; others are left alone.
    if (payout) {
      payments = payments.map((entry) =>
        isKnownPaymentMethod(normalizePaymentMethodId(entry.method)) ? { ...entry, recipient: payout } : entry,
      )
    }
  }

  const now = Date.now()
  const changed = withTerms(
    next,
    { ...(pricing ? { pricing } : {}), ...(payments ? { payments: payments as ManagedRecord['payments'] } : {}) },
    now,
    getDrainSeconds(env),
  )
  if (!changed) {
    const until = Math.min(...(next.previousPricing ?? []).map((previous) => previous.until).filter((at) => at > now))
    throw new ConsoleError(
      429,
      'too_many_price_changes',
      'The price changed too many times in a few minutes. Try again shortly.',
      'price',
      { 'retry-after': String(Math.max(1, Math.ceil((until - now) / 1000))) },
    )
  }
  next = changed
  if (payments) next.payment = toLegacyPaymentMirror(normalizeStoredPayments(next))
  refuseTempoToCreatedWallet(env, session, normalizeStoredPayments(next))

  if (payout) {
    // Last, so that no request with another fault reaches the RPC.
    const known = isOwnWallet(session, payout) || payout.toLowerCase() === current?.toLowerCase()
    if (!known && !body.confirmPayout) await checkPayout(env, payout)
    next.payoutChangedAt = now
  }
  return { ...next, rev: record.rev + 1 }
}

function sameUrl(value: string, stored: string) {
  try {
    return new URL(value).toString() === new URL(stored).toString()
  } catch {
    return false
  }
}

function parseName(value: string) {
  const name = value.trim()
  if (!name || [...name].length > MAX_NAME_LENGTH || /\p{Cc}/u.test(name)) {
    throw invalidRequest(`Give the endpoint a name of 1 to ${MAX_NAME_LENGTH} characters.`, 'name')
  }
  return name
}

/** Stricter than `/register`: https only, and nothing that could carry a key. */
function parseBaseUrl(value: string, config: ConsoleConfig) {
  const invalid = () =>
    invalidRequest('Use a public https:// base URL without a username, query or fragment.', 'baseUrl')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalid()
  }
  if (url.protocol !== 'https:' || url.username || url.password || value.includes('?') || value.includes('#')) {
    throw invalid()
  }
  try {
    validateOriginUrl(url.toString(), {
      selfHosts: [new URL(config.consoleOrigin).hostname, new URL(config.publicOrigin).hostname],
    })
  } catch {
    throw invalid()
  }
  return url.toString()
}

function parseCredential(credential: { headerName: string; value: string }) {
  const name = credential.headerName.trim()
  const value = credential.value.trim()
  // The message never repeats the input: a key pasted into the wrong box must not be echoed.
  const invalid = () => invalidRequest('Enter a valid header name and API key.', 'credential')
  if (!name || !value) throw invalid()
  const headers = { [name]: value }
  try {
    validateUpstreamHeaders(headers)
  } catch {
    throw invalid()
  }
  return headers
}

function parsePricing(pricing: z.infer<typeof pricingSchema>, env: Bindings): Pricing {
  if (pricing.mode === 'all') return { priceAtomic: parsePrice(pricing.price, env) }
  const routes = new Map<string, string>()
  for (const { path, price } of pricing.routes) {
    const invalid = () => invalidRequest('Each route starts with / and has no spaces, ? or #.', 'routes')
    if (!path.startsWith('/') || /[\s?#]/.test(path)) throw invalid()
    let normalized: string
    try {
      normalized = normalizeRoutePath(path)
    } catch {
      throw invalid()
    }
    if (normalized === '/status') throw invalidRequest('/status is reserved by pimpp.', 'routes')
    if (routes.has(normalized)) throw invalidRequest('Each route can be listed only once.', 'routes')
    routes.set(normalized, parsePrice(price, env))
  }
  return { routePricesAtomic: Object.fromEntries(routes) }
}

function parsePrice(value: string, env: Bindings) {
  const { minUsdc, maxUsdc } = getPriceBoundsAtomic(env)
  const invalid = () =>
    invalidRequest(`Enter a price from ${minUsdc} to ${maxUsdc} with at most 6 decimals.`, 'price')
  // viem rounds extra decimals silently.
  if (!PRICE_PATTERN.test(value)) throw invalid()
  try {
    return normalizePrice(value, env)
  } catch {
    throw invalid()
  }
}

function parseMethods(methods: WireMethodId[], env: Bindings) {
  if (new Set(methods).size !== methods.length || !methods.includes('usdcbase')) {
    throw invalidRequest('Choose each payment method once, including USDC on Base.', 'methods')
  }
  const ids = methods.map(fromWireMethod)
  if (ids.some((id) => !getPaymentAdapter(id).isEnabled(env))) {
    throw new ConsoleError(400, 'method_unavailable', 'That payment method is not available here.', 'methods')
  }
  return ids
}

/** The wallet signed in with, or the one Privy made for this account. */
function isOwnWallet(session: SessionInfo, address: string) {
  return address === session.address || address === session.wallet
}

/** The created wallet's money can only be moved on Base, so none may arrive on Tempo. */
function refuseTempoToCreatedWallet(env: Bindings, session: SessionInfo, payments: EndpointPaymentEntry[]) {
  const wallet = session.wallet?.toLowerCase()
  if (!wallet || !getPaymentAdapter('tempo').isEnabled(env)) return
  const paysWallet = (method: EndpointPaymentEntry['method']) =>
    payments.some((entry) => entry.method === method && entry.recipient.toLowerCase() === wallet)
  const offersTempo = payments.some((entry) => entry.method === 'tempo')
  if (offersTempo && (paysWallet('tempo') || paysWallet('usdcbase'))) {
    throw invalidRequest(
      'The wallet we made for you takes USDC on Base only. Turn off OUSD on Tempo, or use your own address.',
      'methods',
    )
  }
}

/** The payout address of a new endpoint. Without one, the session's own or created wallet is paid. */
async function newPayout(env: Bindings, session: SessionInfo, body: z.infer<typeof createSchema>) {
  if (body.payout === undefined) {
    const own = (session.address ?? session.wallet) as `0x${string}` | null
    if (own) return own
    throw invalidRequest('Enter the address that should be paid.', 'payout')
  }
  const payout = parsePayout(body.payout)
  if (!isOwnWallet(session, payout) && !body.confirmPayout) await checkPayout(env, payout)
  return payout
}

/**
 * Entries for chosen methods keep their recipient; new ones pay `payout`. Entries for methods this
 * server has disabled, or does not know, are never dropped.
 */
function buildPayments(
  env: Bindings,
  payout: string,
  chosen: EndpointPaymentEntry['method'][],
  existing: Array<{ method: string } & Record<string, unknown>>,
) {
  const idOf = (entry: { method: string }) => normalizePaymentMethodId(entry.method)
  const selected = chosen.map(
    (method) =>
      (existing.find((entry) => idOf(entry) === method) as EndpointPaymentEntry | undefined) ??
      getPaymentAdapter(method).registration.normalize({ method, recipient: payout }, {}),
  )
  const preserved = existing.filter((entry) => {
    const id = idOf(entry)
    if ((chosen as string[]).includes(id)) return false
    return !isKnownPaymentMethod(id) || !getPaymentAdapter(id).isEnabled(env)
  }) as EndpointPaymentEntry[]
  return [...selected, ...preserved] as EndpointPaymentEntry[]
}

function confirmAllPaths() {
  return new ConsoleError(
    400,
    'confirm_all_paths',
    'Charging any path lets buyers call everything your API key can reach. Confirm to continue.',
  )
}

function conflict() {
  return new ConsoleError(409, 'conflict', 'This endpoint changed in the meantime. Reload and try again.')
}

function deleted() {
  return new ConsoleError(410, 'deleted', 'That endpoint was deleted.')
}

function tooManyEndpoints() {
  return new ConsoleError(409, 'too_many_endpoints', 'You have reached the limit of endpoints for one wallet.')
}
