import { formatUnits } from 'viem'

import { logError } from '../log.js'
import { getPaymentAdapter } from '../payments/index.js'
import { getTempoConfig } from '../payments/tempo.js'
import { getX402Config } from '../payments/x402-facilitator.js'
import { getPriceBoundsAtomic } from '../registry.js'
import { getChallengeTtlSeconds } from '../replay.js'
import { getProxyTemplates } from '../templates/index.js'
import type { Bindings, PaymentMethodId } from '../types.js'
import type { ProviderId } from './providers.js'

export type ConsoleConfig = {
  /** The UI's origin: the only allowed `Origin`, and the sign-in domain and URI. */
  consoleOrigin: string
  consoleHost: string
  /** This API's origin, used to build and recognise paid URLs. */
  publicOrigin: string
  publicHost: string
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1'])

/** Null when the console is off. Never throws: a bad value must not break the proxy. */
export function getConsoleConfig(
  env: Pick<Bindings, 'PIMP_CONSOLE_ORIGIN' | 'PIMP_PUBLIC_ORIGIN'>,
): ConsoleConfig | null {
  const { PIMP_CONSOLE_ORIGIN: consoleOrigin, PIMP_PUBLIC_ORIGIN: publicOrigin } = env
  if (!consoleOrigin && !publicOrigin) return null
  const ui = parseOrigin(consoleOrigin)
  const api = parseOrigin(publicOrigin)
  const bothLocal = ui && api && LOCAL_HOSTNAMES.has(ui.hostname) && LOCAL_HOSTNAMES.has(api.hostname)
  if (!ui || !api || (bothLocal && ui.hostname !== api.hostname)) {
    logError(
      'CONFIG',
      'console disabled: PIMP_CONSOLE_ORIGIN and PIMP_PUBLIC_ORIGIN must both be exact https (or localhost) origins on the same site',
    )
    return null
  }
  return {
    consoleOrigin: ui.origin,
    consoleHost: ui.host,
    publicOrigin: api.origin,
    publicHost: api.host,
  }
}

/** Hostnames an upstream base URL must not point at while the console is configured. */
export function getConsoleSelfHosts(env: Pick<Bindings, 'PIMP_CONSOLE_ORIGIN' | 'PIMP_PUBLIC_ORIGIN'>) {
  const config = getConsoleConfig(env)
  return config ? [new URL(config.consoleOrigin).hostname, new URL(config.publicOrigin).hostname] : []
}

function parseOrigin(value: string | undefined) {
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.origin !== value) return null
  if (url.protocol === 'https:') return url
  return url.protocol === 'http:' && LOCAL_HOSTNAMES.has(url.hostname) ? url : null
}

const PROVIDER_SETTINGS = [
  ['google', 'PIMP_GOOGLE_CLIENT_ID', 'PIMP_GOOGLE_CLIENT_SECRET'],
  ['github', 'PIMP_GITHUB_CLIENT_ID', 'PIMP_GITHUB_CLIENT_SECRET'],
] as const

/** Sign-in providers with both settings, Google first. A half-set one is logged by setting name. */
export function getProviders(env: Bindings): ProviderId[] {
  return PROVIDER_SETTINGS.flatMap(([provider, id, secret]) => {
    if (env[id] && env[secret]) return [provider]
    if (env[id] || env[secret]) {
      logError('CONFIG', `${provider} sign-in not offered: ${env[id] ? secret : id} is not set`)
    }
    return []
  })
}

/** `GET /config`: only what this server has enabled. */
export function getClientConfig(env: Bindings, config: ConsoleConfig) {
  const bounds = getPriceBoundsAtomic(env)
  const providers = getProviders(env)
  return {
    apiVersion: 1,
    publicOrigin: config.publicOrigin,
    minPrice: formatUnits(bounds.min, 6),
    maxPrice: formatUnits(bounds.max, 6),
    quoteSeconds: getChallengeTtlSeconds(env),
    methods: getEnabledMethods(env),
    templates: getProxyTemplates().map(({ id, baseUrlExample, routes }) => ({
      id,
      baseUrl: baseUrlExample,
      routes,
    })),
    ...(providers.length > 0 ? { providers } : {}),
  }
}

export type WireMethodId = 'usdcbase' | 'x402' | 'tempo'

export function toWireMethod(method: PaymentMethodId): WireMethodId {
  return method === 'evm' ? 'x402' : method
}

export function fromWireMethod(method: WireMethodId): PaymentMethodId {
  return method === 'x402' ? 'evm' : method
}

export function getEnabledMethods(env: Bindings) {
  const methods: Array<{ id: WireMethodId; testnet: boolean }> = [{ id: 'usdcbase', testnet: false }]
  if (getPaymentAdapter('evm').isEnabled(env)) {
    methods.push({ id: 'x402', testnet: getX402Config(env).chainId !== 8453 })
  }
  if (getPaymentAdapter('tempo').isEnabled(env)) {
    try {
      methods.push({ id: 'tempo', testnet: getTempoConfig(env).testnet })
    } catch (error) {
      logError('CONFIG', `tempo not offered error=${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return methods
}
