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
  description: 'What the panel knows itself by: 1 to 200 characters.',
})

export const PanelKey = Schema.String.check(Schema.isBetweenLength(1, 200)).annotate({ description: 'One item of the panel: 1 to 200 characters.' })

const PanelThread = Schema.NonEmptyString.annotate({ description: 'The thread the panel belongs to.' })

const PanelProject = Schema.NonEmptyString.annotate({
  description: "The project the panel belongs to, for a panel of no thread. With neither `thread` nor `project` it is the installation's.",
})

/** Whose panel it is: a thread's, else a project's, else the installation's. */
export const panelOwnerFields = { thread: Schema.optionalKey(PanelThread), project: Schema.optionalKey(PanelProject) }

export const oneOwner = Schema.makeFilter(
  (input: { readonly thread?: string; readonly project?: string }) =>
    input.thread === undefined || input.project === undefined || 'name a thread or a project, not both: the panel of a thread follows its thread',
)

export interface PanelOwner {
  readonly scope: 'thread' | 'project' | 'installation'
  /** The id of the thread or project; empty for the installation. */
  readonly owner: string
}

export const ownerOf = (input: { readonly thread?: string | undefined; readonly project?: string | undefined }): PanelOwner =>
  input.thread !== undefined
    ? { scope: 'thread', owner: input.thread }
    : input.project !== undefined
      ? { scope: 'project', owner: input.project }
      : { scope: 'installation', owner: '' }

/** The call is understood and not carried out; `hint` names the next step. It may name a key, never a value. */
export class SharedPanelRefused extends Schema.TaggedError<SharedPanelRefused>()('SharedPanelRefused', {
  conflict: Schema.optionalKey(Schema.Struct({ key: PanelKey, writer: Schema.String })),
  reason: Schema.Literals([
    'unknown-kind',
    'unknown-panel',
    'closed',
    'condition',
    'people-only',
    'bad-value',
    'too-large',
    'too-many',
    'late',
    'not-looking',
    'not-declared',
  ]),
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

export const SharedPanelEntry = Schema.Struct({
  state: Schema.optionalKey(Schema.String).annotate({ description: 'Base64 Yjs snapshot for a shared text field.' }),
  key: PanelKey,
  value: Schema.optionalKey(PanelValue).annotate({ description: 'Absent when the key was removed or never set.' }),
  revision: PanelCount.annotate({ description: 'The number of the change that set it, counted per panel; 0 when nothing did.' }),
})
export type SharedPanelEntry = typeof SharedPanelEntry.Type

/** The id a panel stands for, or null while nothing does. */
const PanelName = Schema.NullOr(Schema.String)

/** Tagged, so another kind of news can come through the same feed later. */
const SharedPanelsWatchElement = Schema.TaggedStruct('Values', {
  panel: PanelName,
  closed: Schema.NullOr(Schema.String),
  all: Schema.Boolean,
  entries: Schema.Array(SharedPanelEntry),
  you: Schema.NullOr(Schema.String).annotate({
    description:
      "The start of the keys that hold the watcher's own values (`person/<id>/`), which the watcher writes as `me/`; null when the kind keeps none per person or no person watches.",
  }),
  upTo: PanelCount.annotate({
    description:
      'The newest revision the client holds once it applied this element, 0 for an empty or unknown panel, so a client knows its own changes have come back.',
  }),
  personal: Schema.NullOr(Schema.Literals(['shared', 'secret'])).annotate({
    description:
      "null when the kind keeps no values per person. `shared`: everybody who reads the panel sees each person's values, and the card says so. `secret`: a reader who may only read sees their own values only (entries of others are left out of the feed).",
  }),
})
export type SharedPanelsWatchElement = typeof SharedPanelsWatchElement.Type

const Coordinate = Schema.Finite.check(Schema.isBetween({ minimum: -1e9, maximum: 1e9 }))
const ItemId = Schema.String.check(Schema.isBetweenLength(1, 200))

/**
 * Where a person is in a panel, in the content's own measure and never in screen pixels, so a phone and a desktop agree.
 * A board tells a point on the board, what is selected and the part it shows; a page tells the item under the pointer
 * or with focus, and how far down that item.
 */
export const PanelPlace = Schema.Struct({
  point: Schema.optionalKey(Schema.Struct({ x: Coordinate, y: Coordinate })).annotate({ description: 'The pointer, in the content’s coordinates.' }),
  item: Schema.optionalKey(ItemId).annotate({ description: 'The item under the pointer or with focus: a field, a button, a section.' }),
  offset: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))).annotate({
    description: 'How far down `item` the person is, from 0 (its top) to 1 (its end).',
  }),
  view: Schema.optionalKey(
    Schema.Struct({ x: Coordinate, y: Coordinate, width: Coordinate.check(Schema.isGreaterThan(0)), height: Coordinate.check(Schema.isGreaterThan(0)) }),
  ).annotate({ description: 'The part of the content the person sees; a follower fits it inside their own view.' }),
  selection: Schema.optionalKey(Schema.Array(ItemId).check(Schema.isMaxLength(100))).annotate({ description: 'What the person has selected.' }),
})
export type PanelPlace = typeof PanelPlace.Type

