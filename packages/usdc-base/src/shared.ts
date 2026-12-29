import { Method, z } from 'mppx'
import {
  decodeEventLog,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddressEqual,
  keccak256,
  stringToHex,
} from 'viem'
import { base } from 'viem/chains'

export const USDC_BASE_ADDRESS = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
export const USDC_DECIMALS = 6
export const USDC_BASE_CHAIN_ID = base.id
export const usdcBaseMethodName = 'usdcbase'
export const USDC_REFERENCE_STRATEGY = 'calldata-suffix-keccak256'

export const usdcBaseRequestSchema = z.object({
  amount: z.string(),
  currency: z.literal('usdc'),
  recipient: z.string(),
  description: z.optional(z.string()),
  methodDetails: z.object({
    chainId: z.literal(USDC_BASE_CHAIN_ID),
    network: z.literal('base'),
    token: z.literal(USDC_BASE_ADDRESS),
    referenceStrategy: z.optional(z.literal(USDC_REFERENCE_STRATEGY)),
  }),
})

export const usdcBaseCredentialPayloadSchema = z.object({
  txid: z.hash(),
})

export const usdcBaseMethod = Method.from({
  name: usdcBaseMethodName,
  intent: 'charge',
  schema: {
    request: usdcBaseRequestSchema,
    credential: {
      payload: usdcBaseCredentialPayloadSchema,
    },
  },
})

export type UsdcBaseRequest = z.output<typeof usdcBaseRequestSchema>
export type UsdcBaseCredentialPayload = z.output<typeof usdcBaseCredentialPayloadSchema>

export type VerifyTransferResult = {
  observedAmount?: string
  recipient?: string
  txid: string
  valid: boolean
}

export type VerifyTransferFn = (parameters: {
  challengeId: string
  request: UsdcBaseRequest
  txid: string
}) => Promise<VerifyTransferResult>

export function deriveCalldataReference(challengeId: string): `0x${string}` {
  return keccak256(stringToHex(challengeId))
}

/**
 * Builds ERC-20 `transfer` calldata. When `reference` (32 bytes) is provided it is appended
 * after the ABI-encoded arguments; the USDC contract ignores trailing calldata.
 */
export function buildTransferData(
  to: string,
  amountAtomic: string,
  reference?: `0x${string}`,
): `0x${string}` {
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [getAddress(to), BigInt(amountAtomic)],
  })
  return reference ? (`${data}${reference.slice(2)}` as `0x${string}`) : data
}

export function didFromAddress(address: string): string {
  return `did:pkh:eip155:${USDC_BASE_CHAIN_ID}:${getAddress(address)}`
}

export function amountDecimal(amountAtomic: string): string {
  return formatUnits(BigInt(amountAtomic), USDC_DECIMALS)
}

/** Emitted by the token for every EIP-3009 transfer (`transferWithAuthorization` and friends). */
const AUTHORIZATION_USED_TOPIC = keccak256(stringToHex('AuthorizationUsed(address,bytes32)'))

export function receiptMatchesTransfer(parameters: {
  expectedAmount: string
  expectedRecipient: string
  logs: readonly {
    address?: `0x${string}` | string
    data: `0x${string}`
    topics: readonly `0x${string}`[]
  }[]
}): { matches: boolean; observedAmount?: string; recipient?: string } {
  const { expectedAmount, expectedRecipient, logs } = parameters
  // EIP-3009 settlements (x402 among them) are redeemed through their own authorization flow and
  // must never count a second time as a `usdcbase` transfer. Checked over all logs before any
  // Transfer is matched.
  const usesAuthorization = logs.some(
    (log) =>
      log.address &&
      isAddressEqual(getAddress(log.address), USDC_BASE_ADDRESS) &&
      log.topics[0]?.toLowerCase() === AUTHORIZATION_USED_TOPIC,
  )
  if (usesAuthorization) return { matches: false }

  for (const log of logs) {
    if (!log.address || !isAddressEqual(getAddress(log.address), USDC_BASE_ADDRESS)) continue
    const decoded = decodeEventLog({
      abi: erc20Abi,
      data: log.data,
      topics: [...log.topics] as [`0x${string}`, ...`0x${string}`[]],
    })
    if (decoded.eventName !== 'Transfer') continue
    if (!decoded.args.to || decoded.args.value === undefined) continue
    const recipient = getAddress(decoded.args.to)
    const observedAmount = decoded.args.value.toString()
    if (
      isAddressEqual(recipient, getAddress(expectedRecipient)) &&
      observedAmount === expectedAmount
    ) {
      return { matches: true, observedAmount, recipient }
    }
  }

  return { matches: false }
}
