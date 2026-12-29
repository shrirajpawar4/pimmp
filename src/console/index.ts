/**
 * Console API, mounted at `/console/api`. Off (404 like any unknown path) unless both origins are
 * configured. The UI is a separate site that calls this API with credentials.
 */
import { Hono } from 'hono'

import { logError } from '../log.js'
import { registerAuthRoutes } from './auth.js'
import { getClientConfig, getConsoleConfig } from './config.js'
import { registerEndpointRoutes } from './endpoints.js'
import { registerIssueRoutes } from './issues.js'
import { isCallbackPath, registerOAuthRoutes } from './oauth.js'
import { ConsoleError, type ConsoleContext, type ConsoleEnv, errorResponse, notFound, safeDetail } from './http.js'

export const consoleApp = new Hono<ConsoleEnv>()

const SECURITY_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
}

// Origin and CORS come before rate limits, sessions and any store call.
consoleApp.use('*', async (c, next) => {
  const config = getConsoleConfig(c.env)
  if (!config) return c.notFound()
  c.set('config', config)

  // Exact string match: every request, GET included, must come from the UI's origin. The request's
  // origin is never reflected.
  const allowed = c.req.header('origin') === config.consoleOrigin
  const method = c.req.method
  // A provider sends the browser back with a navigation, which carries no `Origin`. The signed
  // state cookie guards it instead, and no script gets to read the answer.
  const callback = method === 'GET' && isCallbackPath(c.env, c.req.path)
  let response: Response
  if (callback) {
    await next()
    response = c.res
  } else if (!allowed) {
    response = errorResponse(c, new ConsoleError(403, 'bad_origin', 'This request is not allowed from here.'))
  } else if (method === 'OPTIONS') {
    response = new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-methods': 'GET, POST, PATCH, DELETE',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      },
    })
  } else if (method !== 'GET' && method !== 'HEAD' && !isJson(c)) {
    response = errorResponse(c, new ConsoleError(415, 'unsupported_type', 'Send the request as JSON.'))
  } else {
    await next()
    response = c.res
  }

  response.headers.set('vary', 'Origin')
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.headers.set(name, value)
  if (config.publicOrigin.startsWith('https:')) {
    response.headers.set('strict-transport-security', 'max-age=31536000')
  }
  if (allowed && !callback) {
    response.headers.set('access-control-allow-origin', config.consoleOrigin)
    response.headers.set('access-control-allow-credentials', 'true')
    response.headers.set('access-control-expose-headers', 'Retry-After')
  }
  c.res = response
})

consoleApp.onError((error, c) => {
  if (error instanceof ConsoleError) return errorResponse(c, error)
  logError('CONSOLE', `unexpected failure path=${c.req.path} error=${safeDetail(error)}`)
  return errorResponse(c, new ConsoleError(500, 'internal', 'Something went wrong on our side.'))
})

consoleApp.get('/config', (c) => c.json(getClientConfig(c.env, c.get('config'))))
registerAuthRoutes(consoleApp)
registerOAuthRoutes(consoleApp)
registerEndpointRoutes(consoleApp)
registerIssueRoutes(consoleApp)

// Last: unknown paths and methods get the same error shape as everything else.
consoleApp.all('*', () => {
  throw notFound()
})

function isJson(c: ConsoleContext) {
  return /^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')
}
