import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Challenge, Credential, Receipt } from 'mppx'

import {
  buildTransferData,
  deriveCalldataReference,
  receiptMatchesTransfer,
  USDC_BASE_ADDRESS,
  USDC_REFERENCE_STRATEGY,
  usdcBase,
  usdcBaseClient,
  usdcBaseMethod,
  usdcBaseRequestSchema,
  verifyTransferWithRpc,
} from '../src/index.js'

const verifyTransferWithRpcForTest = verifyTransferWithRpc as unknown as (
  parameters: Parameters<typeof verifyTransferWithRpc>[0] & {
    client: ReturnType<typeof createRpcClient>
    delay: (ms: number) => Promise<void>
  },
) => ReturnType<typeof verifyTransferWithRpc>

describe('usdc-base schemas', () => {
  it('parses the request shape', () => {
    const request = usdcBaseRequestSchema.parse({
      amount: '1000000',
      currency: 'usdc',
      recipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
      methodDetails: {
        chainId: 8453,
        network: 'base',
        token: USDC_BASE_ADDRESS,
      },
    })
    assert.equal(request.currency, 'usdc')
    assert.equal(request.methodDetails.network, 'base')
  })
})

describe('usdcBase server', () => {
  it('verifies a transaction via injected verifier', async () => {
    const method = usdcBase({
      verifyTransfer: async ({ challengeId, request, txid }) => {
        assert.equal(challengeId, 'challenge-1')
        assert.equal(request.amount, '1000000')
        assert.equal(txid, '0xtx')
        return { txid, valid: true }
      },
    })

    const challenge = Challenge.fromMethod(usdcBaseMethod, {
      id: 'challenge-1',
      realm: 'pimpp.fun',
      request: {
        amount: '1000000',
        currency: 'usdc',
        recipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
        methodDetails: {
          chainId: 8453,
          network: 'base',
          token: USDC_BASE_ADDRESS,
        },
      },
    })

    const credential = Credential.from({
      challenge,
      payload: {
        txid: '0xtx',
      },
    })

    const receipt = await method.verify({
      credential: credential as Parameters<typeof method.verify>[0]['credential'],
      request: challenge.request,
    })

    assert.deepEqual(
      { ...receipt, timestamp: 'redacted' },
      { ...Receipt.from({ method: 'usdc-base', reference: '0xtx', status: 'success', timestamp: receipt.timestamp }), timestamp: 'redacted' },
    )
  })
})

describe('usdcBase client', () => {
  it('serializes a credential after creating payment', async () => {
    const client = usdcBaseClient({
      createPayment: async ({ challengeId, request }) => {
        assert.equal(challengeId, 'challenge-2')
        assert.equal(request.amount, '250000')
        return { source: 'did:pkh:eip155:8453:0x1234', txid: '0xpaid' }
      },
    })

    const challenge = Challenge.fromMethod(usdcBaseMethod, {
      id: 'challenge-2',
      realm: 'pimpp.fun',
      request: {
        amount: '250000',
        currency: 'usdc',
        recipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
        methodDetails: {
          chainId: 8453,
          network: 'base',
          token: USDC_BASE_ADDRESS,
        },
      },
    })

    const serialized = await client.createCredential({
      challenge: challenge as Parameters<typeof client.createCredential>[0]['challenge'],
    })
    const parsed = Credential.deserialize<{ txid: string }>(serialized)
    assert.equal(parsed.payload.txid, '0xpaid')
    assert.equal(parsed.source, 'did:pkh:eip155:8453:0x1234')
  })
})

describe('receiptMatchesTransfer', () => {
  it('finds a matching transfer log', () => {
    const transferTopic =
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
    const fromTopic = `0x${'0'.repeat(24)}1111111111111111111111111111111111111111`
    const toTopic = `0x${'0'.repeat(24)}742d35cc6634c0532925a3b844bc9e7595f8fe00`
    const valueHex = `0x${(1000000n).toString(16).padStart(64, '0')}` as `0x${string}`

    const matched = receiptMatchesTransfer({
      expectedAmount: '1000000',
      expectedRecipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
      logs: [
        {
          address: USDC_BASE_ADDRESS,
          data: valueHex,
          topics: [transferTopic, fromTopic as `0x${string}`, toTopic as `0x${string}`],
        },
      ],
    })

    assert.equal(matched.matches, true)
    assert.equal(matched.observedAmount, '1000000')
  })
})

