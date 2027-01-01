import { contribute } from '@notrecode/kernel/contribution'
import type { EachContribution } from '@notrecode/kernel/contribution'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Predicate, Schema } from 'effect'
import {
  oneOwner,
  PanelCount,
  PanelId,
  PanelKey,
  PanelKind,
  panelOwnerFields,
  PanelValue,
  SharedPanelEntry,
  SharedPanelFailure,
  SharedPanelRefused,
} from './shared-panel-feed.ts'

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
  /** The start of the keys whose changes name the revision they were made on (`from`); null when no key does. */
  startsFrom: Schema.NullOr(Schema.NonEmptyString),
  /**
   * What becomes of a thread's panels when the thread is deleted for good: `removed`, or moved to the installation. A kind
   * that moves gives each panel an id no other thread uses (the whiteboard uses the board's id): two threads' panels of
   * one id would meet under the installation, and their keys and change log clash.
   */
  whenThreadGoes: Schema.Literals(['removed', 'installation']),
  /** Each person keeps their own values under `me/`, stored as `person/<id>/`. */
  personal: Schema.Boolean,
  /**
   * With `personal`: a person who may only read the thread sees their own values and no other person's, and nobody's
   * name either. False shows every person's values to everybody who reads the thread.
   */
  secret: Schema.Boolean,
})

/**
 * What must hold, inside the write, for a call to be saved; the store checks it in the same transaction, so nothing
 * written in between slips past it. A call that fails one is refused with the reason `condition` and the condition's
 * `refused`, which says in plain words why nothing of it was saved.
 */
export const PanelCondition = Schema.Union([
  Schema.TaggedStruct('Unset', {
    key: PanelKey,
    or: Schema.Array(Schema.Json).annotate({ description: 'The values it may hold instead of none.' }),
    refused: Schema.String,
  }).annotate({ description: 'The key holds no value, or one of `or`.' }),
  Schema.TaggedStruct('Revision', { key: PanelKey, revision: PanelCount, refused: Schema.String }).annotate({
    description: 'The key was last changed by this revision; 0 for a key never set.',
  }),
])
export type PanelCondition = typeof PanelCondition.Type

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
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    changes: Schema.Array(Schema.Struct({ key: PanelKey, text: Schema.optionalKey(Schema.Boolean), value: Schema.optionalKey(Schema.Json) })),
  }).check(oneOwner),
  output: Schema.Union([
    Schema.TaggedStruct('Unknown', {}),
    Schema.TaggedStruct('Panel', {
      panel: Schema.String,
      closed: Schema.NullOr(Schema.String),
      bad: Schema.Array(PanelKey),
      conditions: Schema.Array(PanelCondition),
    }),
  ]),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
  // Each owner answers for its own kind, so two owners of one kind are a conflict the kernel refuses to load.
  matchKey: input => input.kind,
})

export const sharedPanelsRefresh = defineOperation({
  id: 'sharedPanels.refresh',
  kind: 'mutation',
  description:
    "Tells every open panel of a kind in a thread, a project or the installation to ask its owner again which panel it stands for. Runs only when the owning plugin's answer changed; it stores nothing.",
  input: Schema.Struct({ ...panelOwnerFields, kind: PanelKind }).check(oneOwner),
  output: Schema.Void,
})

