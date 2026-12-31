import type { WireError } from '@notrecode/kernel/errors'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { closestIds } from '@notrecode/runtime-contracts/closest-ids'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import { Config, Effect, Option, Schema, Stream } from 'effect'
import { type Caller, withCaller } from '../caller.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import { builtinOperations } from '../exposed/builtin-operations.gen.ts'
import type { OffReason } from '../exposed/plugin-state.ts'
import { formats } from '../format.ts'
import { onServer, ownedCall } from '../on-server.ts'
import { ServerCalls } from '../remote.ts'
import { Output, render } from '../output.ts'
import type { RemoteTarget } from '../remote-flags.ts'
import type { CliRequirements } from '../runtime.ts'
import { invokeServer, type ServerTarget } from '../server-call.ts'
import { readInput } from '../stdin.ts'

const operationKinds = ['query', 'mutation', 'stream', 'subscription'] as const
type OperationKind = (typeof operationKinds)[number]

/**
 * The registry without a runtime: contracts only, no SQLite, no provider, no tools. That is why `ops` is the startup
 * benchmark. Imported on demand: a call routed to a server never reads it.
 */
const registry = Effect.scoped(
  Effect.gen(function* () {
    const { makeKernel } = yield* Effect.promise(() => import('@notrecode/kernel/kernel'))
    const { contractsPlugin } = yield* Effect.promise(() => import('../contracts.ts'))
    const kernel = yield* makeKernel([yield* contractsPlugin])
    const operations = yield* kernel.operations

    return [...operations].sort((left, right) => left.id.localeCompare(right.id))
  }),
)

/**
 * An operation's kind and input JSON Schema: an exposed one's from the generated table, so a call that only needs these
 * (every `ops run` inside an agent turn) never boots the contracts registry; any other one's from the registry.
 */
const contractOf = Effect.fn('ops contract')(function* (operationId: string) {
  const exposed = builtinOperations.find(operation => operation.operation === operationId)
  if (exposed !== undefined) return { kind: exposed.kind, inputSchema: exposed.inputSchema }
  const registered = (yield* registry).find(operation => operation.id === operationId)
  if (registered === undefined) return undefined

  return { kind: registered.kind, inputSchema: Schema.toJsonSchemaDocument(registered.input).schema }
})

/** Every registered operation id, for completion and nearest-match hints. */
const operationIds = Effect.map(registry, operations => operations.map(operation => operation.id))

export interface OpsListOptions {
  readonly kind: OperationKind | undefined
}

const list = Effect.fn('cli list')(function* (options: OpsListOptions) {
  const out = yield* Output
  const operations = yield* registry
  const listed = operations
    .filter(operation => options.kind === undefined || operation.kind === options.kind)
    .map(operation => ({ id: operation.id, kind: operation.kind, description: operation.description ?? '' }))
  yield* render(
    listed,
    Effect.forEach(listed, operation => out.line(`${operation.id}\t${operation.kind}\t${operation.description}`), { discard: true }),
  )
})

/**
 * The plugin this installation has off that serves an operation id, read from the build's declarations the same way the
 * command guard reads them (`exposedManifest.offOwnerOf`): `codemode.run` is codemode's.
 */
