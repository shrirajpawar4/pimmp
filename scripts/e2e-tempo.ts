/**
 * End-to-end paid call against a gateway URL using the stock mppx Tempo client (the same
 * credential flow Visa CLI uses: a pull credential the server broadcasts).
 *
 *   E2E_TEMPO_PRIVATE_KEY=0x... npx tsx scripts/e2e-tempo.ts <url> [mainnet|testnet]
 *
 * Defaults to testnet (Moderato). The key is read from the environment and never printed.
 */
import { Mppx, tempo } from 'mppx/client'
import { Receipt } from 'mppx'
import { privateKeyToAccount } from 'viem/accounts'

const TEMPO_CHAIN_IDS = { mainnet: 4217, testnet: 42431 } as const

async function main() {
  const [, , url, networkArg = 'testnet'] = process.argv
  if (!url) throw new Error('usage: e2e-tempo.ts <url> [mainnet|testnet]')
  if (networkArg !== 'mainnet' && networkArg !== 'testnet') {
    throw new Error('network must be mainnet or testnet')
  }
  const privateKey = process.env.E2E_TEMPO_PRIVATE_KEY
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error('E2E_TEMPO_PRIVATE_KEY must be a 0x-prefixed 32-byte hex private key')
  }
  const account = privateKeyToAccount(privateKey as `0x${string}`)

  const mppx = Mppx.create({
    methods: [
      tempo({
        account,
        expectedChainId: TEMPO_CHAIN_IDS[networkArg],
        mode: 'pull',
      }),
    ],
    polyfill: false,
  })

  console.log(`payer: ${account.address}`)
  const response = await mppx.fetch(url)
  console.log(`status: ${response.status}`)
  console.log(`x-pimpp-payment-status: ${response.headers.get('x-pimpp-payment-status')}`)
  const header = response.headers.get('payment-receipt')
  if (header) {
    const receipt = Receipt.deserialize(header)
    console.log(`receipt: method=${receipt.method} status=${receipt.status} timestamp=${receipt.timestamp}`)
    console.log(`tx: ${receipt.reference}`)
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
