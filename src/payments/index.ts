import type {
  Bindings,
  EndpointPaymentEntry,
  PaymentEntryFor,
  PaymentMethodId,
  PimpEndpoint,
} from '../types.js'
import { tempoAdapter } from './tempo.js'
import type { PaymentMethodAdapter } from './types.js'
import { usdcBaseAdapter } from './usdc-base.js'

/** Insertion order is the `/.well-known/payment` discovery order. */
const PAYMENT_METHOD_ADAPTERS = {
  usdcbase: usdcBaseAdapter,
  tempo: tempoAdapter,
} satisfies { [M in PaymentMethodId]: PaymentMethodAdapter<M> }

export type PaymentAdapterMap = typeof PAYMENT_METHOD_ADAPTERS

export function getPaymentAdapter<M extends PaymentMethodId>(method: M): PaymentAdapterMap[M] {
  return PAYMENT_METHOD_ADAPTERS[method]
}

/** `usdc-base` (the pre-rename id) maps to `usdcbase`; everything else is returned unchanged. */
export function normalizePaymentMethodId(method: string): string {
  return method === 'usdc-base' ? 'usdcbase' : method
}

export function isKnownPaymentMethod(method: string): method is PaymentMethodId {
  return Object.hasOwn(PAYMENT_METHOD_ADAPTERS, method)
}

export function findPaymentAdapter(method: string): PaymentMethodAdapter | undefined {
  const normalized = normalizePaymentMethodId(method)
  return isKnownPaymentMethod(normalized)
    ? (PAYMENT_METHOD_ADAPTERS[normalized] as PaymentMethodAdapter)
    : undefined
}

export function listPaymentAdapters(): PaymentMethodAdapter[] {
  return Object.values(PAYMENT_METHOD_ADAPTERS) as PaymentMethodAdapter[]
}

export type ActivePaymentEntry = { adapter: PaymentMethodAdapter; entry: EndpointPaymentEntry }

/** Entries whose adapter is enabled by this environment, in the endpoint's configured order. */
export function getActivePaymentEntries(
  env: Bindings,
  endpoint: Pick<PimpEndpoint, 'payments'>,
): ActivePaymentEntry[] {
  const active: ActivePaymentEntry[] = []
  for (const entry of endpoint.payments) {
    const adapter = getPaymentAdapter(entry.method) as PaymentMethodAdapter
    if (adapter.isEnabled(env)) active.push({ adapter, entry })
  }
  return active
}

export function getPaymentEntry<M extends PaymentMethodId>(
  endpoint: Pick<PimpEndpoint, 'payments'>,
  method: M,
): PaymentEntryFor<M> | undefined {
  return endpoint.payments.find((entry): entry is PaymentEntryFor<M> => entry.method === method)
}

export { usdcBaseAdapter } from './usdc-base.js'
export { tempoAdapter } from './tempo.js'
export type {
  PaymentHandlerDeps,
  PaymentMethodAdapter,
  PaymentOffer,
  PaymentRequestState,
  TxidPaymentAdapter,
  VerifyTransferResult,
} from './types.js'
