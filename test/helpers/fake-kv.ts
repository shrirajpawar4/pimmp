/** In-memory KV namespace with a failure switch. */
export class FakeKv {
  readonly store = new Map<string, string>()
  fail?: (operation: 'get' | 'put' | 'delete', key: string) => boolean

  private check(operation: 'get' | 'put' | 'delete', key: string) {
    if (this.fail?.(operation, key)) throw new Error(`kv ${operation} unavailable`)
  }

  async get(key: string) {
    this.check('get', key)
    return this.store.get(key) ?? null
  }

  async put(key: string, value: string) {
    this.check('put', key)
    this.store.set(key, value)
  }

  async delete(key: string) {
    this.check('delete', key)
    this.store.delete(key)
  }

  get namespace() {
    return this as unknown as KVNamespace
  }
}
