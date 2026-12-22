import { Effect, Schema } from 'effect'
import { QuotaReading } from './usage-contracts.ts'
import type { UsageStoreShape } from './usage-store.ts'

/** `accounts.quotaHistory`'s answer, only what a rise needs: ai-accounts depends on this plugin, so it is read by id. */
export const decodeQuotaHistory = Schema.decodeUnknownEffect(Schema.Struct({ readings: Schema.Array(QuotaReading) }))

/** A provider moves a window's reset by a few seconds between reads: within this, it is the same window. */
const resetJitterMs = 5 * 60_000

interface RiseSpan {
  readonly window: string
  readonly label: string
  readonly from: number
  readonly to: number
  readonly fromPercent: number
  readonly toPercent: number
}

/**
 * Each window that rose between two consecutive readings. A window whose reset passed in between starts again from 0 %
 * at that reset, so the rise covers only the new allowance.
 */
const risesOf = (readings: ReadonlyArray<QuotaReading>): ReadonlyArray<RiseSpan> =>
  readings.slice(1).flatMap((after, index) => {
    const before = readings[index]
    if (before === undefined) return []
    return after.windows.flatMap(window => {
      const earlier = before.windows.find(candidate => candidate.id === window.id)
      if (earlier === undefined) return []
      const reset =
        earlier.resetsAt !== null &&
        earlier.resetsAt <= after.firstAt &&
        (window.resetsAt === null || Math.abs(window.resetsAt - earlier.resetsAt) > resetJitterMs)
      const fromPercent = reset ? 0 : earlier.usedPercent
      if (window.usedPercent <= fromPercent) return []
      return [
        {
          window: window.id,
          label: window.label,
          from: reset ? Math.max(before.lastAt, earlier.resetsAt ?? before.lastAt) : before.lastAt,
          to: after.firstAt,
          fromPercent,
          toPercent: window.usedPercent,
        },
      ]
    })
  })

/** The rises of `readings`, each with the calls the store recorded on `account` while it rose. */
export const quotaRises = Effect.fn('usage quota rises')(function* (options: {
  readonly store: UsageStoreShape
  readonly account: string
  readonly readings: ReadonlyArray<QuotaReading>
}) {
  return yield* Effect.forEach(
    risesOf(options.readings),
    rise =>
      Effect.map(options.store.report({ groupBy: 'account', account: options.account, from: rise.from, to: rise.to }), report => {
        const group = report.groups[0]
        return { ...rise, requests: group?.calls ?? 0, tokens: group === undefined ? 0 : group.inputTokens + group.outputTokens }
      }),
    { concurrency: 4 },
  )
})
