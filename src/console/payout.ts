/**
 * Checks on a payout address typed or pasted by a seller. Money sent to a wrong one cannot be
 * recovered, so known sinks are always refused and contracts need an explicit confirmation.
 */
import { USDC_BASE_ADDRESS } from '@pimpp/usdc-base'
import { evm } from 'mppx/server'
import { createPublicClient, getAddress, http, isAddress } from 'viem'
import { base } from 'viem/chains'

import { logWarn } from '../log.js'
import { TEMPO_OUSD_ADDRESS } from '../payments/tempo.js'
import type { Bindings } from '../types.js'
import { ConsoleError, invalidRequest, safeDetail } from './http.js'

const RPC_TIMEOUT_MS = 10_000
/** Zero, the precompiles and `0x…dEaD`. */
const LOW_ADDRESS_MAX = 0xffffn
const SYSTEM_FIRST = 0x4200000000000000000000000000000000000000n
const SYSTEM_LAST = 0x420000000000000000000000000000000000ffffn
const TOKENS = new Set(
  [USDC_BASE_ADDRESS, evm.assets.baseSepolia.USDC.address, TEMPO_OUSD_ADDRESS].map((address) =>
    address.toLowerCase(),
  ),
)
/** EIP-7702: an ordinary account that delegates to code still controls what it receives. */
const DELEGATION = /^0xef0100[0-9a-fA-F]{40}$/

/** What the address is for: it decides the wording of the refusals that mention the money. */
export type AddressPurpose = 'payout' | 'send'

const LOST = {
  payout: 'Money sent to that address is lost. Enter your own wallet address.',
  send: 'Money sent to that address is lost. Check where you want to send it.',
}
const CONTRACT = {
  payout:
    'That address is a contract on Base. Continue only if it is a smart wallet you control, such as a Safe. Token and exchange contracts lose the money.',
  send: 'That address is a contract on Base. Continue only if you know it accepts USDC, such as a Safe. Token and other contracts can lose the money.',
}

/** The checksummed address, or a 400. No network. */
export function parsePayout(value: string, purpose: AddressPurpose = 'payout'): `0x${string}` {
  const text = value.trim()
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) {
    throw invalidRequest(
      /\.[a-z]{2,}$/i.test(text)
        ? 'Paste the 0x address, not a name.'
        : 'Enter an address on Base: 0x and 40 hex digits.',
      'payout',
    )
  }
  if (!isAddress(text)) {
    throw invalidRequest('That address has a typo: its checksum does not match. Copy it again.', 'payout')
  }
  const number = BigInt(text)
  if (number <= LOW_ADDRESS_MAX || (number >= SYSTEM_FIRST && number <= SYSTEM_LAST) || TOKENS.has(text.toLowerCase())) {
    throw invalidRequest(LOST[purpose], 'payout')
  }
  return getAddress(text)
}

/** 422 `confirm_payout` for a contract on Base, or when that could not be checked. */
export async function checkPayout(env: Bindings, address: `0x${string}`, purpose: AddressPurpose = 'payout') {
  const code = await readCode(env, address)
  if (code === null) {
    throw confirmPayout('We could not check that address right now. Check every character before you continue.')
  }
  if (code === '0x' || DELEGATION.test(code)) return
  throw confirmPayout(CONTRACT[purpose])
}

async function readCode(env: Bindings, address: `0x${string}`) {
  if (!env.BASE_RPC_URL) return null
  const client = createPublicClient({
    chain: base,
    transport: http(env.BASE_RPC_URL, { retryCount: 1, timeout: RPC_TIMEOUT_MS }),
  })
  try {
    // Not `getCode`: it reads a reply without a result as "no code".
    const code: unknown = await client.request({ method: 'eth_getCode', params: [address, 'latest'] })
    if (typeof code === 'string' && /^0x[0-9a-fA-F]*$/.test(code)) return code
    logWarn('CONSOLE', 'payout check failed error=unreadable reply')
  } catch (error) {
    logWarn('CONSOLE', `payout check failed error=${safeDetail(error)}`)
  }
  return null
}

function confirmPayout(message: string) {
  return new ConsoleError(422, 'confirm_payout', message, 'payout')
}
