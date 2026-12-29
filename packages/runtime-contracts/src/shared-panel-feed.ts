import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * What the server and a view both read to follow a shared panel and to change it. It is apart from `shared-panels.ts`,
 * where a plugin declares a kind, because that one needs the kernel service and the browser must not load it.
 */

export const PanelKind = Schema.String.check(Schema.isBetweenLength(1, 40), Schema.isPattern(/^[a-z][a-z0-9-]*$/u)).annotate({
  description: 'What the panel is: 1 to 40 lower-case letters, digits and hyphens, starting with a letter.',
})

export const PanelId = Schema.String.check(Schema.isBetweenLength(1, 200)).annotate({
  description: 'What the view of the panel knows itself by: 1 to 200 characters.',
})

export const PanelKey = Schema.String.check(Schema.isBetweenLength(1, 200)).annotate({ description: 'One item of the panel: 1 to 200 characters.' })

export const PanelThread = Schema.NonEmptyString.annotate({ description: 'The thread the panel belongs to.' })

/** The call is understood and not carried out; `hint` names the next step. It may name a key, never a value. */
export class SharedPanelRefused extends Schema.TaggedError<SharedPanelRefused>()('SharedPanelRefused', {
  reason: Schema.Literals(['unknown-kind', 'unknown-panel', 'closed', 'people-only', 'bad-value', 'too-large', 'too-many', 'late']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The values could not be read or written, or the owner of the kind could not answer. */
export class SharedPanelFailure extends Schema.TaggedError<SharedPanelFailure>()('SharedPanelFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const PanelValue = Schema.Json.annotate({ description: 'Any JSON value the kind takes; `null` is a value too.' })
export const PanelCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const SharedPanelEntry = Schema.Struct({
  key: PanelKey,
  value: Schema.optionalKey(PanelValue).annotate({ description: 'Absent when the key was removed or never set.' }),
  revision: PanelCount.annotate({ description: 'The number of the change that set it, counted per panel; 0 when nothing did.' }),
})
export type SharedPanelEntry = typeof SharedPanelEntry.Type

/** Tagged, so another kind of news can come through the same feed later. */
const SharedPanelsWatchElement = Schema.TaggedStruct('Values', {
  panel: Schema.NullOr(Schema.String),
  closed: Schema.NullOr(Schema.String),
  all: Schema.Boolean,
  entries: Schema.Array(SharedPanelEntry),
})
export type SharedPanelsWatchElement = typeof SharedPanelsWatchElement.Type

export const sharedPanelsWatch = defineOperation({
  id: 'sharedPanels.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Follow one shared panel of a thread: first every entry (`all: true`), then the entries that changed, those of one call together. An entry without `value` is a removed key. `panel` is null while nothing stands behind the id, and the feed goes on by itself once something does; when the id comes to stand for another panel, every entry of that one follows with `all: true`. `closed` says in plain words why the panel cannot be written.',
  input: Schema.Struct({ thread: PanelThread, kind: PanelKind, id: PanelId }),
  output: SharedPanelsWatchElement,
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
  // The first element always holds every entry, so a restart loses nothing.
  onGenerationChange: 'restart',
})

const Change = Schema.Struct({
  key: PanelKey,
  value: Schema.optionalKey(PanelValue).annotate({ description: 'The value to set; leave it out to remove the key.' }),
  held: Schema.optionalKey(PanelCount).annotate({
    description:
      'For a change made while the connection was gone: the revision of this key the client last saw, 0 for none. The change gives way when another client changed the key since.',
  }),
})

export const sharedPanelsSet = defineOperation({
  id: 'sharedPanels.set',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Set or remove keys of one shared panel, all of them or none. Runs only when a person uses the panel, or an agent where the kind lets anyone write. A client sends one call at a time to a panel, and sends one whose answer was lost again, unchanged, before the next. The same call sent again changes nothing and is answered with the entries as they are now; one with a lower count than the last is refused as `late`. A change that gave way to a newer one answers `saved: false` with the newer entry.',
  input: Schema.Struct({
    thread: PanelThread,
    kind: PanelKind,
    id: PanelId,
    changes: Schema.Array(Change).check(
      Schema.isBetweenLength(1, 500),
      Schema.makeFilter(changes => new Set(changes.map(change => change.key)).size === changes.length || 'name each key once in a call'),
    ),
    write: Schema.Struct({
      client: Schema.String.check(Schema.isBetweenLength(1, 64)).annotate({ description: 'The connection that writes: 1 to 64 characters.' }),
      count: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
        description:
          'Goes up with each call of this client on this panel. A client sends one call at a time to a panel, and sends a lost one again unchanged, with the same count, so it is known and not carried out twice.',
      }),
    }),
  }),
  output: Schema.Struct({
    panel: Schema.String,
    /** In the order of the call. */
    changes: Schema.Array(Schema.Struct({ saved: Schema.Boolean, entry: SharedPanelEntry })),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})
