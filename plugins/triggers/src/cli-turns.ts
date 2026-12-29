import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsKinds, runsList } from '@notrecode/runs/contracts'
import { Effect, Option, Schema } from 'effect'

const runtimePrefix = 'agent.external.'
/** The CLI runtime a turn kind belongs to (`agent.external.<runtime>`), or undefined for the native loop's kind. */
const runtimeOf = (kind: string) => (kind.startsWith(runtimePrefix) ? kind.slice(runtimePrefix.length) : undefined)

/**
 * The CLI runtime the thread's last turn ran on, that turn's start and model, and every CLI runtime there is. A `wake-`
 * run is a CLI's own background work: a turn someone started says more, unless there is none among them.
 */
export const cliTurnsOf = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const turnKinds = (yield* kernel.invoke(runsKinds, {})).filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind)
    // One list over every kind, newest first: a read per kind asked nine times for a thread that runs one CLI.
    const latest = yield* kernel.invoke(runsList, { kinds: turnKinds, threadId, limit: 20 })
    const last = latest.find(run => !run.runId.startsWith('wake-')) ?? latest[0]
    const runtimes = new Set(turnKinds.flatMap(kind => runtimeOf(kind) ?? []))

    return {
      served: last === undefined ? undefined : runtimeOf(last.kind),
      runtimes,
      last: last === undefined ? undefined : { runtime: runtimeOf(last.kind), createdAt: last.createdAt, model: last.agent?.model ?? null },
    }
  }).pipe(Effect.orElseSucceed(() => ({ served: undefined, runtimes: new Set<string>(), last: undefined })))

const routeKey = 'agent-loop.modelRoute'
const HistoryRows = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    thread: Schema.optionalKey(Schema.String),
    before: Schema.optionalKey(Schema.Json),
    after: Schema.optionalKey(Schema.Json),
    at: Schema.Number,
  }),
)
const decodeHistory = Schema.decodeUnknownEffect(HistoryRows)
const RouteModel = Schema.Struct({ model: Schema.String })
type SettingValue = typeof Schema.Json.Type
/** The CLI a saved route names: the namespace of its model. */
const cliOfRoute = (value: SettingValue | undefined) => {
  const route = Schema.decodeUnknownOption(RouteModel)(value)
  return Option.isSome(route) ? route.value.model.split('/')[0] : undefined
}
/** A change that leaves the same CLI is no move; one with no value before or after counts as one. */
const movesCli = (row: { readonly before?: SettingValue; readonly after?: SettingValue }) => {
  const before = cliOfRoute(row.before)
  const after = cliOfRoute(row.after)
  return before === undefined || after === undefined || before !== after
}

/**
 * Whether the thread's saved route was moved to another CLI at or after `since` (a turn's start), read from the settings
 * history, which keeps the newest 500 changes of the whole installation. `unmoved` is proven only when the history
 * reaches back before `since` (fewer than 500 came back, or the oldest one is older); an empty, unreadable or full history
 * whose oldest entry is not older than `since` is `unknown`.
 */
export const routeMovedSince = (threadId: string, since: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const rows = yield* kernel.invokeEncoded('config.history', { limit: 500 }).pipe(Effect.flatMap(decodeHistory))
    const oldest = rows.at(-1)
    if (oldest === undefined) return 'unknown' as const
    if (rows.length >= 500 && oldest.at >= since) return 'unknown' as const

    return rows.some(row => row.key === routeKey && row.thread === threadId && row.at >= since && movesCli(row)) ? ('moved' as const) : ('unmoved' as const)
  }).pipe(Effect.orElseSucceed(() => 'unknown' as const))