export const sharedPanelsSeed = defineOperation({
  id: 'sharedPanels.seed',
  kind: 'mutation',
  description:
    "Gives a panel that holds nothing yet its first values, all of them in one transaction, as the plugin that owns its kind copies what it kept before. A panel that holds anything is left as it is and answers `seeded: false`, so a copy made twice is made once. The panel's own limits apply and the owner's check sees every value; a closed panel is seeded too, because the owner closes it while it copies. Runs only when the plugin that owns the kind copies its own data.",
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    values: Schema.Array(Schema.Struct({ key: PanelKey, value: PanelValue })).check(
      Schema.makeFilter(values => new Set(values.map(each => each.key)).size === values.length || 'name each key once'),
    ),
  }).check(oneOwner),
  output: Schema.Struct({
    panel: Schema.String,
    seeded: Schema.Boolean,
    revision: PanelCount.annotate({ description: 'The newest revision of the panel after the call; 0 when it holds nothing.' }),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

/**
 * What an installed plugin's server code calls to set values of a kind it declares. The host runs the call as the plugin
 * (`asPluginService`): the plugin is named by the host, never by the input, and the rights are those of the call it
 * answers, a person's own or an agent's. The changes are those of `sharedPanels.change`; the stored writer is the plugin.
 */
export const sharedPanelsChangeAs = defineOperation({
  id: 'sharedPanels.changeAs',
  kind: 'mutation',
  description:
    "Sets or removes keys of one panel of a kind the calling plugin declares, as that plugin, for the person or agent whose call it answers. Runs only when that call asked for the change. A kind only people write takes the change only when a person's call asked for it; a person's own keys (`me/`, `person/`) are never written. Each change names the `revision` of the key it was made on, as sharedPanels.get read it (0 for a new key): when somebody changed the key since, nothing is saved and `conflicts` gives those keys as they are now.",
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    changes: Schema.Array(
      Schema.Struct({
        key: PanelKey,
        value: Schema.optionalKey(PanelValue).annotate({ description: 'The value to set; leave it out to remove the key.' }),
        revision: PanelCount.annotate({ description: 'The revision of this key the change was made on, 0 for a new key.' }),
      }),
    ).check(
      Schema.isBetweenLength(1, 100),
      Schema.makeFilter(changes => new Set(changes.map(change => change.key)).size === changes.length || 'name each key once in a call'),
    ),
  }).check(oneOwner),
  output: Schema.Struct({
    panel: Schema.String,
    saved: Schema.Boolean,
    conflicts: Schema.Array(SharedPanelEntry).annotate({
      description: 'The keys somebody changed since the revision named, as they are now; empty when saved.',
    }),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

/**
 * Whether the person who calls may be shown in the panels they look at, and by which name. The presence plugin answers
 * from their status: somebody who hides where they are, or is invisible, is shown nowhere. Without an answer nobody is
 * shown, because only presence knows who chose to hide.
 */
export const sharedPanelsSeen = defineOperation({
  id: 'sharedPanels.seen',
  kind: 'query',
  description: 'Whether the person who calls may be shown in the shared panels they look at, and their name. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ seen: Schema.Boolean, name: Schema.NullOr(Schema.String) }),
})

/**
 * Whether each of these people may be shown, by the rule of `sharedPanels.seen`, asked for them instead of the caller:
 * what an agent hears of a change names its writer only when they show where they are. On the server only; no page,
 * guest or agent can call it. Answers in the order asked.
 */
export const sharedPanelsSeenOf = defineOperation({
  id: 'sharedPanels.seenOf',
  kind: 'query',
  description: 'Whether each of the people named may be shown in shared panels, in the order asked. Read-only.',
  input: Schema.Struct({
    people: Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, installation: Schema.NullOr(Schema.String) })).check(Schema.isMaxLength(100)),
  }),
  output: Schema.Struct({ seen: Schema.Array(Schema.Boolean) }),
})

/**
 * The person who calls may no longer be shown: every panel they look at, in any view, stops showing them at once,
 * without waiting for their next move. Its only effect is to remove them from what others see; somebody who shows
 * themselves again comes back at their next move or look, which read the status anyway. Presence calls it on the server
 * when somebody hides; no page, guest or agent can.
 */
export const sharedPanelsSeenChanged = defineOperation({
  id: 'sharedPanels.seenChanged',
  kind: 'mutation',
  description:
    'Asks again whether the person who calls may be shown and, when they may not, removes them from every shared panel they look at. It never shows anybody. Answers how many of their views it removed. Runs only when presence tells that the caller hid.',
  input: Schema.Struct({}),
  output: Schema.Struct({ views: PanelCount }),
  error: SharedPanelFailure,
})

interface Resolved {
  readonly panel: string
  /** Plain words for the person that say why the panel cannot be written. */
  readonly closed?: string
}

const labelOf = (error: unknown) => (Predicate.hasProperty(error, '_tag') && Predicate.isString(error._tag) ? error._tag : 'Error')

/** `thread` or `project` names whose panel it is; with neither it is the installation's. */
type Resolve = (input: {
  readonly thread?: string | undefined
  readonly project?: string | undefined
  readonly id: string
}) => Effect.Effect<Resolved | undefined, unknown, Kernel>

/** What a kind says about one call, beside the Schema of each value. */
interface Admitted {
  /** The keys whose values it does not take. */
  readonly bad?: ReadonlyArray<string>
  /** What the store checks inside the write. */
  readonly conditions?: ReadonlyArray<PanelCondition>
}

type Admit = (input: {
  readonly thread?: string | undefined
  readonly project?: string | undefined
  readonly id: string
  readonly panel: string
  /** With the keys as they are stored: `person/<id>/…` for `me/…`. */
  readonly changes: ReadonlyArray<{ readonly key: string; readonly value?: Schema.Json }>
}) => Effect.Effect<Admitted, unknown, Kernel>

export const SharedText = Schema.String.annotate({ description: 'Plain text edited together through Yjs.' })

/** Shares one kind of panel: put what it returns in the plugin's list of contributions. */
export const sharePanel = (options: {
  readonly kind: string
  /** The id of the plugin that declares it, which a refusal tells the person to look at. */
  readonly plugin: string
  /**
   * What one value must be; any JSON when absent. A function gets the key and returns the Schema of its value, or
   * `undefined` for a key the kind does not take.
   */
  readonly value?: Schema.Decoder<unknown> | ((key: string) => Schema.Decoder<unknown> | undefined)
  /** Who may write: `people` (the default) or `anyone`. */
  readonly writers?: typeof Writers.Type
  readonly limits?: Partial<PanelLimits>
  /**
   * The keys that start with it are changed only from the revision a change names (`from`), and are never removed: a
   * change made on a revision somebody else replaced gives way, and the one who made it is told. For things two people
   * change at once, such as the shapes of a board; the other keys keep the rule that the later write stays.
   */
  readonly startsFrom?: string
  /**
   * What becomes of a thread's panels of this kind when the thread is deleted for good: `removed` (the default), or
   * `installation`, for a thing that outlives its thread, such as a board; then only who manages the installation reaches it.
   */
  readonly whenThreadGoes?: 'removed' | 'installation'
  /**
   * Which panel an id stands for: the id itself when absent, `undefined` while nothing stands behind it. Call
   * `SharedPanels.refresh` after its answer changed. It never calls `sharedPanels.set`, which waits for this answer.
   */
  readonly resolve?: Resolve
  /**
   * Each person keeps their own values: a person writes `me/<name>`, which is stored as `person/<id>/<name>`, `<id>`
   * standing for that person on this installation. Everybody who reads the panel sees every person's values; an agent
   * never writes them.
   */
  readonly personal?: boolean
  /**
   * With `personal`, the option of a secret ballot, off by default: a person who may only read the thread (no `edit`,
   * `approve` or `manage` on it) sees their own values and not those of the other people, and no names of them either.
   * Somebody who may write or approve sees every person's values. Off, everybody who reads the thread sees each vote, and
   * the card says so.
   */
  readonly secret?: boolean
  /**
   * Looks at a call as a whole, after `resolve`: the values its kind does not take beyond their Schema, and the
   * conditions the store checks inside the write, such as "not answered yet". Derive the conditions from the keys the
   * call changes, so that no client can leave one out. It runs before the write and never calls `sharedPanels.set`.
   */
  readonly admit?: Admit
}): ReadonlyArray<EachContribution> => {
  const declared = {
    kind: options.kind,
    plugin: options.plugin,
    writers: options.writers ?? ('people' as const),
    limits: { ...defaultLimits, ...options.limits },
    startsFrom: options.startsFrom ?? null,
    whenThreadGoes: options.whenThreadGoes ?? ('removed' as const),
    personal: options.personal === true,
    secret: options.secret === true,
  }
  const resolve: Resolve = options.resolve ?? (input => Effect.succeed({ panel: input.id }))
  const { value } = options
  const schemaOf = (key: string) => (value === undefined ? Schema.Json : Schema.isSchema(value) ? value : value(key))
  const accepts = (key: string, json: Schema.Json) => {
    const schema = schemaOf(key)
    return schema === undefined ? Effect.succeed(false) : Effect.isSuccess(Schema.decodeUnknownEffect(schema)(json))
  }

  const check = Effect.fn('shared-panels owner check')(function* (input: typeof sharedPanelsCheck.input.Type) {
    const found = yield* resolve({ thread: input.thread, project: input.project, id: input.id }).pipe(
      Effect.mapError(
        error =>
          new SharedPanelFailure({
            message: `the plugin "${options.plugin}" could not say which ${options.kind} this is (${labelOf(error)})`,
            hint: `Retry. If it keeps failing, check the plugin with \`notre plugins info ${options.plugin}\`.`,
          }),
      ),
    )
    if (found === undefined) return { _tag: 'Unknown' as const }

    const refused = yield* Effect.filter(input.changes, change => {
      if ((schemaOf(change.key) === SharedText) !== (change.text === true)) return Effect.succeed(true)
      return change.value === undefined ? Effect.succeed(false) : Effect.map(accepts(change.key, change.value), taken => !taken)
    })
    const admitted: Admitted =
      options.admit === undefined || input.changes.length === 0
        ? {}
        : yield* options.admit({ thread: input.thread, project: input.project, id: input.id, panel: found.panel, changes: input.changes }).pipe(
            Effect.mapError(
              error =>
                new SharedPanelFailure({
                  message: `the plugin "${options.plugin}" could not look at this change of a ${options.kind} (${labelOf(error)})`,
                  hint: `Retry. If it keeps failing, check the plugin with \`notre plugins info ${options.plugin}\`.`,
                }),
            ),
          )
    const bad = new Set([...refused.map(change => change.key), ...(admitted.bad ?? [])])

    return { _tag: 'Panel' as const, panel: found.panel, closed: found.closed ?? null, bad: [...bad], conditions: admitted.conditions ?? [] }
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
   * Asks `resolve` of a kind again for every open view of a thread, a project or the installation. It never fails, so what the owner just stored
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
