import type { MatchedRoute, PimpEndpoint } from './types.js'

export const DEFAULT_ROUTE_PATH = '/'
export const MAX_ROUTE_PATH_LENGTH = 512

export function matchRoutePrice(
  endpoint: PimpEndpoint,
  path: string,
): MatchedRoute | null {
  const normalizedPath = normalizeRoutePath(path)
  if (endpoint.routePricesAtomic && Object.keys(endpoint.routePricesAtomic).length > 0) {
    const priceAtomic = endpoint.routePricesAtomic[normalizedPath]
    if (!priceAtomic) return null
    return {
      path: normalizedPath,
      priceAtomic,
    }
  }
  if (!endpoint.priceAtomic) return null
  return {
    path: DEFAULT_ROUTE_PATH,
    priceAtomic: endpoint.priceAtomic,
  }
}

export function normalizeRoutePath(value: string) {
  if (!value) {
    throw new Error('route path must not be empty')
  }
  if (value.length > MAX_ROUTE_PATH_LENGTH) {
    throw new Error(`route path must be at most ${MAX_ROUTE_PATH_LENGTH} characters`)
  }
  if (value.includes('?') || value.includes('#')) {
    throw new Error('route path must not include query strings or fragments')
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error('route path must not be empty')
  }
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  if (normalized !== '/' && normalized.endsWith('/')) {
    return normalized.slice(0, -1)
  }
  return normalized
}
