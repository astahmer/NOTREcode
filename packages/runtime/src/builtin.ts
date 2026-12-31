import type { Plugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Schema, Struct, type Layer, type Types } from 'effect'
import type {
  AsksWhile,
  BuiltinManifest,
  BuiltinPlugin,
  BuiltinProfile,
  BuiltinServe,
  BuiltinServerStart,
  BuiltinWriteProblem,
  Loosens,
  RuntimeServices,
} from './builtins.ts'
import { missingPackageOf } from '@notrecode/runtime-contracts/not-installed'
import type { MentionObserver, ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import type { ContributionOffer } from '@notrecode/runtime-contracts/contributions'

type BuiltinOptions<A, Live extends keyof A & string = never> = {
  readonly id: string
  readonly description: string
  readonly enabledByDefault: boolean
  readonly enabledWhen?: (config: Schema.Json) => boolean
  readonly people?: true
  readonly config: Schema.Codec<A, unknown>
  readonly manifest?: BuiltinManifest
  readonly threadSettings?: ReadonlyArray<string>
  readonly threadOnlySettings?: ReadonlyArray<string>
  /** See `BuiltinPlugin.liveSettings`. `load` and `plugins` never receive these fields. */
  readonly liveSettings?: ReadonlyArray<Live>
  readonly machineSettings?: ReadonlyArray<string>
  readonly pageSettings?: ReadonlyArray<string>
  readonly personSettings?: ReadonlyArray<string>
  readonly personAsks?: Readonly<Record<string, string>>
  readonly personLoosens?: Readonly<Record<string, Loosens>>
  readonly asksWhile?: AsksWhile
  readonly profiles?: ReadonlyArray<BuiltinProfile>
  readonly startsOnServer?: BuiltinServerStart
  readonly serves?: ReadonlyArray<BuiltinServe>
  readonly exposes?: ReadonlyArray<string>
  readonly notificationKinds?: () => Promise<ReadonlyArray<ProducedNotificationKind>>
  readonly mentionWriter?: () => Promise<MentionObserver>
  readonly writeProblems?: (config: Schema.Json) => ReadonlyArray<BuiltinWriteProblem>
  readonly offers?: () => Promise<ReadonlyArray<ContributionOffer>>
  /** Root service layer the entry provides (its SQL store/ring), loaded lazily through the entry's own package. */
  readonly provides?: () => Promise<Layer.Layer<never, unknown, never>>
} & (
  | { readonly plugins: (config: Omit<A, Live>) => ReadonlyArray<Plugin<RuntimeServices>> }
  /** Imported only when the entry is enabled, so a boot that leaves it off never evaluates its module. */
  | { readonly load: (config: Omit<A, Live>) => Promise<ReadonlyArray<Plugin<RuntimeServices>>> }
)

/**
 * The plugin package a built-in loads is not installed beside this build (tooling/composition/README.md, the CLI core split): the boot leaves
 * the entry out, with every entry that requires it, instead of failing on "Cannot find package".
 */
export class BuiltinNotInstalled extends Schema.TaggedError<BuiltinNotInstalled>()('BuiltinNotInstalled', {
  id: Schema.String,
  packageName: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Install the full notrecode build (`notre upgrade` names the command), or turn this plugin off with `notre plugins disable <id>`.'),
    ),
  ),
}) {}

type BuiltinLoad = (config: never) => Promise<ReadonlyArray<Plugin<RuntimeServices>>>

/** The entries `notre serve --hot` imported afresh since their package's source changed (`hot-plugins.ts`), by built-in id. */
const reloadedLoads = new Map<string, BuiltinLoad>()

/**
 * `notre serve --hot`: the built-in `id` loads its plugins with `load` from now on (its package's `./builtin` entry imported
 * afresh), or with its own again when `load` is undefined. Answers the load it replaced, so a rejected edit puts it back.
 */
export const reloadBuiltinLoad = (id: string, load: BuiltinLoad | undefined): BuiltinLoad | undefined => {
  const previous = reloadedLoads.get(id)
  if (load === undefined) reloadedLoads.delete(id)
  else reloadedLoads.set(id, load)
  return previous
}

