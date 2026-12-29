import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import {
  type X402Config,
  X402_SETTLE_TIMEOUT_MS,
  createCdpJwt,
  createX402SettleClient,
  getX402Config,
  isX402Enabled,
} from '../src/payments/x402-facilitator.js'

const originalFetch = globalThis.fetch
const originalLog = console.log
const TX = `0x${'cd'.repeat(32)}`
const OTHER_TX = `0x${'ef'.repeat(32)}`
const CDP_URL = 'https://api.cdp.coinbase.com/platform/v2/x402'
const PAYLOAD = { x402Version: 2, payload: { signature: '0xsecret' } } as never
const REQUIREMENTS = { network: 'eip155:84532' } as never

let keys: CryptoKeyPair
let secret: string

beforeEach(async () => {
  console.log = () => {}
  keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey)
  secret = Buffer.concat([Buffer.from(jwk.d!, 'base64url'), Buffer.from(jwk.x!, 'base64url')]).toString('base64')
})

afterEach(() => {
  mock.restoreAll()
  globalThis.fetch = originalFetch
  console.log = originalLog
})

describe('x402 config', () => {
  it('is off unless X402_ENABLED is true', () => {
    for (const value of [undefined, '', 'false', '1', 'yes']) {
      assert.equal(isX402Enabled({ X402_ENABLED: value, X402_NETWORK: 'testnet' }), false)
    }
    assert.equal(isX402Enabled({ X402_ENABLED: ' TRUE ', X402_NETWORK: 'testnet' }), true)
  })

  it('selects defaults per network', () => {
    assert.deepEqual(getX402Config({ X402_NETWORK: 'testnet' }), {
      chainId: 84532,
      facilitatorUrl: 'https://x402.org/facilitator',
      network: 'testnet',
    })
    const mainnet = getX402Config({ CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: secret })
    assert.equal(mainnet.chainId, 8453)
    assert.equal(mainnet.facilitatorUrl, CDP_URL)
    assert.deepEqual(mainnet.cdp, { keyId: 'id', secret })
  })

  it('does not attach CDP keys to another facilitator', () => {
    const config = getX402Config({
      CDP_API_KEY_ID: 'id',
      CDP_API_KEY_SECRET: secret,
      X402_FACILITATOR_URL: 'https://facilitator.example.com/x402/',
    })
    assert.equal(config.facilitatorUrl, 'https://facilitator.example.com/x402')
    assert.equal(config.cdp, undefined)
  })

  const invalid: Array<[string, Record<string, string>, RegExp]> = [
    ['bad network', { X402_NETWORK: 'base' }, /X402_NETWORK/],
    ['http URL', { X402_NETWORK: 'testnet', X402_FACILITATOR_URL: 'http://x402.org/facilitator' }, /https/],
    ['garbage URL', { X402_NETWORK: 'testnet', X402_FACILITATOR_URL: 'nope' }, /https/],
    ['CDP without keys', {}, /CDP_API_KEY_ID/],
    ['CDP with a PEM key', { CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: '-----BEGIN EC PRIVATE KEY-----' }, /PEM/],
    ['CDP with a short key', { CDP_API_KEY_ID: 'id', CDP_API_KEY_SECRET: btoa('short') }, /64-byte/],
  ]
  for (const [name, env, message] of invalid) {
    it(`rejects ${name} without throwing from isX402Enabled`, () => {
      assert.throws(() => getX402Config(env), message)
      assert.equal(isX402Enabled({ ...env, X402_ENABLED: 'true' }), false)
    })
  }
})

