import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import type { UsageEntry } from '@notrecode/runtime-contracts/usage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { UsageImportFailure } from './usage-contracts.ts'
import type { ImportedUsageEntry } from './usage-store.ts'

/**
 * Reads DSH's usage database (`$DSH_HOME/plugins/usage/usage.db`, table `requests`, plus `sessions` for the project and
 * `route_rates` for the list price) as this installation's usage entries, read only. Prices are DSH's own list-price
 * estimates; a route DSH never priced keeps cost 0 with `measured: false`, so the entry counts as estimated rather than
 * pretending the call was free.
 */
const DshRequest = Schema.Struct({
  id: Schema.String,
  session_id: Schema.String,
  purpose: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  started_at: Schema.Number,
  ended_at: Schema.NullOr(Schema.Number),
  ttft_ms: Schema.NullOr(Schema.Number),
  input: Schema.Number,
  cache_read: Schema.Number,
  cache_write: Schema.Number,
  output: Schema.Number,
  reasoning: Schema.Number,
  band: Schema.Number,
  status: Schema.String,
  stop_reason: Schema.NullOr(Schema.String),
  error_code: Schema.NullOr(Schema.String),
})
type DshRequest = typeof DshRequest.Type

const DshSession = Schema.Struct({ id: Schema.String, cwd: Schema.NullOr(Schema.String), project: Schema.NullOr(Schema.String) })
const DshRate = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  band: Schema.Number,
  input: Schema.Number,
  output: Schema.Number,
  cache_read: Schema.Number,
  cache_write: Schema.Number,
})
const DshCounts = Schema.Struct({ total: Schema.Number, excluded: Schema.Number })
const DshTable = Schema.Struct({ name: Schema.String })

const decodeRequests = Schema.decodeUnknownEffect(Schema.Array(DshRequest))
const decodeSessions = Schema.decodeUnknownEffect(Schema.Array(DshSession))
const decodeRates = Schema.decodeUnknownEffect(Schema.Array(DshRate))
const decodeCounts = Schema.decodeUnknownEffect(Schema.Array(DshCounts))
const decodeTables = Schema.decodeUnknownEffect(Schema.Array(DshTable))

const failure = (message: string, hint: string) => new UsageImportFailure({ message, hint })

/** Where DSH keeps its usage database unless `DSH_HOME` says otherwise. */
export const defaultDshUsagePath = Effect.gen(function* () {
  const env = yield* InstallationDirectories.environment
  const maybePath = yield* Effect.serviceOption(Path.Path)
  if (maybePath._tag === 'None') {
    return yield* failure('the path service is unavailable in this process', 'Pass `path` with the DSH usage database.')
  }
  const path = maybePath.value
  // `harnessesOf` finds DSH's home from `DSH_HOME` or the person's home alone; the platform argument only picks the
  // XDG/AppData layout of directories this path never uses.
  const home = InstallationDirectories.harnessesOf({ env, platform: 'unix', path }).dsh
  if (home === undefined) {
    return yield* failure('DSH home is unknown: neither DSH_HOME nor HOME is set', 'Pass `path` with the DSH usage database, or set DSH_HOME.')
  }

  return path.join(home, 'plugins', 'usage', 'usage.db')
})

/**
 * The kind of provider a DSH route bills through, keyed from its route id: DSH names an account's route (for example
 * `claude_work_…`, `codex-…`, `opencode-go-…`) and this installation groups by provider with the account
 * beside it. An unknown route keeps its own id as the provider, never a guessed vendor.
 */
const providerOf = (route: string): string => {
  if (route.startsWith('claude')) return 'claude-code'
  if (route.startsWith('codex')) return 'codex'
  if (route.startsWith('opencode-go')) return 'opencode-go'
  if (route.startsWith('github-copilot')) return 'github-copilot'
  if (route.startsWith('mistral')) return 'mistral'
  if (route.startsWith('vibe')) return 'vibe-cli'
  if (route.startsWith('commandcode')) return 'commandcode'
  if (route.startsWith('deepseek')) return 'deepseek'
  return route
}

/**
 * DSH records the uncached part of a prompt as `input` and prices cache reads and writes beside it; a prompt here counts
 * all three, as every live recorder does. DSH's Vibe route alone wrote the whole prompt: none of its rows reads more from
 * the cache than its input.
 */
const promptTokensOf = (request: { readonly input: number; readonly cache_read: number; readonly cache_write: number }, provider: string) =>
  provider === 'vibe-cli' ? request.input : request.input + request.cache_read + request.cache_write

/** DSH's purposes folded onto this installation's: both kinds of agent step are `agent`, compaction stays, the rest is `other`. */
const purposeOf = (purpose: string): UsageEntry['purpose'] => {
  if (purpose === 'agent' || purpose === 'subagent') return 'agent'
  if (purpose === 'compaction') return 'compaction'
  return 'other'
}

const outcomeOf = (status: string): UsageEntry['outcome'] => {
  if (status === 'ok') return 'succeeded'
  if (status === 'aborted') return 'aborted'
  return 'failed'
}

/** A thread workspace's cwd under `<repo>-threads/` belongs to `<repo>`: the project path this installation groups by. */
const projectPathOf = (cwd: string | null, project: string | null): string | null => {
  const trimmed = cwd?.trim() ?? ''
  if (trimmed !== '') {
    const workspace = /^(.+)-threads\/[^/]+(?:\/.*)?$/u.exec(trimmed)
    return workspace?.[1] ?? trimmed
  }
  const name = project?.trim() ?? ''
  return name.startsWith('/') ? name : null
}