/** The load a built-in calls now: the one `--hot` installed for its id, else its own. */
const loadOf = <A>(options: { readonly id: string; readonly load: (config: A) => Promise<ReadonlyArray<Plugin<RuntimeServices>>> }) => {
  const reloaded: ((config: A) => Promise<ReadonlyArray<Plugin<RuntimeServices>>>) | undefined =
    // SAFETY: a reloaded load is the same package's entry for the same id, so it decodes the same config Schema.
    reloadedLoads.get(options.id) as ((config: A) => Promise<ReadonlyArray<Plugin<RuntimeServices>>>) | undefined
  return reloaded ?? options.load
}

/**
 * The decoded config a built-in is loaded with, without its `liveSettings`: a copy taken at load would go stale at the
 * next change, which builds no generation. They are absent, not guarded: a plugin falls back to its own default when nobody
 * ever set one, and that read must answer.
 */
const loadedConfig = <A extends object, Live extends keyof A & string>(live: ReadonlyArray<Live>, config: A): Omit<A, Live> =>
  live.length === 0 ? config : Struct.omit(config, live)

export const builtin = <A extends object, const Live extends keyof A & string = never>(options: BuiltinOptions<A, Live>): BuiltinPlugin => {
  const loaded = (config: A) => loadedConfig(options.liveSettings ?? [], config)
  const entry: Types.Mutable<BuiltinPlugin> = {
    id: options.id,
    description: options.description,
    enabledByDefault: options.enabledByDefault,
    configSchema: options.config,
    resolve: config =>
      Effect.flatMap(Schema.decodeUnknownEffect(options.config)(config, { onExcessProperty: 'error', errors: 'all' }), decoded =>
        'load' in options
          ? // A rejection stays a defect, as before, unless it names a package this build does not ship.
            Effect.promise(() =>
              loadOf(options)(loaded(decoded)).then(
                plugins => ({ plugins, missing: Option.none<string>() }),
                (error: unknown) => {
                  const missing = missingPackageOf(error)
                  if (Option.isNone(missing)) throw error
                  return { plugins: [], missing }
                },
              ),
            ).pipe(
              Effect.flatMap(loaded =>
                Option.match(loaded.missing, {
                  onNone: () => Effect.succeed(loaded.plugins),
                  onSome: packageName => Effect.fail(new BuiltinNotInstalled({ id: options.id, packageName })),
                }),
              ),
            )
          : Effect.succeed(options.plugins(loaded(decoded))),
      ),
  }
  if (options.manifest !== undefined) entry.manifest = options.manifest
  if (options.enabledWhen !== undefined) entry.enabledWhen = options.enabledWhen
  if (options.people === true) entry.people = true
  if (options.threadSettings !== undefined) entry.threadSettings = options.threadSettings
  if (options.threadOnlySettings !== undefined) entry.threadOnlySettings = options.threadOnlySettings
  if (options.liveSettings !== undefined) entry.liveSettings = options.liveSettings
  if (options.machineSettings !== undefined) entry.machineSettings = options.machineSettings
  if (options.pageSettings !== undefined) entry.pageSettings = options.pageSettings
  if (options.personSettings !== undefined) entry.personSettings = options.personSettings
  if (options.personAsks !== undefined) entry.personAsks = options.personAsks
  if (options.personLoosens !== undefined) entry.personLoosens = options.personLoosens
  if (options.asksWhile !== undefined) entry.asksWhile = options.asksWhile
  if (options.profiles !== undefined) entry.profiles = options.profiles
  if (options.startsOnServer !== undefined) entry.startsOnServer = options.startsOnServer
  if (options.serves !== undefined) entry.serves = options.serves
  if (options.exposes !== undefined) entry.exposes = options.exposes
  if (options.notificationKinds !== undefined) entry.notificationKinds = options.notificationKinds
  if (options.mentionWriter !== undefined) entry.mentionWriter = options.mentionWriter
  if (options.writeProblems !== undefined) entry.writeProblems = options.writeProblems
  if (options.offers !== undefined) entry.offers = options.offers
  if (options.provides !== undefined) entry.provides = options.provides

  return entry
}