const offOwnerOf = (id: string) =>
  Effect.gen(function* () {
    const { exposedManifest } = yield* Effect.promise(() => import('../exposed/manifest.ts'))
    return yield* exposedManifest.offOwnerOf(id.split('.').map(kebab))
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * The hint for an operation whose plugin is off: its own switch turns it on, and a people built-in a solo home leaves out
 * (multiplayer M34) also names why and `notre sharing start` beside it (PR #82 review 2, point 1).
 */
const offHint = (off: { readonly plugin: string; readonly reason?: OffReason }, id: string) =>
  off.reason === undefined
    ? `The ${off.plugin} plugin serves ${id} and is disabled: enable it with \`notre plugins enable ${off.plugin}\`. \`notre ops list\` shows every operation this installation provides.`
    : off.reason.kind === 'requires'
      ? `The ${off.plugin} plugin serves ${id} and is off because ${off.reason.why}: enable ${off.reason.plugin} with \`${off.reason.command}\`. \`notre ops list\` shows every operation this installation provides.`
      : `The ${off.plugin} plugin serves ${id} and is disabled while ${off.reason.why}: enable it alone with \`notre plugins enable ${off.plugin}\`, or share this installation, which enables it with the other people plugins: \`${off.reason.command}\`. \`notre ops list\` shows every operation this installation provides.`

const findOperation = Effect.fn('operation find')(function* (id: string) {
  const operations = yield* registry
  const found = operations.find(operation => operation.id === id)
  if (found !== undefined) return found
  // A near-miss id cannot name a plugin that is off: its operations are not in this registry at all (`codemode.run`).
  const off = yield* offOwnerOf(id)
  if (off !== undefined) return yield* cliErrors.failure(`no operation named ${id}`, offHint(off, id), 'not_found')
  const close = closestIds(
    id,
    operations.map(operation => operation.id),
  )
  return yield* cliErrors.failure(
    `no operation named ${id}`,
    close.length === 0 ? 'Run `notre ops list` to see every operation.' : `Did you mean ${close.join(', ')}? \`notre ops list\` shows every operation.`,
    'not_found',
  )
})

/** A JSON Schema 2020-12 document for one codec, with its shared definitions under `$defs`. */
const jsonSchemaOf = (codec: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(codec)
  const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema, ...definitions }
}

/** What `ops describe` prints: the contract as data, the same shape for every operation. */
const describeOperation = (operation: AnyOperation) => ({
  id: operation.id,
  kind: operation.kind,
  version: operation.version ?? null,
  description: operation.description ?? '',
  streaming: operation.kind === 'stream' || operation.kind === 'subscription',
  resumable: operation.resume !== undefined,
  input: jsonSchemaOf(operation.input),
  output: jsonSchemaOf(operation.output),
  error: operation.error === undefined ? null : jsonSchemaOf(operation.error),
})

const describe = Effect.fn('cli describe')(function* (id: string) {
  const out = yield* Output
  const described = describeOperation(yield* findOperation(id))
  yield* render(
    described,
    Effect.gen(function* () {
      yield* out.line(`${described.id}\t${described.kind}${described.version === null ? '' : `\tv${described.version}`}`)
      yield* out.line(described.description)
      yield* out.line('')
      yield* out.line(`input:  ${JSON.stringify(described.input)}`)
      yield* out.line(`output: ${JSON.stringify(described.output)}`)
      if (described.error !== null) yield* out.line(`error:  ${JSON.stringify(described.error)}`)
      yield* out.line('')
      yield* out.line(`--json prints this as one document; \`notre ops run ${described.id} '<json>'\` calls it.`)
    }),
  )
})

export interface OpsCallOptions {
  readonly operation: string
  /** JSON text, or `-` for stdin. */
  readonly input: string
  /** `--all-threads`: inside an agent turn, a query that leaves `thread` out is not narrowed to the turn's thread. */
  readonly allThreads?: boolean
}

/** The kernel decodes with the operation's input schema and encodes with its output schema; the CLI only parses JSON. */
const JsonPayload = Schema.fromJsonString(Schema.Json)

const parseInput = Effect.fn('input parse')(function* (options: OpsCallOptions) {
  const text = yield* readInput(options.input)
  return yield* Schema.decodeUnknownEffect(JsonPayload)(text.trim().length === 0 ? '{}' : text).pipe(
    Effect.mapError(error =>
      cliErrors.failure(
        `the input for ${options.operation} is not JSON: ${error.message}`,
        'Pass one JSON argument, e.g. \'{"title":"hello"}\', or `-` to read it from stdin.',
        'invalid_value',
      ),
    ),
  )
})

const InputObject = Schema.Record(Schema.String, Schema.Json)
const TopLevelProperties = Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) })