describe('verifyTransferWithRpc confirmations', () => {
  it('keeps the default polling behavior', async () => {
    const delays: number[] = []
    const client = createRpcClient([100n, 101n])

    const result = await verifyTransferWithRpcForTest({
      challengeId: 'challenge-1',
      client,
      delay: async (ms) => {
        delays.push(ms)
      },
      request: createRequest(),
      txid: createTxid(1n),
    })

    assert.equal(result.valid, true)
    assert.deepEqual(delays, [1_000])
    assert.equal(client.getBlockNumberCalls, 2)
  })

  it('honors custom confirmation blocks, attempts, and interval', async () => {
    const delays: number[] = []
    const client = createRpcClient([100n, 101n, 102n, 103n])

    const result = await verifyTransferWithRpcForTest({
      challengeId: 'challenge-1',
      client,
      confirmationBlocks: 3,
      confirmationPollAttempts: 3,
      confirmationPollIntervalMs: 5,
      delay: async (ms) => {
        delays.push(ms)
      },
      request: createRequest(),
      txid: createTxid(2n),
    })

    assert.equal(result.valid, true)
    assert.deepEqual(delays, [5, 5, 5])
    assert.equal(client.getBlockNumberCalls, 4)
  })
})

describe('verifyTransferWithRpc rejections', () => {
  const run = (client: ReturnType<typeof createRpcClient>, extra: Record<string, unknown> = {}) =>
    verifyTransferWithRpcForTest({
      challengeId: 'challenge-1',
      client,
      delay: async () => {},
      request: createRequest(),
      txid: createTxid(9n),
      ...extra,
    })

  it('rejects a reverted transaction', async () => {
    const client = createRpcClient([100n, 101n], { status: 'reverted' })
    assert.equal((await run(client)).valid, false)
  })

  it('rejects a transfer with insufficient confirmations', async () => {
    const client = createRpcClient([100n, 100n, 100n, 100n, 100n, 100n, 100n, 100n, 100n, 100n, 100n, 100n])
    assert.equal((await run(client, { confirmationPollAttempts: 2, confirmationBlocks: 5 })).valid, false)
  })

  it('rejects a log emitted by a non-USDC token contract', async () => {
    const client = createRpcClient([100n, 101n], {
      log: { ...createTransferLog(), address: '0x0000000000000000000000000000000000000001' },
    })
    assert.equal((await run(client)).valid, false)
  })

  it('rejects the wrong recipient', async () => {
    const client = createRpcClient([100n, 101n])
    const result = await run(client, {
      request: { ...createRequest(), recipient: '0x1111111111111111111111111111111111111111' },
    })
    assert.equal(result.valid, false)
  })

  it('rejects amounts that are less or more than the request', async () => {
    assert.equal(
      (await run(createRpcClient([100n, 101n]), { request: { ...createRequest(), amount: '1000001' } })).valid,
      false,
    )
    assert.equal(
      (await run(createRpcClient([100n, 101n]), { request: { ...createRequest(), amount: '999999' } })).valid,
      false,
    )
  })

  it('rejects an unsupported chainId', async () => {
    const request = createRequest()
    await assert.rejects(
      () => run(createRpcClient([100n, 101n]), { request: { ...request, methodDetails: { ...request.methodDetails, chainId: 1 } } }),
      /unsupported chainId/,
    )
  })
})

describe('verifyTransferWithRpc notBefore', () => {
  it('rejects a transfer mined before the challenge was issued', async () => {
    const client = createRpcClient([100n, 101n], { blockTimestamp: 1_000n })
    const result = await verifyTransferWithRpcForTest({
      challengeId: 'challenge-1',
      client,
      delay: async () => {},
      notBefore: 1_001,
      request: createRequest(),
      txid: createTxid(10n),
    })
    assert.equal(result.valid, false)
  })

  it('accepts a transfer mined at or after notBefore', async () => {
    const client = createRpcClient([100n, 101n], { blockTimestamp: 1_001n })
    const result = await verifyTransferWithRpcForTest({
      challengeId: 'challenge-1',
      client,
      delay: async () => {},
      notBefore: 1_001,
      request: createRequest(),
      txid: createTxid(10n),
    })
    assert.equal(result.valid, true)
  })
})

