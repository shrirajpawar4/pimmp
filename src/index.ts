import { Hono } from 'hono'
import { USDC_BASE_ADDRESS, USDC_BASE_CHAIN_ID } from '@pimpp/usdc-base'

import { parseOptionalString } from './config.js'
import { handleGateway } from './gateway.js'
import {
  MAX_REGISTER_BODY_BYTES,
  RegistrationInternalError,
  getEndpoint,
  parseRegisterEndpointInput,
  registerEndpoint,
} from './registry.js'
import { describeQuery, logDivider, logError, logStage, logSuccess, logWarn } from './log.js'
import { getTempoConfig, isTempoEnabled } from './payments/tempo.js'
import { handleProxyRequest } from './proxy.js'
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
  const tempoConfig = isTempoEnabled(c.env) ? getTempoConfig(c.env) : null
  return c.json({
    // Legacy top-level fields (usdcbase) kept for backward compatibility.
    intent: 'charge',
    method: 'usdcbase',
    network: 'base',
    token: USDC_BASE_ADDRESS,
    methods: [
      {
        intent: 'charge',
        method: 'usdcbase',
        network: 'base',
        chainId: USDC_BASE_CHAIN_ID,
        token: USDC_BASE_ADDRESS,
      },
      ...(tempoConfig
        ? [
            {
              intent: 'charge',
              method: 'tempo',
              network: tempoConfig.network,
              chainId: tempoConfig.chainId,
              currency: tempoConfig.currency,
              optIn: true,
            },
          ]
        : []),
    ],
  })
})

app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/gateway/') || c.req.path.startsWith('/g/')) {
    return handleGateway(c.req.raw, c.env)
  }
  await next()
})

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
  const endpoint = await getEndpoint(c.env, c.req.param('id'))
  if (!endpoint) return c.json({ error: 'not found' }, 404)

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
  return c.json({
    callCount,
    ...(partial ? { callCountPartial: true } : { releasedCount }),
    createdAt: endpoint.createdAt,
    originHost: new URL(endpoint.originUrl).host,
    owner: endpoint.owner,
    payment: {
      chainId: endpoint.payment.chainId,
      currency: endpoint.payment.currency,
      method: endpoint.payment.method,
      network: endpoint.payment.network,
      recipient: endpoint.payment.recipient,
      token: endpoint.payment.token,
    },
    ...(endpoint.routePricesAtomic
      ? { routePricesAtomic: endpoint.routePricesAtomic }
      : { priceAtomic: endpoint.priceAtomic }),
  })
})

app.all('/p/:id/*', async (c) => {
  const endpoint = await getEndpoint(c.env, c.req.param('id'))
  if (!endpoint) return c.json({ error: 'not found' }, 404)
  const suffix = c.req.path.replace(`/p/${endpoint.id}`, '')
  logDivider('incoming request')
  logStage(
    'REQUEST',
    `id=${endpoint.id} method=${c.req.method} path=${suffix || '/'} query=${describeQuery(new URL(c.req.url).search)}`,
  )
  let waitUntil: ((promise: Promise<unknown>) => void) | undefined
  try {
    const ctx = c.executionCtx
    waitUntil = (promise) => ctx.waitUntil(promise)
  } catch {
    // No execution context (tests, Node): bookkeeping runs inline.
  }
  return handleProxyRequest(c.req.raw, c.env, endpoint, suffix, waitUntil)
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
