import { Hono } from 'hono'

import { parseOptionalString } from './config.js'
import { consoleApp } from './console/index.js'
import { handleGateway } from './gateway.js'
import {
  MAX_REGISTER_BODY_BYTES,
  RegistrationInternalError,
  createWalletOwner,
  parseRegisterEndpointInput,
  registerEndpoint,
} from './registry.js'
import { describeQuery, logDivider, logError, logStage, logSuccess, logWarn } from './log.js'
import { getPaymentAdapter, getPaymentEntry, listPaymentAdapters, usdcBaseAdapter } from './payments/index.js'
import { handleEndpointRequest } from './lifecycle.js'
import {
  EndpointStoreError,
  type ResolvedEndpoint,
  resolveEndpoint,
  resolveKvEndpoint,
} from './managed.js'
import { checkRateLimit, getCallCounts, getRegisterRateLimit } from './replay.js'
import { getProxyTemplates } from './templates/index.js'
import type { Bindings } from './types.js'

const app = new Hono<{ Bindings: Bindings }>()

app.get('/', (c) =>
  c.json({
    name: getServiceName(c.env),
    description: getServiceDescription(c.env),
    endpoints: {
      paymentMethod: '/.well-known/payment',
      register: '/register',
      proxy: '/p/:id/*',
      status: '/p/:id/status',
      templates: '/templates',
    },
  }),
)

app.get('/templates', (c) =>
  c.json({
    templates: getProxyTemplates(),
  }),
)

app.get('/robots.txt', (c) =>
  c.text('User-agent: *\nDisallow: /g/\nDisallow: /gateway/\nDisallow: /p/\n'),
)

app.get('/.well-known/payment', (c) => {
  const methods = listPaymentAdapters()
    .filter((adapter) => adapter.isEnabled(c.env))
    .map((adapter) => adapter.discovery(c.env))
  // Legacy top-level fields stay pinned to usdcbase for backward compatibility.
  const legacy = usdcBaseAdapter.discovery(c.env)
  return c.json({
    intent: legacy.intent,
    method: legacy.method,
    network: legacy.network,
    token: legacy.token,
    methods,
  })
})

app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/gateway/') || c.req.path.startsWith('/g/')) {
    return handleGateway(c.req.raw, c.env)
  }
  await next()
})

app.route('/console/api', consoleApp)

app.post('/register', async (c) => {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  try {
    const limit = await checkRateLimit(c.env, `register:${ip}`, getRegisterRateLimit(c.env))
    if (!limit.allowed) {
      return c.json({ error: 'rate limit exceeded' }, 429, { 'retry-after': String(limit.retryAfter) })
    }
  } catch (error) {
    // Fail closed: unauthenticated writes must not bypass the limiter.
    logError('REGISTER', `rate limiter unavailable error=${error instanceof Error ? error.message : String(error)}`)
    return c.json({ error: 'registration temporarily unavailable' }, 503, { 'retry-after': '5' })
  }

  const declaredLength = Number(c.req.header('content-length') ?? '0')
  if (declaredLength > MAX_REGISTER_BODY_BYTES) {
    return c.json({ error: 'request body too large' }, 413)
  }
  const text = await c.req.text()
  if (new TextEncoder().encode(text).length > MAX_REGISTER_BODY_BYTES) {
    return c.json({ error: 'request body too large' }, 413)
  }

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400)
  }

  try {
    const input = parseRegisterEndpointInput(body)
    const registered = await registerEndpoint(c.env, c.req.url, input)
    logDivider('endpoint registered')
    logSuccess('REGISTER', `id=${registered.id} url=${registered.proxiedBaseUrl}`)
    return c.json({
      ...registered,
      instructions: getRegisterInstructions(c.env),
    })
  } catch (error) {
    if (error instanceof RegistrationInternalError || !(error instanceof Error)) {
      logError('REGISTER', `unexpected failure error=${error instanceof Error ? error.message : String(error)}`)
      return c.json({ error: 'registration failed' }, 500)
    }
    return c.json({ error: error.message }, 400)
  }
})

