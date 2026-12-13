/**
 * End-to-end paid call against a gateway URL with the usdc-base client (broadcasts a USDC
 * transfer on Base, then sends the txid). Spends real USDC on Base mainnet; run deliberately.
 *
 *   PIMP_PRIVATE_KEY=0x... BASE_RPC_URL=https://... npx tsx scripts/e2e-usdc-base.ts <url>
 *
 * The key is read from the environment and never printed. `pimpp request <url>` from
 * packages/pimpp-cli does the same without the receipt summary.
 */
import { Mppx } from 'mppx/client'
import { Receipt } from 'mppx'

import { usdcBaseClient } from '@pimpp/usdc-base'

async function main() {
  const url = process.argv[2]
  if (!url) throw new Error('usage: e2e-usdc-base.ts <url>')
  const privateKey = process.env.PIMP_PRIVATE_KEY
  const rpcUrl = process.env.BASE_RPC_URL
  if (!privateKey || !rpcUrl) throw new Error('PIMP_PRIVATE_KEY and BASE_RPC_URL are required')

  const mppx = Mppx.create({
    methods: [usdcBaseClient({ privateKey: privateKey as `0x${string}`, rpcUrl })],
    polyfill: false,
  })
  const response = await mppx.fetch(url)
  console.log(`status: ${response.status}`)
  console.log(`x-pimpp-payment-status: ${response.headers.get('x-pimpp-payment-status')}`)
  const header = response.headers.get('payment-receipt')
  if (header) {
    const receipt = Receipt.deserialize(header)
    console.log(`receipt: method=${receipt.method} status=${receipt.status} tx=${receipt.reference}`)
  } else {
    console.log('receipt: none')
  }
  const body = await response.text()
  console.log(`body: ${body.slice(0, 200)}${body.length > 200 ? '...' : ''}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
