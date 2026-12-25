/**
 * Opt an existing endpoint into the Tempo charge offer by updating its KV record.
 * Dry run by default; pass --apply to write.
 *
 *   npx tsx scripts/enable-tempo.ts <endpointId> [recipient] [--apply]
 *   npx tsx scripts/enable-tempo.ts <endpointId> --disable [--apply]
 *
 * Edits the endpoint's `payments` list (adds, replaces or removes the tempo entry) and keeps the legacy
 * `payment.tempo` mirror in sync; older records without `payments` only get `payment.tempo` updated.
 * `recipient` defaults to the endpoint's usdcbase recipient. KV is reached through the
 * Cloudflare REST API; required environment:
 *   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, ENDPOINTS_KV_NAMESPACE_ID
 */
import { updateEndpointTempoOffer } from '../src/registry.js'

function requireEnv(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

function createKvNamespace() {
  const base = `https://api.cloudflare.com/client/v4/accounts/${requireEnv('CLOUDFLARE_ACCOUNT_ID')}/storage/kv/namespaces/${requireEnv('ENDPOINTS_KV_NAMESPACE_ID')}/values`
  const headers = { authorization: `Bearer ${requireEnv('CLOUDFLARE_API_TOKEN')}` }
  return {
    async get(key: string) {
      const response = await fetch(`${base}/${encodeURIComponent(key)}`, { headers })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`KV get failed: ${response.status}`)
      return response.text()
    },
    async put(key: string, value: string) {
      const response = await fetch(`${base}/${encodeURIComponent(key)}`, {
        body: value,
        headers: { ...headers, 'content-type': 'text/plain' },
        method: 'PUT',
      })
      if (!response.ok) throw new Error(`KV put failed: ${response.status}`)
    },
  } as unknown as KVNamespace
}

async function main() {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const disable = args.includes('--disable')
  const [id, recipient] = args.filter((arg) => !arg.startsWith('--'))
  if (!id) throw new Error('usage: enable-tempo.ts <endpointId> [recipient] [--disable] [--apply]')

  const result = await updateEndpointTempoOffer(createKvNamespace(), id, {
    apply,
    recipient: disable ? null : (recipient ?? true),
  })
  console.log(`endpoint: ${id}`)
  console.log(`before: ${JSON.stringify(result.before ?? null)}`)
  console.log(`after:  ${JSON.stringify(result.after ?? null)}`)
  console.log(apply ? 'written' : 'dry run (pass --apply to write)')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