describe('CDP JWT', () => {
  it('has the expected header and claims and a verifiable signature', async () => {
    const jwt = await createCdpJwt({
      keyId: 'key-1',
      secret,
      method: 'POST',
      host: 'api.cdp.coinbase.com',
      path: '/platform/v2/x402/settle',
      now: 1_700_000_000_000,
    })
    const [header, claims, signature] = jwt.split('.') as [string, string, string]
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
    const { nonce, ...rest } = decode(header)
    assert.match(nonce, /^[0-9a-f]{32}$/)
    assert.deepEqual(rest, { alg: 'EdDSA', typ: 'JWT', kid: 'key-1' })
    assert.deepEqual(decode(claims), {
      sub: 'key-1',
      iss: 'cdp',
      aud: ['cdp_service'],
      iat: 1_700_000_000,
      nbf: 1_700_000_000,
      exp: 1_700_000_120,
      uris: ['POST api.cdp.coinbase.com/platform/v2/x402/settle'],
    })
    assert.equal(
      await crypto.subtle.verify(
        { name: 'Ed25519' },
        keys.publicKey,
        Buffer.from(signature, 'base64url'),
        new TextEncoder().encode(`${header}.${claims}`),
      ),
      true,
    )
  })

  it('is sent to the CDP host only', async () => {
    const seen = stubFetch([ok(), ok()])
    const cdp = { keyId: 'key-1', secret }
    await createX402SettleClient(config({ facilitatorUrl: CDP_URL, cdp })).settle(PAYLOAD, REQUIREMENTS)
    await createX402SettleClient(config({ cdp })).settle(PAYLOAD, REQUIREMENTS)
    assert.equal(seen[0]!.url, `${CDP_URL}/settle`)
    assert.match(seen[0]!.headers.authorization!, /^Bearer [^.]+\.[^.]+\.[^.]+$/)
    assert.equal(seen[1]!.url, 'https://x402.org/facilitator/settle')
    assert.equal(seen[1]!.headers.authorization, undefined)
  })
})

describe('x402 settle request', () => {
  it('posts the x402 v2 body without following redirects', async () => {
    const seen = stubFetch([ok()])
    await createX402SettleClient(config()).settle(PAYLOAD, REQUIREMENTS)
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.init.method, 'POST')
    assert.equal(seen[0]!.init.redirect, 'manual')
    assert.ok(seen[0]!.init.signal)
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      x402Version: 2,
      paymentPayload: PAYLOAD,
      paymentRequirements: REQUIREMENTS,
    })
    assert.equal(X402_SETTLE_TIMEOUT_MS, 30_000)
  })
})

describe('x402 settlement classification', () => {
  const cases: Array<[string, Response, string]> = [
    ['success', ok(), 'settled'],
    ['success with HTTP 500', reply({ success: true, network: 'eip155:84532', transaction: TX }, 500), 'settled'],
    ['success with a malformed transaction', reply({ success: true, network: 'eip155:84532', transaction: '0x1' }), 'unknown'],
    ['nonce already used', failed('invalid_exact_evm_nonce_already_used'), 'used'],
    ['duplicate settlement', failed('duplicate_settlement'), 'used'],
    ['node failure', failed('settle_exact_node_failure'), 'unknown'],
    ['confirmation timeout', failed('settle_exact_evm_transaction_confirmation_timed_out'), 'unknown'],
    ['verification failed', failed('invalid_exact_evm_verification_failed'), 'unknown'],
    ['unknown_error', failed('unknown_error'), 'unknown'],
    ['insufficient funds', failed('insufficient_funds'), 'rejected'],
    ['on-chain revert', failed('settle_exact_failed_onchain'), 'rejected'],
    ['KYT', failed('kyt_risk_detected'), 'rejected'],
    ['location', failed('request_blocked_by_location'), 'rejected'],
    ['preflight', failed('preflight_validation_failed'), 'rejected'],
    ['self send', failed('self_send_not_allowed'), 'rejected'],
    ['amount too low', failed('amount_too_low'), 'rejected'],
    ['missing parameters', failed('missing_parameters'), 'rejected'],
    ['other invalid_*', failed('invalid_exact_evm_signature'), 'rejected'],
    ['unrecognised reason', failed('something_new'), 'unknown'],
    ['no reason', reply({ success: false, network: 'eip155:84532', transaction: '' }), 'unknown'],
    ['redirect', new Response(null, { status: 308, headers: { location: 'https://evil.example' } }), 'unavailable'],
    ...[400, 401, 403, 404, 429].map(
      (status): [string, Response, string] => [`HTTP ${status}`, reply({ errorType: 'x' }, status), 'unavailable'],
    ),
    ['HTTP 500 without a result', new Response('oops', { status: 500 }), 'unknown'],
    ['HTTP 502', new Response('bad gateway', { status: 502 }), 'unknown'],
    ['malformed 2xx', new Response('{}', { status: 200 }), 'unknown'],
  ]
  for (const [name, response, kind] of cases) {
    it(`${name} -> ${kind}, without retry`, async () => {
      const seen = stubFetch([response])
      const outcome = await createX402SettleClient(config()).settle(PAYLOAD, REQUIREMENTS)
      assert.equal(outcome.kind, kind)
      assert.equal(seen.length, 1)
    })
  }
})

