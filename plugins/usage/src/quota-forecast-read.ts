import { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Effect, Schema } from 'effect'
import { QuotaCover } from './quota-cover.ts'
import { type ForecastAccountInput, type ForecastReading, QuotaForecasts, dayMs, hourMs } from './quota-forecast.ts'
import type { QuotaForecast } from './usage-forecast-contracts.ts'

const WindowRead = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.Int),
  windowMinutes: Schema.NullOr(Schema.Number),
})

/** `accounts.list` and `accounts.quotaHistory`, only what a forecast needs: ai-accounts depends on this plugin, so both are read by id. */
const decodeAccounts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      account: Schema.Struct({ id: Schema.String, kind: Schema.String, displayName: Schema.String }),
      quota: Schema.NullOr(
        Schema.Struct({ state: Schema.Literals(['known', 'unreported', 'unknown']), checkedAt: Schema.Int, windows: Schema.Array(WindowRead) }),
      ),
    }),
  ),
)
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Struct({ readings: Schema.Array(Schema.Struct({ firstAt: Schema.Int, lastAt: Schema.Int, windows: Schema.Array(WindowRead) })) }),
)

/**
 * What the account looks like now: the answer of its CLI, else, when that read failed, the last recorded one while it is
 * under a day old. One refused read must not take an account out of the forecast; its age stays on screen.
 */
const presentOf = (
  quota: { readonly state: string; readonly checkedAt: number; readonly windows: ForecastReading['windows'] } | null,
  readings: ReadonlyArray<ForecastReading>,
  now: number,
): Pick<ForecastAccountInput, 'state' | 'readAt' | 'windows'> => {
  if (quota?.state === 'known') return { state: 'known', readAt: quota.checkedAt, windows: quota.windows }
  if (quota?.state === 'unreported') return { state: 'unreported', readAt: quota.checkedAt, windows: [] }
  const last = readings.at(-1)
  if (last !== undefined && now - last.lastAt < dayMs) return { state: 'known', readAt: last.lastAt, windows: last.windows }
  return { state: 'unread', readAt: quota?.checkedAt ?? null, windows: [] }
}

/** The longest window a provider names is a month: its forecast needs the readings since it started. */
const longestWindowMs = 31 * dayMs

/** The forecast of every enabled account, from ai-accounts' recorded readings. */
export const readQuotaForecast = Effect.fn('usage quota forecast read')(function* () {
  const kernel = yield* Kernel
  const now = yield* Clock.currentTimeMillis
  // The accounts are ai-accounts': without it the quota is unknown, never an empty list.
  const views = yield* kernel.invokeEncoded('accounts.list', { enabled: true }).pipe(
    Effect.flatMap(decodeAccounts),
    Effect.orElseSucceed(() => null),
  )
  if (views === null) return { now, accounts: null, services: [] } satisfies QuotaForecast

  // Keep the full day used for pace plus its boundary. The older history is drawn by the hour.
  const thin = { every: hourMs, before: now - dayMs - hourMs }
  const inputs = yield* Effect.forEach(
    views,
    ({ account, quota }) =>
      kernel.invokeEncoded('accounts.quotaHistory', { account: account.id, from: now - longestWindowMs, to: now + 1, thin }).pipe(
        Effect.flatMap(decodeHistory),
        Effect.map(history => history.readings),
        // The present reading still says how full the account is; only its pace is unknown.
        Effect.orElseSucceed(() => []),
        Effect.tap(() => Effect.yieldNow),
        Effect.map((readings): ForecastAccountInput => ({
          id: account.id,
          name: account.displayName,
          kind: account.kind,
          ...presentOf(quota, readings, now),
          readings,
        })),
      ),
    { concurrency: 1 },
  )
  const accounts = QuotaForecasts.accounts({ accounts: inputs, now })
  yield* Effect.yieldNow
  yield* Effect.annotateCurrentSpan({
    'usage.accounts': accounts.length,
    'usage.readings': inputs.reduce((total, input) => total + input.readings.length, 0),
  })

  return { now, accounts, services: QuotaCover.plans({ accounts, inputs, now }) } satisfies QuotaForecast
})