const routeKey = (provider: string, model: string, band: number) => `${provider}\u0000${model}\u0000${String(band)}`

interface DshUsageRead {
  readonly total: number
  readonly excluded: number
  readonly from: number | null
  readonly to: number | null
  readonly inputTokens: number
  readonly cachedTokens: number
  readonly cacheWriteTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
  readonly costMicros: number
  readonly entries: ReadonlyArray<ImportedUsageEntry>
}

/** Reads every request DSH recorded with tokens, mapped to one entry each; nothing is written. */
export const readDshUsage = (input: { readonly path: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const tables = yield* sql<{
      readonly name: string
    }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('requests', 'sessions', 'route_rates')`
    const names = new Set((yield* Effect.orDie(decodeTables(tables))).map(row => row.name))
    const missing = ['requests', 'sessions', 'route_rates'].filter(name => !names.has(name))
    if (missing.length > 0) {
      return yield* failure(
        `${input.path} is not a DSH usage database (missing table${missing.length === 1 ? '' : 's'} ${missing.join(', ')})`,
        'Pass the path of the DSH usage database (usually <DSH_HOME>/plugins/usage/usage.db).',
      )
    }
    const counts =
      yield* sql`SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN input IS NULL OR output IS NULL THEN 1 ELSE 0 END), 0) AS excluded FROM requests`.pipe(
        Effect.flatMap(rows => Effect.orDie(decodeCounts(rows))),
      )
    const countsRow = counts[0] ?? { total: 0, excluded: 0 }
    const requests = yield* sql`SELECT id, session_id, purpose, provider, model, started_at, ended_at, ttft_ms,
        COALESCE(input, 0) AS input, COALESCE(cache_read, 0) AS cache_read, COALESCE(cache_write, 0) AS cache_write,
        COALESCE(output, 0) AS output, COALESCE(reasoning, 0) AS reasoning, band, status, stop_reason, error_code
      FROM requests WHERE input IS NOT NULL AND output IS NOT NULL ORDER BY started_at`.pipe(Effect.flatMap(rows => Effect.orDie(decodeRequests(rows))))
    const sessions = new Map((yield* Effect.orDie(decodeSessions(yield* sql`SELECT id, cwd, project FROM sessions`))).map(row => [row.id, row] as const))
    const rates = new Map(
      (yield* Effect.orDie(decodeRates(yield* sql`SELECT provider, model, band, input, output, cache_read, cache_write FROM route_rates`))).map(
        row => [routeKey(row.provider, row.model, row.band), row] as const,
      ),
    )

    let from: number | null = null
    let to: number | null = null
    let inputTokens = 0
    let cachedTokens = 0
    let cacheWriteTokens = 0
    let outputTokens = 0
    let reasoningTokens = 0
    let costMicros = 0
    const entries: Array<ImportedUsageEntry> = []
    for (const request of requests) {
      const session = sessions.get(request.session_id)
      const rate = rates.get(routeKey(request.provider, request.model, request.band))
      const cost =
        rate === undefined
          ? 0
          : Math.round(
              request.input * rate.input + request.output * rate.output + request.cache_read * rate.cache_read + request.cache_write * rate.cache_write,
            )
      const provider = providerOf(request.provider)
      const promptTokens = promptTokensOf(request, provider)
      const durationMs = request.ended_at !== null && request.ended_at >= request.started_at ? request.ended_at - request.started_at : null
      const ttftMs = request.ttft_ms !== null && request.ttft_ms >= 0 ? request.ttft_ms : null
      const entry: UsageEntry = {
        provider,
        model: `${provider}/${request.model}`,
        participant: 'agent:dsh',
        thread: `dsh:${request.session_id}`,
        account: request.provider,
        project: projectPathOf(session?.cwd ?? null, session?.project ?? null),
        inputTokens: promptTokens,
        outputTokens: request.output,
        cachedTokens: request.cache_read,
        cacheWriteTokens: request.cache_write,
        reasoningTokens: request.reasoning,
        costMicros: cost,
        measured: rate !== undefined,
        purpose: purposeOf(request.purpose),
        outcome: outcomeOf(request.status),
        durationMs,
        ttftMs,
        // DSH logs one request per row, so no tool ran inside its time.
        ...(durationMs === null ? {} : { outputMs: durationMs }),
        reason: request.status === 'ok' ? request.stop_reason : (request.error_code ?? request.stop_reason),
        at: request.started_at,
      }
      entries.push({ sourceId: request.id, entry })
      from = from === null ? request.started_at : Math.min(from, request.started_at)
      to = to === null ? request.started_at : Math.max(to, request.started_at)
      inputTokens += promptTokens
      cachedTokens += request.cache_read
      cacheWriteTokens += request.cache_write
      outputTokens += request.output
      reasoningTokens += request.reasoning
      costMicros += cost
    }

    return {
      total: countsRow.total - countsRow.excluded,
      excluded: countsRow.excluded,
      from,
      to,
      inputTokens,
      cachedTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      costMicros,
      entries,
    } satisfies DshUsageRead
  }).pipe(
    Effect.provide(SqlitePlatform.open({ filename: input.path, readonly: true })),
    Effect.mapError(error =>
      error instanceof UsageImportFailure
        ? error
        : failure(
            `could not read the DSH usage database at ${input.path}: ${error.message}`,
            'Check the path, or start DSH once so it writes its usage database.',
          ),
    ),
  )