const PanelSession = Schema.String.check(Schema.isBetweenLength(8, 64)).annotate({
  description: 'One view of the panel: chosen by the client, new for each view and each look, 8 to 64 characters.',
})

export const PanelWatcher = Schema.Struct({
  person: Schema.String.annotate({ description: 'Who looks, as the keys of their own values name them (`person/<id>/`).' }),
  participant: Schema.String.annotate({
    description: 'Who looks, as presence names them: the page that follows this participant follows this view too.',
  }),
  name: Schema.NullOr(Schema.String),
  session: Schema.String,
  at: Schema.NullOr(PanelPlace).annotate({ description: 'Where they are; null until they told it.' }),
})
export type PanelWatcher = typeof PanelWatcher.Type

/** Everyone who looks at the panel, sent when somebody comes or goes. The watcher's own views are in it too. */
const PeopleElement = Schema.TaggedStruct('People', { people: Schema.Array(PanelWatcher) })

/** One of them moved: only that view's place, so a move costs the same however many look. */
const MovedElement = Schema.TaggedStruct('Moved', { session: Schema.String, at: Schema.NullOr(PanelPlace) })

export const SharedPanelsLookElement = Schema.Union([PeopleElement, MovedElement])
export type SharedPanelsLookElement = typeof SharedPanelsLookElement.Type

export const sharedPanelsWatch = defineOperation({
  id: 'sharedPanels.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Follow one shared panel of a thread, a project or the installation: first every entry (`all: true`), then the entries that changed, those of one call together. An entry without `value` is a removed key. `since` names the panel and the newest revision the client already holds, so the first element then carries only the entries changed after it, when the panel is still that one and not too far behind. `upTo` is the newest revision the client holds once it applied the element, so a client knows its own changes have come back. The values each person keeps for themselves are stored under `person/<id>/`, which `you` names for the watcher. `panel` is null while nothing stands behind the id, and the feed goes on by itself once something does; when the id comes to stand for another panel, every entry of that one follows with `all: true`. `closed` says in plain words why the panel cannot be written.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    since: Schema.optionalKey(
      Schema.Struct({
        panel: PanelName,
        revision: PanelCount,
      }).annotate({
        description:
          'The panel and the newest revision of it the client already holds; the first element then carries only the entries changed after that revision.',
      }),
    ),
  }).check(oneOwner),
  output: SharedPanelsWatchElement,
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
  // A restart opens a new first element: the entries after `since` when it still applies, else every entry, so nothing is lost.
  onGenerationChange: 'restart',
})

const Change = Schema.Struct({
  update: Schema.optionalKey(Schema.String).annotate({ description: 'Base64 Yjs update for shared text, instead of value.' }),
  key: PanelKey,
  value: Schema.optionalKey(PanelValue).annotate({ description: 'The value to set; leave it out to remove the key.' }),
  held: Schema.optionalKey(PanelCount).annotate({
    description:
      'For a change made while the connection was gone: the revision of this key the client last saw, 0 for none. The change gives way when another client changed the key since.',
  }),
  from: Schema.optionalKey(PanelCount).annotate({
    description:
      'The revision of this key the change was made on, 0 for a new key. Needed for the keys a kind names in `startsFrom`: such a change is taken only while that revision is still the stored one, whoever changed it since, and gives way otherwise. Other keys ignore it.',
  }),
  pressed: Schema.optionalKey(Schema.Literal(false)).annotate({
    description:
      "`false` when no person pressed for the change: the page open in the person's browser made it on its own. It is stored so, and an agent told of it hears that the page changed the key, not the person.",
  }),
})