describe('usdc-base calldata reference (strict mode)', () => {
  const strictRequest = () => {
    const request = createRequest()
    return {
      ...request,
      methodDetails: { ...request.methodDetails, referenceStrategy: USDC_REFERENCE_STRATEGY as typeof USDC_REFERENCE_STRATEGY },
    }
  }
  const verify = (client: ReturnType<typeof createRpcClient>) =>
    verifyTransferWithRpcForTest({
      challengeId: 'challenge-1',
      client,
      delay: async () => {},
      request: strictRequest(),
      txid: createTxid(11n),
    })
  const goodInput = () =>
    buildTransferData(
      '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
      '1000000',
      deriveCalldataReference('challenge-1'),
    )

  it('accepts a transfer whose calldata carries the challenge reference', async () => {
    const client = createRpcClient([100n, 101n], { transaction: { input: goodInput(), to: USDC_BASE_ADDRESS } })
    assert.equal((await verify(client)).valid, true)
  })

  it('rejects a missing suffix', async () => {
    const input = buildTransferData('0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00', '1000000')
    const client = createRpcClient([100n, 101n], { transaction: { input, to: USDC_BASE_ADDRESS } })
    assert.equal((await verify(client)).valid, false)
  })

  it('rejects a mismatched suffix', async () => {
    const input = buildTransferData(
      '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
      '1000000',
      deriveCalldataReference('another-challenge'),
    )
    const client = createRpcClient([100n, 101n], { transaction: { input, to: USDC_BASE_ADDRESS } })
    assert.equal((await verify(client)).valid, false)
  })

  it('rejects a transaction not sent directly to the USDC contract', async () => {
    const client = createRpcClient([100n, 101n], {
      transaction: { input: goodInput(), to: '0x0000000000000000000000000000000000000001' },
    })
    assert.equal((await verify(client)).valid, false)
  })

  it('client appends the reference suffix to the transfer calldata', () => {
    const reference = deriveCalldataReference('challenge-1')
    const data = buildTransferData('0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00', '1000000', reference)
    assert.equal(data.endsWith(reference.slice(2)), true)
    assert.equal(data.length, 2 + (4 + 32 + 32 + 32) * 2)
    const plain = buildTransferData('0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00', '1000000')
    assert.equal(data.startsWith(plain), true)
  })
})

function createRequest() {
  return {
    amount: '1000000',
    currency: 'usdc' as const,
    recipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
    methodDetails: {
      chainId: 8453,
      network: 'base' as const,
      token: USDC_BASE_ADDRESS,
    },
  }
}

function createRpcClient(
  blocks: bigint[],
  options: {
    blockTimestamp?: bigint
    log?: ReturnType<typeof createTransferLog>
    status?: 'reverted' | 'success'
    transaction?: { input: `0x${string}`; to: string }
  } = {},
) {
  const client = {
    getBlockNumberCalls: 0,
    async getBlock() {
      return { timestamp: options.blockTimestamp ?? 2_000_000_000n }
    },
    async getTransaction() {
      return options.transaction ?? { input: '0x' as const, to: USDC_BASE_ADDRESS }
    },
    async getBlockNumber() {
      client.getBlockNumberCalls += 1
      return blocks.shift() ?? 100n
    },
    async getTransactionReceipt() {
      return {
        blockNumber: 100n,
        logs: [options.log ?? createTransferLog()],
        status: options.status ?? ('success' as const),
      }
    },
  }
  return client
}

function createTransferLog() {
  const transferTopic =
    '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  const fromTopic = `0x${'0'.repeat(24)}1111111111111111111111111111111111111111`
  const toTopic = `0x${'0'.repeat(24)}742d35cc6634c0532925a3b844bc9e7595f8fe00`
  const valueHex = `0x${(1000000n).toString(16).padStart(64, '0')}` as `0x${string}`

  return {
    address: USDC_BASE_ADDRESS,
    data: valueHex,
    topics: [
      transferTopic as `0x${string}`,
      fromTopic as `0x${string}`,
      toTopic as `0x${string}`,
    ],
  }
}

function createTxid(value: bigint) {
  return `0x${value.toString(16).padStart(64, '0')}`
}