describe('x402 settlement retry', () => {
  const pending = () => failed('settlement_pending', TX, 500)
  const timeout = () => new DOMException('timed out', 'TimeoutError')

  it('retries a pending settlement once with the identical body and a fresh JWT', async () => {
    const seen = stubFetch([pending(), ok()])
    const client = createX402SettleClient(
      config({ facilitatorUrl: CDP_URL, cdp: { keyId: 'k', secret } }),
    )
    const outcome = await client.settle(PAYLOAD, REQUIREMENTS)
    assert.equal(outcome.kind, 'settled')
    assert.equal(seen.length, 2)
    assert.equal(seen[0]!.body, seen[1]!.body)
    assert.notEqual(seen[0]!.headers.authorization, seen[1]!.headers.authorization)
  })

  for (const [name, first] of [['pending', pending], ['timeout', timeout], ['network error', () => new TypeError('reset')]] as const) {
    for (const second of ['invalid_exact_evm_nonce_already_used', 'duplicate_settlement', 'insufficient_funds']) {
      it(`stays unknown after ${name} then ${second}`, async () => {
        const seen = stubFetch([first(), failed(second)])
        const outcome = await createX402SettleClient(config()).settle(PAYLOAD, REQUIREMENTS)
        assert.equal(outcome.kind, 'unknown')
        assert.equal(seen.length, 2)
      })
    }
  }

  it('stays unknown when the retry is refused', async () => {
    stubFetch([timeout(), reply({ errorType: 'x' }, 429)])
    const outcome = await createX402SettleClient(config()).settle(PAYLOAD, REQUIREMENTS)
    assert.deepEqual(outcome, { kind: 'unknown', reason: 'timeout' })
  })

  it('keeps the first known transaction', async () => {
    stubFetch([pending(), failed('settlement_pending', OTHER_TX, 500)])
    const first = await createX402SettleClient(config()).settle(PAYLOAD, REQUIREMENTS)
    assert.equal(first.kind === 'unknown' && first.transaction, TX)
    stubFetch([timeout(), failed('settlement_pending', OTHER_TX, 500)])
    const second = await createX402SettleClient(config()).settle(PAYLOAD, REQUIREMENTS)
    assert.equal(second.kind === 'unknown' && second.transaction, OTHER_TX)
  })
})

function config(overrides: Partial<X402Config> = {}): X402Config {
  return {
    chainId: 84532,
    facilitatorUrl: 'https://x402.org/facilitator',
    network: 'testnet',
    ...overrides,
  }
}

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

function ok() {
  return reply({ success: true, network: 'eip155:84532', transaction: TX })
}

function failed(errorReason: string, transaction = '', status = 200) {
  return reply({ success: false, errorReason, network: 'eip155:84532', transaction }, status)
}

function stubFetch(results: Array<Response | Error>) {
  const seen: Array<{ body: string; headers: Record<string, string>; init: RequestInit; url: string }> = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({
      body: String(init.body),
      headers: init.headers as Record<string, string>,
      init,
      url: String(url),
    })
    const result = results.shift()
    if (!result) throw new Error('unexpected extra fetch')
    if (result instanceof Error) throw result
    return result
  }) as typeof fetch
  return seen
}
