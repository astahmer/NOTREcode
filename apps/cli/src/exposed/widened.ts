import { Cause, Effect, Exit, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { cliErrors } from '../errors.ts'
import { locate } from './plugin-state.ts'
import type { NarrowWatch } from './watched-kernel.ts'

/**
 * Operations whose call reached a built-in outside the set their plan derives, on some boot: their commands boot every
 * built-in. This build's list is checked in here (a guard test keeps it to operations this build exposes); an
 * installation adds what its own boots met (`learnedFile`), so the next call of that command starts whole at once instead
 * of starting narrowed, missing and either booting twice (a query) or stopping (a write).
 */
export const knownWidened: ReadonlyArray<string> = [
  // apps/cli/bench/boot-audit.md, 2026-12-12: each answered differently on its derived set than on every built-in. Their
  // implementations look for an operation outside their plan (`config.set`, `inbox`, `workspace.root`, the agent loop)
  // and report its absence themselves, so no resolution failure tells the boot it left something out.
  'agentPresets.set',
  'disk.rootAssign',
  'host.open',
  // M51: a member's own mail address is one row of `inbox.email`, written through `config.set` by id (the inbox imports
  // no config package); a narrowed boot loaded the email plugin alone and the address was never saved.
  'inbox.email.setAddress',
  // M56: the test mail reports what the person's rules do with email (`notify.route`); a narrowed boot left the router
  // out, so the bundle mailed and never said it.
  'inbox.email.test',
  // M56: Settings › Multiplayer's list, counts and Revokes call share-links, invites and members by id and report a missing
  // one as "not loaded" themselves; a narrowed boot held multiplayer alone, so the owner's list from the bundle was empty.
  'multiplayer.exposure',
  'multiplayer.revoke',
  'multiplayer.revokeAll',
  'multiplayer.status',
  'multiplayer.summary',
  'notifications.sendTest',
  'toolkit.describe',
]

const Learned = Schema.fromJsonString(Schema.Struct({ operations: Schema.Array(Schema.String) }))

const learnedFile = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.join((yield* locate).home, 'cache', 'cli-boot-widened.json')
})

const learned = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(yield* learnedFile)

  return (yield* Schema.decodeUnknownEffect(Learned)(text)).operations
}).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

/** `only` unless one of `operations` ever needed more than its plan: then every built-in (`None`). */
export const unlessWidened = (options: {
  readonly operations: ReadonlyArray<string>
  readonly only: Option.Option<ReadonlyArray<string>>
}): Effect.Effect<Option.Option<ReadonlyArray<string>>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (Option.isNone(options.only)) return options.only
    const widened = new Set([...knownWidened, ...(yield* learned)])

    return options.operations.some(operation => widened.has(operation)) ? Option.none() : options.only
  }).pipe(Effect.withSpan('cli boot widened'))

const recordWidened = (operations: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = yield* learnedFile
    const next = [...new Set([...(yield* learned), ...operations])].sort()
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, yield* Schema.encodeEffect(Learned)({ operations: next }))
  }).pipe(Effect.ignore)

/** The plugin that serves `operation` in a default installation, when this build's snapshot says so. */
const pluginOf = (operation: string) =>
  Effect.promise(() => import('./builtin-operations.gen.ts')).pipe(
    Effect.map(module => {
      const exposed = module.builtinOperations.find(each => each.operation === operation)?.origin?.plugin
      if (exposed !== undefined) return exposed
      const declared = module.builtinPlacements.find(entry =>
        entry.operations.some(prefix => (prefix.endsWith('.*') ? operation.startsWith(prefix.slice(0, -1)) : prefix === operation)),
      )
      return declared?.id
    }),
    Effect.orElseSucceed(() => undefined),
  )

/**
 * What a narrowed boot's outcome becomes. A call that never started, or that reached a left-out entry before any write
 * began, runs once more on every built-in: it repeats nothing. A write that began and then reached a left-out entry is
 * never run again (it could change things twice): the command stops, says which plugin was missing and what to do, and
 * the installation remembers the operation so its next call boots whole. Either way the miss is recorded.
 */
export const settleNarrowed = <A, E, R>(options: {
  readonly exit: Exit.Exit<A, E>
  readonly watch: NarrowWatch
  readonly command: string
  readonly operations: ReadonlyArray<string>
  readonly full: Effect.Effect<A, E, R>
}) =>
  Effect.gen(function* () {
    if (Exit.isSuccess(options.exit)) return options.exit.value
    const cause = options.exit.cause
    const entered = yield* Ref.get(options.watch.entered)
    const missed = yield* Ref.get(options.watch.missed)
    if (Cause.hasInterruptsOnly(cause) || (entered && Option.isNone(missed))) return yield* Effect.failCause(cause)
    if (Option.isSome(missed)) yield* recordWidened(options.operations)
    if (!entered || !(yield* Ref.get(options.watch.wrote))) {
      yield* Effect.logDebug('the narrowed boot did not serve this command; running it on every built-in', cause)
      return yield* options.full
    }
    const operation = Option.getOrElse(missed, () => '')
    const plugin = yield* pluginOf(operation)
    return yield* cliErrors.failure(
      `notre ${options.command} stopped after its change began: it needs ${operation}${plugin === undefined ? '' : ` (plugin ${plugin})`}, which this quick start did not load, so it was not run a second time.`,
      `See what the first attempt changed with \`notre activity\`, then run \`notre ${options.command}\` again: this installation now starts every plugin for it.`,
    )
  }).pipe(Effect.withSpan('cli narrowed settle'))
