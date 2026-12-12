import type { PaymentMethodId } from '../types.js'
import type { PaymentMethodAdapter } from './types.js'
import { usdcBaseAdapter } from './usdc-base.js'

const PAYMENT_METHOD_ADAPTERS: Record<PaymentMethodId, PaymentMethodAdapter> = {
  'usdc-base': usdcBaseAdapter,
}

export function getPaymentAdapter(method: PaymentMethodId): PaymentMethodAdapter {
  return PAYMENT_METHOD_ADAPTERS[method]
}

export { usdcBaseAdapter } from './usdc-base.js'
export type { PaymentMethodAdapter, VerifyTransferResult } from './types.js'
