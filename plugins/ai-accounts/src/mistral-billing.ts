import { Effect, Option, Redacted, Schema, type Duration } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import type { Account, ExtraUsage, QuotaWindow } from './contracts.ts'
import { boundedText } from './version-registry.ts'

const Budgets = Schema.fromJsonString(Schema.Struct({ api_budget: Schema.optionalKey(Schema.Unknown), vibe_budget: Schema.optionalKey(Schema.Unknown) }))
const Bucket = Schema.Struct({
  usage_percentage: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  initial_budget: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  currency: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Za-z]{3}$/u)))),
  reset_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  payg_enabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
})
const decodeBucket = Schema.decodeUnknownOption(Bucket)

export const isMistralApi = (account: Account) => account.kind === 'api' && account.provider === 'mistral'

const consoleHint = 'Check both buckets at console.mistral.ai.'
export const unreadMistral = (why: string) => `Mistral API credit and Vibe & Studio are unavailable: ${why}. ${consoleHint}`

const windowOf = (id: string, label: string, kind: QuotaWindow['kind'], gates: ReadonlyArray<string>, bucket: typeof Bucket.Type): QuotaWindow => {
  const reset = Date.parse(bucket.reset_at ?? '')
  const percent = Math.min(bucket.usage_percentage, 100)
  const window: QuotaWindow = {
    id,
    label,
    kind,
    gates,
    usedPercent: percent,
    resetsAt: Number.isFinite(reset) && reset >= 0 ? reset : null,
    windowMinutes: null,
  }
  const currency = bucket.currency?.toUpperCase()
  if (currency === undefined) return window
  return { ...window, currency, used: Number(((bucket.initial_budget * percent) / 100).toFixed(2)), limit: bucket.initial_budget }
}

interface BillingReading {
  readonly windows: ReadonlyArray<QuotaWindow>
  readonly extraUsage: ExtraUsage | null
  readonly reason: string | null
}

const unavailable = (why: string): BillingReading => ({ windows: [], extraUsage: null, reason: unreadMistral(why) })

/** Only an explicit API key can be sent here. Never inspect CLI profiles or use their credentials for billing reads. */
export const readMistralBilling = Effect.fn('mistral billing read')(function* (input: {
  readonly client: HttpClient.HttpClient
  readonly key: Redacted.Redacted<string>
  readonly timeout: Duration.Input
}) {
  return yield* Effect.gen(function* () {
    const request = HttpClientRequest.get('https://api.mistral.ai/v1/billing/budget').pipe(HttpClientRequest.bearerToken(input.key))
    const response = yield* input.client.execute(request)
    if (response.status !== 200) return unavailable(`billing returned HTTP ${response.status}`)
    const body = yield* boundedText(response.stream, 64 * 1024)
    const document = yield* Schema.decodeUnknownEffect(Budgets)(body)

    const api = Option.getOrNull(decodeBucket(document.api_budget))
    const vibe = Option.getOrNull(decodeBucket(document.vibe_budget))
    if (api === null && vibe === null) return unavailable('billing returned no recognizable buckets')
    const windows = [
      // Only API credit funds the `mistral/*` models; the allowance is the Vibe lane, which the `vibe` CLI login spends
      // (models/README.md). Each names what it gates, so a spent credit never reads as a spent account.
      ...(api === null ? [] : [windowOf('api-credit', 'API credit', 'monthly', ['mistral/*'], api)]),
      ...(vibe === null ? [] : [windowOf('vibe-studio', 'Vibe & Studio allowance', 'other', ['vibe'], vibe)]),
    ]
    const extraUsage =
      api?.payg_enabled == null ? null : { enabled: api.payg_enabled, usedPercent: null, used: null, monthlyLimit: null, currency: api.currency ?? null }
    const missing = api === null ? 'API credit' : vibe === null ? 'Vibe & Studio' : null
    return { windows, extraUsage, reason: missing === null ? null : `${missing} is unavailable from this API key. ${consoleHint}` }
  }).pipe(
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error', credentials: 'omit' }),
    Effect.catch(() => Effect.succeed(unavailable('the billing response could not be read'))),
    Effect.timeoutOrElse({ duration: input.timeout, orElse: () => Effect.succeed(unavailable('the billing request timed out')) }),
  )
})