app.get('/p/:id/status', async (c) => {
  let resolved: ResolvedEndpoint | null
  try {
    resolved = await resolveEndpoint(c.env, c.req.param('id'))
  } catch (error) {
    if (!(error instanceof EndpointStoreError)) throw error
    logWarn('STATUS', `endpoint store unavailable error=${error.message}`)
    resolved = await resolveKvEndpoint(c.env, c.req.param('id'))
  }
  if (!resolved) return c.json({ error: 'not found' }, 404)
  if (resolved.status === 'deleted') return c.json({ error: 'endpoint deleted' }, 410)
  const { endpoint } = resolved

  let callCount = endpoint.callCount
  let releasedCount = 0
  let partial = false
  try {
    const counts = await getCallCounts(c.env, endpoint.id)
    callCount += counts.paid
    releasedCount = counts.released
  } catch (error) {
    partial = true
    logWarn('STATUS', `counters unavailable error=${error instanceof Error ? error.message : String(error)}`)
  }
  logStage('STATUS', `id=${endpoint.id} calls=${callCount}`)
  const usdc = getPaymentEntry(endpoint, 'usdcbase')
  return c.json({
    callCount,
    ...(partial ? { callCountPartial: true } : { releasedCount }),
    createdAt: endpoint.createdAt,
    originHost: new URL(endpoint.originUrl).host,
    // Never the account that manages it, nor a wallet that is not the one being paid.
    ...(usdc
      ? { owner: createWalletOwner(usdc) }
      : endpoint.owner.type === 'wallet'
        ? { owner: endpoint.owner }
        : {}),
    ...(resolved.status === 'paused' ? { status: 'paused' } : {}),
    ...(usdc
      ? {
          payment: {
            chainId: usdc.chainId,
            currency: usdc.currency,
            method: usdc.method,
            network: usdc.network,
            recipient: usdc.recipient,
            token: usdc.token,
          },
        }
      : {}),
    payments: endpoint.payments.map((entry) => ({
      ...entry,
      enabled: getPaymentAdapter(entry.method).isEnabled(c.env),
    })),
    ...(endpoint.routePricesAtomic
      ? { routePricesAtomic: endpoint.routePricesAtomic }
      : { priceAtomic: endpoint.priceAtomic }),
  })
})

app.all('/p/:id/*', async (c) => {
  const id = c.req.param('id')
  let resolved: ResolvedEndpoint | null
  try {
    resolved = await resolveEndpoint(c.env, id)
  } catch (error) {
    if (!(error instanceof EndpointStoreError)) throw error
    // Never fall back to KV here: the endpoint could be paused or deleted.
    logError('PROXY', `endpoint store unavailable id=${id} error=${error.message}`)
    return c.json({ error: 'payment service temporarily unavailable' }, 503, { 'retry-after': '5' })
  }
  if (!resolved) return c.json({ error: 'not found' }, 404)
  const suffix = c.req.path.replace(`/p/${id}`, '')
  logDivider('incoming request')
  logStage(
    'REQUEST',
    `id=${id} method=${c.req.method} path=${suffix || '/'} query=${describeQuery(new URL(c.req.url).search)}`,
  )
  let waitUntil: ((promise: Promise<unknown>) => void) | undefined
  try {
    const ctx = c.executionCtx
    waitUntil = (promise) => ctx.waitUntil(promise)
  } catch {
    // No execution context (tests, Node): bookkeeping runs inline.
  }
  return handleEndpointRequest(c.req.raw, c.env, resolved, suffix, waitUntil)
})

export default app

function getServiceName(env: Pick<Bindings, 'PIMP_SERVICE_NAME'>) {
  return parseOptionalString(env.PIMP_SERVICE_NAME, 'pimpp')
}

function getServiceDescription(env: Pick<Bindings, 'PIMP_SERVICE_DESCRIPTION'>) {
  return parseOptionalString(
    env.PIMP_SERVICE_DESCRIPTION,
    'Transparent MPP payment proxy for HTTP APIs with pluggable payment methods.',
  )
}

function getRegisterInstructions(env: Pick<Bindings, 'PIMP_REGISTER_INSTRUCTIONS'>) {
  return parseOptionalString(
    env.PIMP_REGISTER_INSTRUCTIONS,
    'Call one of the proxied URLs. Unpaid requests receive a 402 MPP challenge.',
  )
}