/** Mutations whose `thread` only labels or scopes the call, so filling it from the turn cannot act on that thread. */
const threadLabelMutations: ReadonlySet<string> = new Set(['fleet.run'])

/**
 * Inside an agent turn `NOTRE_THREAD_ID` is the default thread: a query, or a mutation whose `thread` is only a label,
 * whose input declares a top-level `thread` the JSON leaves out gets it, so `notre op run --remote fleet.run '…'` from a
 * turn's shell is attributed to that turn's thread. Any other mutation (archive, remove, integrate…) keeps a missing
 * `thread` missing, so a raw call can never act on the turn's own thread by omission. The registry is read only when the
 * variable is set. `narrowedTo` names the thread a query was narrowed to: a `usage.report` meant for every thread once
 * held only the caller's own calls and nothing said so (nrwtd7k4). `allThreads` (`--all-threads`) leaves it out.
 */
const withTurnThread = Effect.fn('ops turn thread fill')(function* (operationId: string, input: Schema.Json, allThreads: boolean) {
  const unchanged = { input, narrowedTo: undefined }
  if (allThreads) return unchanged
  const thread = yield* Config.option(Config.String('NOTRE_THREAD_ID')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  const object = Schema.decodeUnknownOption(InputObject)(input)
  if (Option.isNone(thread) || Option.isNone(object) || 'thread' in object.value) return unchanged
  const operation = yield* contractOf(operationId)

  if (operation === undefined || (operation.kind !== 'query' && !threadLabelMutations.has(operationId))) return unchanged
  const declared = Schema.decodeUnknownOption(TopLevelProperties)(operation.inputSchema)
  if (Option.isNone(declared) || !('thread' in declared.value.properties)) return unchanged
  return { input: { ...object.value, thread: thread.value }, narrowedTo: operation.kind === 'query' ? thread.value : undefined }
})

/** The stderr line that says a query was narrowed to the turn's thread, and how to ask every thread instead. */
const narrowedNote = (operationId: string, thread: string) =>
  `${operationId}: narrowed to this turn's thread ${thread} ($NOTRE_THREAD_ID), as the input left \`thread\` out. Pass --all-threads to ask every thread.`

/** The input a call sends, read before routing: a declared server route can depend on it (`CliNaming.server`). */
const callInput = Effect.fn('ops call input')(function* (options: OpsCallOptions) {
  const filled = yield* withTurnThread(options.operation, yield* parseInput(options), options.allThreads === true)
  if (filled.narrowedTo !== undefined) yield* (yield* Output).status(narrowedNote(options.operation, filled.narrowedTo))

  return filled.input
})

/**
 * The server route the operation's exposure declares, from the generated table on disk: no runtime is booted to read it
 * while the table lists the operation. A table that is not current (no manifest yet, an older format, a key that moved)
 * falls back to the shipped snapshot, which lists no plugin that is off by default: there "not listed" proves nothing, so
 * one boot writes the current table and the route is read from that.
 */
const declaredRoute = Effect.fn('ops declared route')(function* (operationId: string) {
  const { manifestFile } = yield* Effect.promise(() => import('../exposed/manifest-file.ts'))
  const table = yield* manifestFile.inspect
  const listed = table.operations.find(operation => operation.operation === operationId)
  if (listed !== undefined || (table.fresh && !table.fromSnapshot)) return listed?.cli?.server
  const { exposedManifest } = yield* Effect.promise(() => import('../exposed/manifest.ts'))
  const current = yield* exposedManifest.load({
    mode: 'fresh',
    inspected: table,
    boot: write =>
      Effect.flatMap(
        Effect.promise(() => import('../runtime.ts')),
        runtime => runtime.withCliRuntime(services => write(services.kernel)),
      ),
  })

  return current.find(operation => operation.operation === operationId)?.cli?.server
})

/**
 * The server route a read declares, from the table on disk or the shipped snapshot, never from a boot: a read the table
 * does not list runs here, which costs the one boot it always did.
 */
const readDeclaration = Effect.fn('ops read declaration')(function* (operationId: string) {
  const { manifestFile } = yield* Effect.promise(() => import('../exposed/manifest-file.ts'))
  const table = yield* manifestFile.inspect

  return table.operations.find(operation => operation.operation === operationId)?.cli?.server
})

/** The kernel says `UnknownOperation` when the id names nothing; a typo deserves the ids it probably meant. */
const unknownOperation = (error: CliFailure) => error.code === 'not_found' && error.message.includes('UnknownOperation')

const suggestOperation = Effect.fn('suggest operation')(function* (wanted: string, error: CliFailure) {
  // The id that was asked is never a suggestion: it is no typo, and `closestIds` groups on the same prefix, so the id
  // itself came back for a streaming operation (`integrations.watch`).
  const close = closestIds(wanted, yield* operationIds).filter(id => id !== wanted)
  if (close.length === 0) return yield* Effect.fail(error)
  return yield* Effect.fail(cliErrors.failure(error.message, `Did you mean ${close.join(', ')}? ${error.hint}`, error.code))
})

/**
 * An operation this home leaves out because only one person uses it (members, invitations, comments) is no typo: the
 * kernel's UnknownOperation hint names only `notre plugins enable <plugin>`, while the plugin is off because the home is
 * solo, so the answer says so and names `notre sharing start` beside the switch (M36, PR #82 review 2, point 1, as the
 * command guard and `ops describe` answer). Asked only of a call without an
 * explicit target: a server, or a solo client reaching one with `--server`, answers for its own plugins. A daemon this
 * home routes a query to is this home, so its answer is judged here too.
 */
const soloOffOperation = Effect.fn('solo off operation')(function* (options: {
  readonly target: RemoteTarget
  readonly wanted: string
  readonly error: CliFailure
}) {
  const off = options.target._tag === 'Local' ? yield* offOwnerOf(options.wanted) : undefined
  if (off?.reason === undefined) return yield* Effect.fail(options.error)
  return yield* Effect.fail(cliErrors.failure(options.error.message, offHint(off, options.wanted), options.error.code))
})

/**
 * The kernel refuses a streaming operation on `invokeEncoded` with `UnknownOperation` (`<id> is a subscription; use
 * streamEncoded`), but a typo is not what happened: the id exists and answers many elements. `run` takes one value, so the
 * recovery path is `watch`, which takes the same arguments, and nothing switches over on its own — a stream never ends
 * without the person who chose to follow it.
 */
const suggestStreaming = Effect.fn('suggest streaming')(function* (wanted: string, error: CliFailure) {
  const streaming = / is a (stream|subscription); use streamEncoded$/u.exec(error.message)
  if (streaming === null) return yield* suggestOperation(wanted, error)
  const kind = streaming[1] ?? 'stream'
  return yield* Effect.fail(
    cliErrors.failure(
      `${wanted} is a ${kind}: it answers a stream, not one value`,
      `Follow it with \`notre ops watch ${wanted} '<json>'\` (the same flags: --remote-url and --server included).`,
      'invalid_value',
    ),
  )
})

/**
 * Where a call with no explicit target runs, as a generated command routes it: a query on this home's shared daemon, or on
 * its `notre serve` when it declares that it may (`cli.server.orHere`), an installation-owned mutation or `agent.run` on
 * the live `notre serve` (a one-shot boot drove the whole turn itself, ~450 MB per waiting agent), and everything else in
 * this process. `undefined` is this process; `--local` forces it.
 */
const routeOf = Effect.fn('ops route')(function* (options: { readonly operationId: string; readonly input: Schema.Json; readonly local: boolean }) {
  if (options.local) return undefined
  const contract = yield* contractOf(options.operationId)
  // What `ops run` adds to the generated routing: a turn belongs to the serve that keeps its runtimes warm.
  if (
    options.operationId === 'agent.run' ||
    (contract?.kind !== 'query' && ownedCall({ route: yield* declaredRoute(options.operationId), input: options.input }))
  ) {
    // No live serve is no owner: the call runs here. One that stays busy fails the call instead.
    const live = yield* Effect.promise(() => import('../served.ts')).pipe(Effect.flatMap(module => module.served.liveHere))
    return Option.getOrUndefined(Option.map(live, url => ({ _tag: 'Remote' as const, url })))
  }
  if (contract?.kind === 'query') {
    const route = yield* Effect.flatMap(
      Effect.promise(() => import('../shared-server/query-target.ts')),
      module => Effect.flatMap(readDeclaration(options.operationId), module.readRoute),
    )

    return route._tag === 'InProcess' ? undefined : { _tag: 'Remote' as const, url: route.url, token: route.token, read: true }
  }

  return undefined
})

/** What `agent.run` answers; `state` is read as text so a state this CLI does not know still ends the wait. */
const RunStarted = Schema.Struct({
  runId: Schema.String,
  started: Schema.Boolean,
  state: Schema.String,
  messageId: Schema.optionalKey(Schema.String),
  eventsFrom: Schema.optionalKey(Schema.Number),
})
const RunRead = Schema.Struct({ state: Schema.String })
const InputFields = Schema.Record(Schema.String, Schema.Json)
const workingStates: ReadonlySet<string> = new Set(['queued', 'running'])

/** Reads the run every two seconds until it leaves `queued`/`running`: completed, failed, cancelled, or parked. */
const restedState = (caller: Caller, runId: string): Effect.Effect<string, CliFailure> =>
  Effect.flatMap(caller.invokeEncoded('runs.get', { runId }), detail => {
    const state = Option.getOrElse(
      Option.map(Schema.decodeUnknownOption(RunRead)(detail), run => run.state),
      () => 'unknown',
    )
    return workingStates.has(state) ? Effect.andThen(Effect.sleep('2 seconds'), restedState(caller, runId)) : Effect.succeed(state)
  })

/**
 * `agent.run` with `wait: true` on a server: one request held open for a whole turn outlives the HTTP client's header
 * timeout (five minutes), so the run starts without waiting and is read until it rests. The answer is the one a local
 * wait gives: the start's fields with the state the run rested in.
 */
const invokeOn = Effect.fn('ops invoke')(function* (caller: Caller, operationId: string, input: Schema.Json) {
  const fields = Schema.decodeUnknownOption(InputFields)(input)
  if (!caller.remote || operationId !== 'agent.run' || Option.isNone(fields) || fields.value['wait'] !== true)
    return yield* caller.invokeEncoded(operationId, input)
  const { wait: _wait, ...withoutWait } = fields.value
  const answered = yield* caller.invokeEncoded(operationId, withoutWait)
  const run = Schema.decodeUnknownOption(RunStarted)(answered)
  if (Option.isNone(run) || !workingStates.has(run.value.state)) return answered
  const state = yield* restedState(caller, run.value.runId)

  return { ...run.value, state }
})

/**
 * A server found for a read nobody sent there: what it answers as the operation's own failure is the answer, and anything
 * else (it is gone, it refused the token) means the read runs in this process, as if no server had been found.
 */
const readingCaller = Effect.fn('ops reading caller')(function* (server: ServerTarget) {
  const context = yield* Effect.context<CliRequirements>()

  return {
    ...ServerCalls.caller(server),
    invokeEncoded: (operationId, input) =>
      Effect.suspend(() => {
        let answered = false
        const renderError = (error: WireError) => {
          answered = true
          return cliErrors.renderWireError(error)
        }

        return invokeServer(server, { id: operationId, output: Schema.Json }, input, { renderError }).pipe(
          Effect.catchIf(
            () => !answered,
            () => withCaller({ _tag: 'Local' }, {}, caller => caller.invokeEncoded(operationId, input)).pipe(Effect.provideContext(context)),
          ),
        )
      }),
  } satisfies Caller
})

/**
 * Runs `use` where the call belongs: an explicit target as asked, else `routeOf`'s server with no runtime, else this
 * process. `use` needs nothing a runtime provides, so the same body serves all three.
 */
const routed = <A, E>(
  options: { readonly operation: string; readonly input: Schema.Json; readonly target: RemoteTarget; readonly local: boolean },
  use: (caller: Caller) => Effect.Effect<A, CliFailure | E, CliRequirements>,
) => {
  if (options.target._tag === 'Remote') return onServer(options.target, server => use(ServerCalls.caller(server)))
  return Effect.flatMap(routeOf({ operationId: options.operation, input: options.input, local: options.local }), route =>
    route === undefined
      ? withCaller(options.target, {}, use)
      : onServer(route, server => ('read' in route ? Effect.flatMap(readingCaller(server), use) : use(ServerCalls.caller(server)))),
  )
}

/**
 * `notre ops run`: one encoded call, printed as JSON (the output is already the operation's encoded result). The operation
 * is named at runtime, so it goes by id: on `--remote` the server decodes the same JSON with the same schema and answers
 * the same document. Without a target it routes like a generated command (`routeOf`).
 */
const run = (options: OpsCallOptions & { readonly target: RemoteTarget; readonly local: boolean }) =>
  Effect.flatMap(callInput(options), input =>
    routed({ ...options, input }, caller =>
      Effect.gen(function* () {
        const out = yield* Output
        const output = yield* invokeOn(caller, options.operation, input).pipe(
          Effect.catchIf(unknownOperation, error => soloOffOperation({ target: options.target, wanted: options.operation, error })),
          Effect.catchIf(unknownOperation, error => suggestStreaming(options.operation, error)),
        )
        yield* out.line(yield* formats.prettyJson(output))
      }),
    ),
  )

/** `notre ops watch`: every encoded element of a streaming operation, one compact JSON document per line. */
const watch = (options: OpsCallOptions & { readonly target: RemoteTarget; readonly local: boolean }) =>
  Effect.flatMap(callInput(options), input =>
    routed({ ...options, input }, caller =>
      Effect.gen(function* () {
        const out = yield* Output
        yield* caller.streamEncoded(options.operation, input).pipe(
          Stream.runForEach(element => Effect.flatMap(formats.compactJson(element), text => out.line(text))),
          Effect.catchIf(unknownOperation, error => soloOffOperation({ target: options.target, wanted: options.operation, error })),
        )
      }),
    ),
  )

/** `notre ops explain`: the plan for this caller in the live generation, so it boots the profile the operation lives in. */
const explain = (options: OpsCallOptions & { readonly target: RemoteTarget }) =>
  withCaller(options.target, {}, caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const input = yield* parseInput(options)
      const { operationsExplain } = yield* Effect.promise(() => import('@notrecode/runtime/runtime-operations'))
      const plan = yield* caller
        .invoke(operationsExplain, { operation: options.operation, ...(options.input === '{}' ? {} : { input }) })
        .pipe(Effect.mapError(cliErrors.renderError))
      yield* render(
        plan,
        Effect.gen(function* () {
          yield* out.line(`${plan.operationId}\tgeneration ${plan.generation}\tplan ${plan.planHash}${plan.direct ? '\tdirect' : ''}`)
          yield* out.line(`impl    ${plan.impl.winner}${plan.impl.previous === undefined ? '' : ` (previous: ${plan.impl.previous})`}`)
          for (const shadowed of plan.impl.shadowed) yield* out.line(`shadow  ${shadowed.contribution}: ${shadowed.lostBecause}`)
          for (const step of plan.steps)
            yield* out.line(
              `${step.phase.padEnd(8)}${step.contribution} [${step.plugin}, ${step.scope}${step.band === undefined ? '' : `, ${step.band}`}] ${step.placedBy.join('; ')}`,
            )
          for (const skipped of plan.skipped) yield* out.line(`skipped ${skipped.contribution}: ${skipped.why}`)
        }),
      )
    }),
  )

/** The `notre ops` commands, plus the registry lookups completion uses. */
export const ops = { list, describe, run, watch, explain, operationIds }
