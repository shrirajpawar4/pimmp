/** Shared request handling for the console API: errors, bodies and rate limits. */
import type { Context } from 'hono'
import type { z } from 'zod'

import { logError } from '../log.js'
import { checkRateLimit } from '../replay.js'
import type { Bindings } from '../types.js'
import type { ConsoleConfig } from './config.js'

export const MAX_CONSOLE_BODY_BYTES = 64 * 1024

export type ConsoleEnv = { Bindings: Bindings; Variables: { config: ConsoleConfig } }
export type ConsoleContext = Context<ConsoleEnv>

const ERROR_FIELDS = [
  'name',
  'baseUrl',
  'credential',
  'price',
  'routes',
  'methods',
  'endpoint',
  'transaction',
] as const
export type ErrorField = (typeof ERROR_FIELDS)[number]

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 500 | 503

/** `message` is shown to the seller, so it never carries internal detail. */
export class ConsoleError extends Error {
  constructor(
    readonly status: ErrorStatus,
    readonly code: string,
    message: string,
    readonly field?: ErrorField,
    readonly headers?: Record<string, string>,
  ) {
    super(message)
  }
}

export function invalidRequest(message: string, field?: ErrorField) {
  return new ConsoleError(400, 'invalid_request', message, field)
}

export function notFound(message = 'We could not find that.') {
  return new ConsoleError(404, 'not_found', message)
}

export function errorResponse(c: ConsoleContext, error: ConsoleError) {
  return c.json(
    { error: error.message, code: error.code, ...(error.field ? { field: error.field } : {}) },
    error.status,
    error.headers,
  )
}

/**
 * Error text that is safe to log. Storage client errors quote the command (session hashes,
 * encrypted values); viem errors quote the RPC URL, which may hold a key, and the request body.
 */
export function safeDetail(error: unknown) {
  if (!(error instanceof Error)) return 'unknown error'
  const { shortMessage } = error as { shortMessage?: string }
  return `${error.name}: ${(shortMessage ?? error.message.split(', command was')[0]!).slice(0, 200)}`
}

/** Runs a Redis or KV operation; a failure answers 503. */
export async function guard<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof ConsoleError) throw error
    logError('CONSOLE', `storage failed error=${safeDetail(error)}`)
    throw new ConsoleError(503, 'unavailable', 'pimpp is temporarily unavailable. Try again shortly.')
  }
}

/** Fails closed. */
export async function limit(c: ConsoleContext, scope: string, perMinute: number) {
  const result = await guard(() => checkRateLimit(c.env, scope, perMinute))
  if (!result.allowed) {
    throw new ConsoleError(429, 'rate_limited', 'Too many requests. Wait a moment and try again.', undefined, {
      'retry-after': String(result.retryAfter),
    })
  }
}

export async function readBody<T extends z.ZodType>(c: ConsoleContext, schema: T): Promise<z.infer<T>> {
  const tooLarge = () => new ConsoleError(413, 'too_large', 'That request is too large.')
  if (Number(c.req.header('content-length') ?? '0') > MAX_CONSOLE_BODY_BYTES) throw tooLarge()
  const text = await c.req.text()
  if (new TextEncoder().encode(text).length > MAX_CONSOLE_BODY_BYTES) throw tooLarge()

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw invalidRequest('The request body is not valid JSON.')
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path ?? []
    const field = [...path].reverse().find((part): part is ErrorField => ERROR_FIELDS.includes(part as ErrorField))
    throw invalidRequest(
      field ? `The value for ${field} is not valid.` : 'The request is not valid.',
      field,
    )
  }
  return parsed.data
}

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
