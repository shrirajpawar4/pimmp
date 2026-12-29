/**
 * Worker entry: the HTTP app plus the Durable Object class that holds its state. The app does not
 * import this file, so Node tests can load it without `cloudflare:workers`.
 */
import { DurableObject } from 'cloudflare:workers'

import { type Command, Store } from './store.js'
import type { Bindings } from './types.js'

export { default } from './index.js'

/** An alarm this late has used up its retries and will not fire. */
const ALARM_OVERDUE_MS = 10 * 60 * 1000

export class PimppStore extends DurableObject<Bindings> {
  private readonly store: Store
  private alarmAt: number | null = null

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env)
    this.store = new Store(ctx.storage.sql)
    ctx.blockConcurrencyWhile(async () => {
      this.alarmAt = await ctx.storage.getAlarm()
    })
  }

  /** Synchronous from first read to last write, so requests cannot interleave. */
  exec(commands: Command[], unpaid = false) {
    const results = this.ctx.storage.transactionSync(() => this.store.run(commands, unpaid))
    this.schedule(this.store.takeWakeAt())
    return results
  }

  async alarm() {
    const next = this.ctx.storage.transactionSync(() => this.store.sweep())
    this.alarmAt = next
    if (next !== null) await this.ctx.storage.setAlarm(next)
  }

  private schedule(at: number | null) {
    if (at === null) return
    const current = this.alarmAt
    if (current !== null && at >= current && current >= Date.now() - ALARM_OVERDUE_MS) return
    this.alarmAt = at
    // Not awaited: cleanup must never fail a payment.
    this.ctx.storage.setAlarm(at).catch(() => {
      this.alarmAt = null
    })
  }
}
