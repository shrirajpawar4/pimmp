import { Method, Receipt } from 'mppx'
import { createPublicClient, http } from 'viem'
import { tempo, tempoModerato } from 'viem/chains'

import {
  deriveChallengeReference,
  receiptMatchesTransferWithReference,
  type TempoUsdRequest,
  type VerifyTransferFn,
  type VerifyTransferResult,
  tempoUsdMethod,
  tempoUsdRequestSchema,
} from './shared.js'

export type TempoUsdServerOptions = {
  rpcUrl?: string
  verifyTransfer?: VerifyTransferFn
}

type TempoRpcClient = {
  getBlock(parameters: { blockNumber: bigint }): Promise<{ timestamp: bigint }>
  getTransactionReceipt(parameters: { hash: `0x${string}` }): Promise<{
    blockNumber: bigint
    logs: Parameters<typeof receiptMatchesTransferWithReference>[0]['logs']
    status: 'success' | 'reverted'
  }>
}

export function tempoUsd(parameters: TempoUsdServerOptions = {}) {
  return Method.toServer(tempoUsdMethod, {
    async verify({ credential, request }) {
      const txid = credential.payload.txid
      const challengeId = credential.challenge.id
      const result = parameters.verifyTransfer
        ? await parameters.verifyTransfer({ challengeId, request, txid })
        : await verifyTransferWithRpc({
            challengeId,
            request,
            rpcUrl: parameters.rpcUrl,
            txid,
          })

      if (!result.valid) {
        throw new Error('payment not verified')
      }

      return Receipt.from({
        method: tempoUsdMethod.name,
        status: 'success',
        timestamp: new Date().toISOString(),
        reference: result.txid,
      })
    },
  })
}

export async function verifyTransferWithRpc(
  parameters: {
    challengeId: string
    /** Unix seconds. Transfers mined in a block older than this are rejected. */
    notBefore?: number
    request: TempoUsdRequest
    rpcUrl?: string
    txid: string
  },
  internals: { client?: TempoRpcClient } = {},
): Promise<VerifyTransferResult> {
  const { challengeId, rpcUrl, txid } = parameters
  const request = tempoUsdRequestSchema.parse(parameters.request)
  if (!rpcUrl && !internals.client) {
    throw new Error('rpcUrl is required when verifyTransfer is not provided')
  }

  const client: TempoRpcClient =
    internals.client ??
    createPublicClient({
      chain: getTempoChain(request.methodDetails.chainId),
      transport: http(rpcUrl),
    })

  const receipt = await client.getTransactionReceipt({ hash: txid as `0x${string}` })
  if (receipt.status !== 'success') {
    return { txid, valid: false }
  }

  if (parameters.notBefore !== undefined) {
    const block = await client.getBlock({ blockNumber: receipt.blockNumber })
    if (block.timestamp < BigInt(parameters.notBefore)) {
      return { txid, valid: false }
    }
  }

  const expectedMemo = deriveChallengeReference(challengeId)
  const matched = receiptMatchesTransferWithReference({
    expectedAmount: request.amount,
    expectedMemo,
    expectedRecipient: request.recipient,
    expectedToken: request.methodDetails.token,
    logs: receipt.logs,
  })

  return {
    missingReference: matched.missingReference,
    observedAmount: matched.observedAmount,
    observedMemo: matched.observedMemo,
    recipient: matched.recipient,
    txid,
    valid: matched.matches,
  }
}

function getTempoChain(chainId: TempoUsdRequest['methodDetails']['chainId']) {
  if (chainId === tempo.id) {
    return tempo
  }
  return tempoModerato
}