export const sharedPanelsSet = defineOperation({
  id: 'sharedPanels.set',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Set or remove keys of one shared panel, all of them or none. Runs only when the person uses the panel, or an agent where the kind lets anyone write. A client sends one call at a time to a panel, and sends one whose answer was lost again, unchanged, before the next. The same call sent again changes nothing and is answered with the entries as they are now; one with a lower count than the last is refused as `late`. A change that gave way to a newer one answers `saved: false` with the newer entry. With `together`, one change that gives way keeps every change of the call from being saved. Where a kind keeps values per person, a person writes their own as `me/<name>` and the answer names them as stored, `person/<id>/<name>`; nobody writes those of another person.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    changes: Schema.Array(Change).check(
      Schema.isBetweenLength(1, 500),
      Schema.makeFilter(changes => new Set(changes.map(change => change.key)).size === changes.length || 'name each key once in a call'),
    ),
    history: Schema.optionalKey(Schema.Boolean),
    together: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'The changes belong together, as a box and its label do: when one of them gives way, none is saved, and every change answers `saved: false` with the entry as it is stored.',
    }),
    write: Schema.Struct({
      client: Schema.String.check(Schema.isBetweenLength(1, 64)).annotate({ description: 'The connection that writes: 1 to 64 characters.' }),
      count: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
        description:
          'Goes up with each call of this client on this panel. A client sends one call at a time to a panel, and sends a lost one again unchanged, with the same count, so it is known and not carried out twice.',
      }),
    }),
  }).check(oneOwner),
  output: Schema.Struct({
    panel: Schema.String,
    revisions: Schema.optionalKey(Schema.Array(PanelCount)),
    /** In the order of the call. */
    changes: Schema.Array(Schema.Struct({ saved: Schema.Boolean, entry: SharedPanelEntry })),
  }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsLook = defineOperation({
  id: 'sharedPanels.look',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    "Be among the people who look at one shared panel, as one view named by `session`, and hear who else does: everyone (`People`) when somebody comes or goes, the watcher's own views too, and one view's place (`Moved`) when it moves. Somebody who hides where they are, or is invisible, hears the others and is shown to nobody; so is a program. Nothing is stored: a view leaves when its feed ends.",
  input: Schema.Struct({ ...panelOwnerFields, kind: PanelKind, id: PanelId, session: PanelSession }).check(oneOwner),
  output: SharedPanelsLookElement,
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
  // Who looks is held in this process: after a restart each view joins again.
  onGenerationChange: 'restart',
})

export const sharedPanelsShow = defineOperation({
  id: 'sharedPanels.show',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Say where this view is in a shared panel it looks at with `sharedPanels.look` and the same `session`, for the others who look at it. Nothing is stored: it goes when that look ends. Who you are comes from your sign-in, never from the call; somebody who hides where they are, or is invisible, is shown to nobody. Held to ten a second per view, the latest always sent. Runs only when the person moves in the panel.',
  input: Schema.Struct({ ...panelOwnerFields, kind: PanelKind, id: PanelId, session: PanelSession, at: Schema.NullOr(PanelPlace) }).check(oneOwner),
  output: Schema.Struct({ shown: Schema.Boolean.annotate({ description: 'False when the others do not see you: you hide where you are.' }) }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})

export const sharedPanelsUndo = defineOperation({
  id: 'sharedPanels.undo',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Undo one of your own shared panel changes by revision. Runs only when the person asked. Appends a change if the key still has that revision.',
  input: Schema.Struct({
    ...panelOwnerFields,
    kind: PanelKind,
    id: PanelId,
    panel: PanelId.annotate({ description: 'The stored panel named by sharedPanels.get, so a redirected view cannot undo a different change.' }),
    revision: PanelCount.check(Schema.isGreaterThan(0)).annotate({ description: 'The revision your change was saved with.' }),
  }).check(oneOwner),
  output: Schema.Struct({ panel: Schema.String, revision: PanelCount, saved: Schema.Boolean }),
  error: Schema.Union([SharedPanelRefused, SharedPanelFailure]),
})
