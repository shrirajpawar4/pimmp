import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { USDC_BASE_ADDRESS, USDC_BASE_CHAIN_ID } from '@pimpp/usdc-base'
import { getAddress } from 'viem'

import { getPaymentAdapter } from '../src/payments/index.js'
import { createDefaultUsdcBasePayment } from '../src/payments/usdc-base.js'
import { createWalletOwner } from '../src/registry.js'

describe('payment adapters', () => {
  it('builds the current usdc-base request shape', () => {
    const recipient = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
    const payment = createDefaultUsdcBasePayment(recipient)
    const endpoint = {
      callCount: 0,
      createdAt: Date.now(),
      id: 'endpoint-1',
      originUrl: 'https://api.example.com',
      owner: createWalletOwner(payment),
      payment,
      routePricesAtomic: {
        '/search': '10000',
      },
      upstreamHeaders: {},
      upstreamQuery: {},
    }

    const adapter = getPaymentAdapter(endpoint.payment.method)
    assert.deepEqual(
      adapter.buildChargeRequest(endpoint, { path: '/search', priceAtomic: '10000' }),
      {
        amount: '10000',
        currency: 'usdc',
        recipient,
        description: 'Proxy access for endpoint-1/search',
        methodDetails: {
          chainId: USDC_BASE_CHAIN_ID,
          network: 'base',
          token: USDC_BASE_ADDRESS,
        },
      },
    )
  })
})
