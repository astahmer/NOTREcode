import { contribute } from '@notrecode/kernel/contribution'
import type { EachContribution } from '@notrecode/kernel/contribution'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Predicate, Schema } from 'effect'
import { PanelId, PanelKey, PanelKind, PanelThread, SharedPanelFailure, SharedPanelRefused } from './shared-panel-feed.ts'

/**
 * A panel whose values everybody who looks at it shares. A plugin declares a kind of panel with `sharePanel` and gets
 * storage, a live feed and the rules between two writers from the `shared-panels` plugin, without importing it: the
 * declaration does nothing while that plugin is off, and works as soon as it is on.
 *
 * - `kind`: what the panel is. One plugin owns a kind; the kernel refuses to load a second owner.
 * - `id`: what the panel's view knows itself by.
 * - `panel`: the stored state that `id` stands for. Two ids may stand for one panel, as two versions of one thing do.
 */

const Limit = Schema.Int.check(Schema.isGreaterThan(0))

export const PanelLimits = Schema.Struct({
  keys: Limit.annotate({ description: 'The most keys one panel keeps.' }),
  valueBytes: Limit.annotate({ description: 'The most bytes of JSON text in one value.' }),
  totalBytes: Limit.annotate({ description: 'The most bytes of all keys and values of one panel.' }),
})
export type PanelLimits = typeof PanelLimits.Type

const defaultLimits: PanelLimits = { keys: 1_000, valueBytes: 16_000, totalBytes: 256_000 }

/** `people`: only a person acting for themselves writes. `anyone`: agents and programs too. */
const Writers = Schema.Literals(['people', 'anyone'])

const SharedPanelKind = Schema.Struct({
  kind: PanelKind,
  /** The id of the plugin that declares it. */
  plugin: Schema.NonEmptyString,
  writers: Writers,
  limits: PanelLimits,
})

export const sharedPanelsKinds = defineOperation({
  id: 'sharedPanels.kinds',
  kind: 'query',
  description: 'Lists the kinds of shared panels in this generation: the plugin that owns each, who may write and the limits of one panel. Read-only.',
  // Served like `sharedPanels.get`: the hints send a person to this list, also one whose client is paired with a server.
  exposure: ['default'],
  input: Schema.Struct({}),
  output: Schema.Array(SharedPanelKind),
})

export const sharedPanelsCheck = defineOperation({
  id: 'sharedPanels.check',
  kind: 'query',
  description:
    'Asks the plugin that owns a kind which panel an id stands for, whether it can be written, and which of the given values its kind does not take. Without changes it only answers for the id. Read-only.',
  input: Schema.Struct({
    thread: PanelThread,
    kind: PanelKind,
    id: PanelId,
    changes: Schema.Array(Schema.Struct({ key: PanelKey, value: Schema.optionalKey(Schema.Json) })),
  }),
  output: Schema.Union([
    Schema.TaggedStruct('Unknown', {}),
    Schema.TaggedStruct('Panel', { panel: Schema.String, closed: Schema.NullOr(Schema.String), bad: Schema.Array(PanelKey) }),
  ]),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
  // Each owner answers for its own kind, so two owners of one kind are a conflict the kernel refuses to load.
  matchKey: input => input.kind,
})

export const sharedPanelsRefresh = defineOperation({
  id: 'sharedPanels.refresh',
  kind: 'mutation',
  description:
    "Tells every open view of a kind in a thread to ask its owner again which panel it stands for. Runs only when the owning plugin's answer changed; it stores nothing.",
  input: Schema.Struct({ thread: PanelThread, kind: PanelKind }),
  output: Schema.Void,
})

interface Resolved {
  readonly panel: string
  /** Plain words for the person that say why the panel cannot be written. */
  readonly closed?: string
}

const labelOf = (error: unknown) => (Predicate.hasProperty(error, '_tag') && Predicate.isString(error._tag) ? error._tag : 'Error')

type Resolve = (input: { readonly thread: string; readonly id: string }) => Effect.Effect<Resolved | undefined, unknown, Kernel>

/** Shares one kind of panel: put what it returns in the plugin's list of contributions. */
export const sharePanel = (options: {
  readonly kind: string
  /** The id of the plugin that declares it, which a refusal tells the person to look at. */
  readonly plugin: string
  /** What one value must be; any JSON when absent. */
  readonly value?: Schema.Decoder<unknown>
  /** Who may write: `people` (the default) or `anyone`. */
  readonly writers?: typeof Writers.Type
  readonly limits?: Partial<PanelLimits>
  /**
   * Which panel an id stands for: the id itself when absent, `undefined` while nothing stands behind it. Call
   * `SharedPanels.refresh` after its answer changed. It never calls `sharedPanels.set`, which waits for this answer.
   */
  readonly resolve?: Resolve
}): ReadonlyArray<EachContribution> => {
  const declared = {
    kind: options.kind,
    plugin: options.plugin,
    writers: options.writers ?? ('people' as const),
    limits: { ...defaultLimits, ...options.limits },
  }
  const resolve: Resolve = options.resolve ?? (input => Effect.succeed({ panel: input.id }))
  const accepts = Schema.decodeUnknownEffect(options.value ?? Schema.Json)

  const check = Effect.fn('shared-panels owner check')(function* (input: typeof sharedPanelsCheck.input.Type) {
    const found = yield* resolve({ thread: input.thread, id: input.id }).pipe(
      Effect.mapError(
        error =>
          new SharedPanelFailure({
            message: `the plugin "${options.plugin}" could not say which ${options.kind} this is (${labelOf(error)})`,
            hint: `Try again. If it goes on, look at the plugin with \`notre plugins info ${options.plugin}\`.`,
          }),
      ),
    )
    if (found === undefined) return { _tag: 'Unknown' as const }

    const refused = yield* Effect.filter(input.changes, ({ value }) =>
      value === undefined ? Effect.succeed(false) : Effect.map(Effect.isSuccess(accepts(value)), taken => !taken),
    )

    return { _tag: 'Panel' as const, panel: found.panel, closed: found.closed ?? null, bad: refused.map(change => change.key) }
  })

  return [
    whenLoaded(
      contribute(sharedPanelsKinds).finalize({
        name: `shared-panel-kind-${options.kind}`,
        map: kinds => Effect.succeed([...kinds, declared]),
      }),
    ),
    whenLoaded(contribute(sharedPanelsCheck).impl({ name: `shared-panel-check-${options.kind}`, match: { keys: [options.kind] }, run: check })),
  ]
}

export class SharedPanels {
  /**
   * Asks `resolve` of a kind again for every open view in a thread. It never fails, so what the owner just stored
   * stands; without the `shared-panels` plugin there is no view to tell.
   */
  static readonly refresh = Effect.fn('shared-panels ask again')(
    function* (input: typeof sharedPanelsRefresh.input.Type) {
      const kernel = yield* Kernel
      if (yield* isLoaded(kernel, sharedPanelsRefresh.id)) yield* kernel.invoke(sharedPanelsRefresh, input)
    },
    Effect.catch(error => Effect.logWarning(`shared-panels: open panels were not told of a change (${error._tag}); they show it when opened again`)),
  )
}
