/**
 * End-to-end paid call against a gateway URL using the stock mppx EVM client, followed by a
 * replay of the exact paid request, which must be refused with 409.
 *
 *   E2E_X402_PRIVATE_KEY=0x... npx tsx scripts/e2e-x402.ts <url> [testnet|mainnet] [x402|native]
 *
 * Defaults to testnet (Base Sepolia) and the x402 wire form. The payer needs USDC on the chosen
 * network. The key is read from the environment and never printed.
 */
import { Receipt } from 'mppx'
import { Mppx, evm } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const PAYMENT_HEADERS = { native: 'authorization', x402: 'payment-signature' } as const

async function main() {
  const [, , url, networkArg = 'testnet', modeArg = 'x402'] = process.argv
  if (!url) throw new Error('usage: e2e-x402.ts <url> [testnet|mainnet] [x402|native]')
  if (networkArg !== 'mainnet' && networkArg !== 'testnet') {
    throw new Error('network must be mainnet or testnet')
  }
  if (modeArg !== 'x402' && modeArg !== 'native') {
    throw new Error('mode must be x402 or native')
  }
  const privateKey = process.env.E2E_X402_PRIVATE_KEY
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error('E2E_X402_PRIVATE_KEY must be a 0x-prefixed 32-byte hex private key')
  }
  const account = privateKeyToAccount(privateKey as `0x${string}`)

  let replayPaidRequest: (() => Promise<Response>) | undefined
  let sentHeader: string | undefined
  const recordingFetch: typeof fetch = async (input, init) => {
    // The mppx client passes the payment in `init.headers`; the URL argument is used unchanged.
    const sent = new Headers(init?.headers)
    const header = Object.values(PAYMENT_HEADERS).find((name) => sent.has(name))
    if (header) {
      console.log(`sending: ${header}`)
      if (header !== PAYMENT_HEADERS[modeArg]) {
        throw new Error(`refusing to pay with ${header}; expected ${PAYMENT_HEADERS[modeArg]}`)
      }
      sentHeader = header
      replayPaidRequest = () => fetch(input, init)
    }
    const response = await fetch(input, init)
    // mppx prefers the native challenge when both exist; hiding it forces PAYMENT-SIGNATURE.
    if (modeArg !== 'x402' || response.status !== 402) return response
    const headers = new Headers(response.headers)
    headers.delete('www-authenticate')
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    })
  }

  const mppx = Mppx.create({
    fetch: recordingFetch,
    methods: [
      evm({
        account,
        currencies: [
          networkArg === 'testnet' ? evm.assets.baseSepolia.USDC : evm.assets.base.USDC,
        ],
        maxAmount: '0.05',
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

  if (!replayPaidRequest || sentHeader !== PAYMENT_HEADERS[modeArg]) {
    throw new Error(`no payment was sent with ${PAYMENT_HEADERS[modeArg]}`)
  }
  if (!header) throw new Error('paid request returned no receipt')

  const replay = await replayPaidRequest()
  console.log(`replay status: ${replay.status}`)
  if (replay.status !== 409) throw new Error(`expected the replay to return 409, got ${replay.status}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
