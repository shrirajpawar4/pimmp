import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildRegisterBody,
  parseRegisterArgs,
  parseRequestArgs,
} from '../packages/pimpp-cli/src/cli.js'

describe('parseRegisterArgs', () => {
  it('expands the openai template with a shared price', () => {
    const parsed = parseRegisterArgs([
      'https://pimpp.fun',
      'https://api.openai.com/v1',
      '--template',
      'openai',
      '--price',
      '0.01',
      '--destination-wallet',
      '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
      '--auth-header',
      'authorization=Bearer secret',
    ])

    assert.deepEqual(parsed.routePricesUsdc, {
      '/chat/completions': '0.01',
      '/embeddings': '0.01',
      '/responses': '0.01',
    })
    assert.deepEqual(parsed.authHeader, {
      name: 'authorization',
      value: 'Bearer secret',
    })
    assert.equal(parsed.destinationWallet, '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00')
  })

  it('allows explicit route overrides on top of a template', () => {
    const parsed = parseRegisterArgs([
      'https://pimpp.fun',
      'https://api.github.com',
      '--template',
      'github-rest',
      '--price',
      '0.01',
      '--route',
      '/search/issues=0.05',
    ])

    assert.equal(parsed.routePricesUsdc['/user'], '0.01')
    assert.equal(parsed.routePricesUsdc['/search/repositories'], '0.01')
    assert.equal(parsed.routePricesUsdc['/search/issues'], '0.05')
  })

  it('rejects unknown templates', () => {
    assert.throws(() =>
      parseRegisterArgs([
        'https://pimpp.fun',
        'https://api.example.com',
        '--template',
        'notion',
        '--price',
        '0.01',
      ]),
    )
  })

  it('rejects registrations without any route pricing', () => {
    assert.throws(() =>
      parseRegisterArgs(['https://pimpp.fun', 'https://api.example.com']),
    )
  })
})

describe('register --accept', () => {
  const wallet = '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00'
  const args = ['https://pimpp.fun', 'https://api.example.com', '--route', '/search=0.01']

  it('keeps the request body unchanged without it', () => {
    const body = buildRegisterBody(parseRegisterArgs([...args, '--destination-wallet', wallet]))
    assert.equal(
      JSON.stringify(body),
      `{"baseUrl":"https://api.example.com","destinationWallet":"${wallet}","routePricesUsdc":{"/search":"0.01"}}`,
    )
  })

  it('sends a payments list with usdcbase first', () => {
    const body = buildRegisterBody(
      parseRegisterArgs([...args, '--destination-wallet', wallet, '--accept', 'x402', '--accept', 'tempo']),
    )
    assert.equal('destinationWallet' in body, false)
    assert.deepEqual((body as { payments: unknown }).payments, [
      { method: 'usdcbase', recipient: wallet },
      { method: 'x402' },
      { method: 'tempo' },
    ])
  })

  it('requires a destination wallet and a known method', () => {
    assert.throws(() => parseRegisterArgs([...args, '--accept', 'x402']), /--destination-wallet/)
    assert.throws(() => parseRegisterArgs([...args, '--accept', 'paypal']), /Unknown --accept/)
  })
})

describe('parseRequestArgs', () => {
  it('parses a gateway POST request with headers and body', () => {
    const parsed = parseRequestArgs([
      'https://pimpp.dev/g/openai/v1/responses',
      '--method',
      'post',
      '--header',
      'content-type=application/json',
      '--header',
      'x-test=value',
      '--body',
      '{"model":"gpt-4.1-mini","input":"Say hello"}',
    ])

    assert.equal(parsed.url, 'https://pimpp.dev/g/openai/v1/responses')
    assert.equal(parsed.method, 'POST')
    assert.equal(parsed.headers.get('content-type'), 'application/json')
    assert.equal(parsed.headers.get('x-test'), 'value')
    assert.equal(parsed.body, '{"model":"gpt-4.1-mini","input":"Say hello"}')
  })

  it('defaults to POST when a body is provided without an explicit method', () => {
    const parsed = parseRequestArgs([
      'https://pimpp.dev/g/openai/v1/responses',
      '--body',
      '{"model":"gpt-4.1-mini","input":"Say hello"}',
    ])

    assert.equal(parsed.method, 'POST')
  })
})
