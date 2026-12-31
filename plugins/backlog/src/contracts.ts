import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { RoutePickedBy } from '@notrecode/runtime-contracts/route-pick'
import { defineOperation } from '@notrecode/kernel/operation'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Effect, Schema } from 'effect'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.NonEmptyString.annotate({ [settingKindKey]: 'model' })

/**
 * The route a start runs on, read as agent-loop's `ThreadModelRoute` reads it. Spelled here rather than imported so the
 * backlog's contract does not load the agent loop's and the models plugin's contracts (fan-in guard G15).
 */
const StartRoute = Schema.Struct({
  model: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*\/.+$/)),
  account: Schema.NullOr(Schema.NonEmptyString),
  effort: Schema.NullOr(ReasoningEffort),
  pickedBy: Schema.optionalKey(RoutePickedBy),
})

const userAsked = 'Runs only when the person asked.'
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** `b:<id>` without the prefix: 4–5 lowercase Crockford base32 characters with at least one letter. */
const ItemId = Schema.String.check(
  Schema.isPattern(/^(?=[0-9a-z]*[a-z])[0-9a-hjkmnp-tv-z]{4,5}$/u, { message: 'an item id is 4 or 5 base32 characters such as k3f9 (written b:k3f9)' }),
)

const ColumnId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u, { message: 'a column id is lowercase letters, digits and "-"' }))

/**
 * What a column means to the lifecycle. Columns are configurable; the lifecycle moves items by category (the first
 * column of the category), so renaming or splitting a column never breaks starting work or a review.
 */
export const ColumnCategory = Schema.Literals(['backlog', 'todo', 'doing', 'review', 'done', 'dropped'])
export type ColumnCategory = typeof ColumnCategory.Type

export const Column = Schema.Struct({ id: ColumnId, name: Schema.NonEmptyString, category: ColumnCategory })
export type Column = typeof Column.Type

/** Linear's set, in its order: `none`, then urgent (1) to low (4). */
export const Priority = Schema.Literals(['none', 'urgent', 'high', 'medium', 'low'])
export type Priority = typeof Priority.Type

/**
 * Why an item wants a person: `needs-input` (a question), `blocked` (a run failed or a review rejected it), `review` (a
 * run is held in review), `tracker` (the tracker disagrees: closed, reopened or deleted there; never applied silently).
 */
const Attention = Schema.Literals(['none', 'needs-input', 'blocked', 'review', 'tracker'])

export const Principal = Schema.Struct({ id: Schema.NonEmptyString, kind: Schema.NonEmptyString })
export type Principal = typeof Principal.Type

export const LinkType = Schema.Literals(['thread', 'run', 'review', 'workspace', 'item', 'url', 'host'])
export type LinkType = typeof LinkType.Type

/** `attempt`: a thread/run/workspace started for the item (several attempts per item are allowed). */
export const LinkRelation = Schema.Literals(['attempt', 'discussed-in', 'depends-on', 'blocks', 'related'])
export type LinkRelation = typeof LinkRelation.Type

export const Link = Schema.Struct({
  type: LinkType,
  target: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
  relation: LinkRelation,
  at: Count,
})
export type Link = typeof Link.Type

/**
 * A lease: the holder owns the item until `until`; nobody else can claim or start it before then. `id` names the one
 * claim that took it, so two claims taken in the same millisecond stay apart: a start of several items writes its own id
 * on each, and the host it reserved counts them as the one attempt they are. A claim written before the field existed
 * has none.
 */
const Claim = Schema.Struct({ id: Schema.optionalKey(Schema.NonEmptyString), holder: Principal, at: Count, until: Count })

/** The tracker issue an item mirrors. `state` and `version` are what the last sync saw, so a change on either side is detectable. */
export const ExternalRef = Schema.Struct({
  source: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  url: Schema.String,
  state: Schema.Literals(['open', 'closed', 'missing']),
  version: Schema.String,
  syncedAt: Count,
})
export type ExternalRef = typeof ExternalRef.Type

const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Body = Schema.String.check(Schema.isMaxLength(20_000))
const Tag = Schema.String.check(
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}._/-]{0,39}$/u, { message: 'a tag is a word of letters, digits, ".", "_", "/" or "-"' }),
)
const Tags = Schema.Array(Tag).check(Schema.isMaxLength(20))
/** Points, as Linear counts them (any of its scales: 1–5, 1/2/3/5/8, 1/2/4/8/16…); the board sums them per group. */
const Estimate = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
/** A calendar day, never a timestamp: a due date has no time zone. */
const DueDay = Schema.String.check(Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u, { message: 'a due day is YYYY-MM-DD' }))

/** A project's folder on the machine that records the threads, as `projects.list` names it. */
const ProjectPath = Schema.NonEmptyString.check(Schema.isMaxLength(500))

export const Item = Schema.Struct({
  id: ItemId,
  title: Title,
  body: Body,
  status: ColumnId,
  priority: Priority,
  tags: Tags,
  assignee: Schema.NullOr(Principal),
  parent: Schema.NullOr(ItemId),
  /**
   * The project the item belongs to: a known project's path (`projects.list`), null for none. `backlog.start` runs the
   * item in it unless the caller names another; absent on an item written before the field existed, so it is decoded null.
   */
  project: Schema.NullOr(ProjectPath).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  attention: Attention,
  attentionNote: Schema.NullOr(Schema.String),
  links: Schema.Array(Link),
  claim: Schema.NullOr(Claim),
  external: Schema.NullOr(ExternalRef),
  /** Spend cap for a run started on this item, in micro-dollars; set as a thread budget when budgets is loaded. */
  budgetMicros: Schema.NullOr(Count),
  estimate: Schema.NullOr(Estimate).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  dueOn: Schema.NullOr(DueDay).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The shared manual order (Linear's "Manual" ordering): lower first; `backlog.reorder` writes it. */
  rank: Schema.Finite.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  /** +1 on every applied write; pass it back as `expectedRevision` to refuse a write over a change you did not see. */
  revision: Count,
  createdBy: Principal,
  createdAt: Count,
  updatedAt: Count,
})
export type Item = typeof Item.Type

const ImageUri = Schema.String.check(Schema.isPattern(/^artifact:sha256:[a-f0-9]{64}$/u))
export const Comment = Schema.Struct({
  image: Schema.optionalKey(ImageUri),
  id: Schema.String,
  item: ItemId,
  author: Principal,
  body: Schema.String,
  at: Count,
  /** The tracker comment it mirrors (imported, or pushed by a sync); null for a comment no tracker has yet. */
  externalId: Schema.NullOr(Schema.String),
})
export type Comment = typeof Comment.Type

export const ActivityKind = Schema.Literals([
  'created',
  'updated',
  'moved',
  'claimed',
  /** The same holder's lease, made longer: it says nothing about who took the claim. */
  'renewed',
  'released',
  'started',
  'review',
  'linked',
  'attention',
  'synced',
  'commented',
])
export type ActivityKind = typeof ActivityKind.Type

/**
 * One field one write changed, as the one string a row prints and a restore reads back (`null`: unset). `field` is free
 * text so a row written by a later build still decodes; the fields that get a version are `plugins/backlog/src/changes.ts`.
 */
export const FieldChange = Schema.Struct({
  field: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  /**
   * Set when a value is too long to travel with every read of the item (`ItemVersions.inlineLimit`): `before`/`after` are
   * then null and these are how many characters each side holds. `backlog.version` reads the text itself.
   */
  long: Schema.optionalKey(
    Schema.Struct({
      before: Schema.NullOr(Count),
      after: Schema.NullOr(Count),
    }),
  ),
})
export type FieldChange = typeof FieldChange.Type

export const Activity = Schema.Struct({
  id: Schema.String,
  item: ItemId,
  at: Count,
  actor: Principal,
  kind: ActivityKind,
  text: Schema.String,
  /**
   * What this write changed, field by field, old and new: the item's earlier versions are its activity rows that carry
   * one. Empty for a creation (an item is no one's earlier version) and for a write that changed no tracked field.
   */
  changes: Schema.Array(FieldChange).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /**
   * The person the actor acted for, when the write was attributed (`backlog.done`): the activity names the real actor,
   * the person accountable for it, and why. Absent on a direct write, where the actor is the person.
   */
  onBehalfOf: Schema.optionalKey(Schema.NullOr(Principal)),
  /** Why the write was attributed, in the writer's words (`verified task b:<id>`). */
  reason: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))),
})
export type Activity = typeof Activity.Type

/** How an item's page lays out its earlier versions: `reader` beside the list, `inline` under the pressed row. */
export const HistoryLayout = Schema.Literals(['reader', 'inline'])
export type HistoryLayout = typeof HistoryLayout.Type

/** What an attempt's thread had spent in all, from `usage.report`, when the run reached review or ended. */
export const Receipt = Schema.Struct({
  item: ItemId,
  runId: Schema.String,
  threadId: Schema.String,
  calls: Count,
  inputTokens: Count,
  outputTokens: Count,
  costMicros: Count,
  at: Count,
})
export type Receipt = typeof Receipt.Type

export const ItemDetail = Schema.Struct({
  item: Item,
  comments: Schema.Array(Comment),
  activity: Schema.Array(Activity),
  receipts: Schema.Array(Receipt),
  /** The newest receipt of each thread, added up. */
  spent: Schema.Struct({ calls: Count, tokens: Count, costMicros: Count }),
  children: Schema.Array(ItemId),
  /**
   * The tracker the item is mirrored from, when it is: what its page names (`kind` is the word a person knows, `id` the
   * configured source) and whether a status that crosses the tracker's own state is sent there at the next sync. Never
   * the source's token.
   */
  tracker: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      push: Schema.Boolean,
    }),
  ),
})
export type ItemDetail = typeof ItemDetail.Type

export const Board = Schema.Struct({
  columns: Schema.Array(Column),
  items: Schema.Array(Item),
  /** True when `limit` left items out; absent when the answer holds every item asked for. */
  more: Schema.optionalKey(Schema.Boolean),
})
export type Board = typeof Board.Type

/** Why an item is not ready; an empty list means ready. */
export const ReadinessReason = Schema.Union([
  Schema.TaggedStruct('Closed', { status: ColumnId }),
  Schema.TaggedStruct('InProgress', { status: ColumnId }),
  Schema.TaggedStruct('Claimed', { holder: Principal, until: Count }),
  Schema.TaggedStruct('BlockedBy', { item: ItemId, status: ColumnId }),
  Schema.TaggedStruct('OpenChildren', { items: Schema.Array(ItemId) }),
])
export type ReadinessReason = typeof ReadinessReason.Type

export const Readiness = Schema.Struct({
  id: ItemId,
  title: Title,
  status: ColumnId,
  priority: Priority,
  ready: Schema.Boolean,
  reasons: Schema.Array(ReadinessReason),
  dependsOn: Schema.Array(ItemId),
  children: Schema.Array(ItemId),
})
export type Readiness = typeof Readiness.Type

// ── Errors ────────────────────────────────────────────────────────────────────────────────────────────────

export class ItemNotFound extends Schema.TaggedError<ItemNotFound>()('ItemNotFound', { id: Schema.String, hint: Schema.String }) {}

export class ItemInvalid extends Schema.TaggedError<ItemInvalid>()('ItemInvalid', { message: Schema.String, hint: Schema.String }) {}

/** Another participant holds the item. Paperclip's rule: do not retry, pick other work. */
export class ClaimConflict extends Schema.TaggedError<ClaimConflict>()('ClaimConflict', {
  id: ItemId,
  holder: Principal,
  until: Count,
  hint: Schema.String,
}) {}

export class RevisionConflict extends Schema.TaggedError<RevisionConflict>()('RevisionConflict', {
  id: ItemId,
  expected: Count,
  actual: Count,
  hint: Schema.String,
}) {}

/** A move the lifecycle refuses: an agent marking work done without an accepted review, a start on finished work. */
export class TransitionRefused extends Schema.TaggedError<TransitionRefused>()('TransitionRefused', {
  id: ItemId,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class BacklogFailure extends Schema.TaggedError<BacklogFailure>()('BacklogFailure', { message: Schema.String, hint: Schema.String }) {}

/** Another backlog's database could not be read: missing file, missing tables or not a backlog database. */
export class BacklogImportFailure extends Schema.TaggedError<BacklogImportFailure>()('BacklogImportFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class TrackerFailure extends Schema.TaggedError<TrackerFailure>()('TrackerFailure', {
  source: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const ReadError = Schema.Union([ItemNotFound, BacklogFailure])
const WriteError = Schema.Union([ItemNotFound, ItemInvalid, RevisionConflict, TransitionRefused, BacklogFailure])

// ── Items ─────────────────────────────────────────────────────────────────────────────────────────────────

export const backlogList = defineOperation({
  id: 'backlog.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'The board: configured columns and the items, highest priority then most recently updated first. Filters: `status` (column ids), `tag`, `assignee` (participant id), `attention` (true: only items asking for a person), `ready` (true: open items nobody claims, whose blockers — `depends-on` links, and `blocks` links other items hold on them — are all done, and whose children are all closed; backlog.ready says why an item is not), `search` (ref, title and body, case-insensitive: `b:k3f9` or `k3f9` finds that item), `thread` (items that link that thread). `more` says the limit (1000 when omitted) left items out. Read-only.',
  input: Schema.Struct({
    status: Schema.optionalKey(Schema.Array(ColumnId)),
    tag: Schema.optionalKey(Tag),
    assignee: Schema.optionalKey(Schema.String),
    attention: Schema.optionalKey(Schema.Boolean),
    ready: Schema.optionalKey(Schema.Boolean),
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Only the items that link this thread (an attempt, a mention).' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
  output: Board,
  error: BacklogFailure,
})

export const backlogGet = defineOperation({
  id: 'backlog.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'One item (`b:<id>` or the bare id) with its comments, activity, receipts (what the thread had spent when each attempt ended), `spent` (each thread counted once) and children. Read-only.',
  input: Schema.Struct({ id: Schema.String }),
  output: ItemDetail,
  error: ReadError,
})

export const backlogReady = defineOperation({
  id: 'backlog.ready',
  kind: 'query',
  description:
    'Readiness: for one item (`id`) or every open item, whether an agent can start it now and, if not, why (closed, in progress, claimed, blocked by an open item, open children). Ready items first, by priority. Read-only.',
  input: Schema.Struct({ id: Schema.optionalKey(Schema.String), limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))) }),
  output: Schema.Array(Readiness),
  error: ReadError,
})

export const backlogSplit = defineOperation({
  id: 'backlog.split',
  kind: 'mutation',
  description: `Decompose an item into child items (parent link set). ${userAsked} Children default to the parent's priority and tags and land in the todo column; \`sequential: true\` makes each child depend on the previous one. When every child is closed and one is done, the parent moves to review (config \`parentWhenChildrenDone\`). A parent with open children is not ready.`,
  input: Schema.Struct({
    id: Schema.String,
    children: Schema.Array(
      Schema.Struct({
        title: Title,
        body: Schema.optionalKey(Body),
        priority: Schema.optionalKey(Priority),
        tags: Schema.optionalKey(Tags),
        budgetMicros: Schema.optionalKey(Count),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    sequential: Schema.optionalKey(Schema.Boolean),
    expectedRevision: Schema.optionalKey(Count),
  }),
  output: Schema.Struct({ parent: Item, children: Schema.Array(Item) }),
  error: WriteError,
})

export const backlogCreate = defineOperation({
  id: 'backlog.create',
  kind: 'mutation',
  exposure: ['default'],
  description: `Add an item. ${userAsked} It lands in the first column (or \`status\`), created by the caller; \`b:<id>\` references in the body become item links.`,
  input: Schema.Struct({
    title: Title,
    body: Schema.optionalKey(Body),
    status: Schema.optionalKey(ColumnId),
    priority: Schema.optionalKey(Priority),
    tags: Schema.optionalKey(Tags),
    assignee: Schema.optionalKey(Principal),
    parent: Schema.optionalKey(Schema.String),
    project: Schema.optionalKey(ProjectPath).annotate({
      description:
        'The project the item belongs to: a folder `projects.list` knows, such as `/work/app`, and `backlog.start` runs it there unless the caller names another. A folder it does not know is refused, naming the command that adds it.',
    }),
    budgetMicros: Schema.optionalKey(Count),
    estimate: Schema.optionalKey(Estimate),
    dueOn: Schema.optionalKey(DueDay),
  }),
  output: Item,
  error: WriteError,
})

export const backlogUpdate = defineOperation({
  id: 'backlog.update',
  kind: 'mutation',
  exposure: ['default'],
  description: `Edit an item's fields; omitted fields stay. ${userAsked} \`null\` clears assignee, parent, attention note, budget, estimate or due day; \`addLinks\` / \`removeLinks\` edit links by type and target. With \`expectedRevision\` a write over a change you did not see is refused.`,
  input: Schema.Struct({
    id: Schema.String,
    title: Schema.optionalKey(Title),
    body: Schema.optionalKey(Body),
    priority: Schema.optionalKey(Priority),
    tags: Schema.optionalKey(Tags),
    assignee: Schema.optionalKey(Schema.NullOr(Principal)),
    parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    project: Schema.optionalKey(Schema.NullOr(ProjectPath)).annotate({
      description: 'The project the item belongs to, or `null` to clear it; a folder `projects.list` does not know is refused.',
    }),
    attention: Schema.optionalKey(Attention),
    attentionNote: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))),
    budgetMicros: Schema.optionalKey(Schema.NullOr(Count)),
    estimate: Schema.optionalKey(Schema.NullOr(Estimate)).annotate({ description: 'Points; null clears.' }),
    dueOn: Schema.optionalKey(Schema.NullOr(DueDay)).annotate({ description: 'Due day as YYYY-MM-DD; null clears.' }),
    addLinks: Schema.optionalKey(Schema.Array(Schema.Struct({ type: LinkType, target: Schema.NonEmptyString, relation: Schema.optionalKey(LinkRelation) }))),
    removeLinks: Schema.optionalKey(Schema.Array(Schema.Struct({ type: LinkType, target: Schema.NonEmptyString }))),
    expectedRevision: Schema.optionalKey(Count),
  }),
  output: Item,
  error: WriteError,
})

export const backlogMove = defineOperation({
  id: 'backlog.move',
  kind: 'mutation',
  exposure: ['default'],
  description: `Move an item to a column. ${userAsked} Only a person may move an item to a done column unless its last review was accepted; an item whose review is still pending moves to done only with \`acceptReview: true\`, which accepts that review (the accept then moves it, after integration when the board's doneWhen is integrated). Moving to a done or dropped column releases its claim and clears a tracker attention.`,
  input: Schema.Struct({
    id: Schema.String,
    status: ColumnId,
    expectedRevision: Schema.optionalKey(Count),
    acceptReview: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Moving to done while the item has a pending review: accept that review (reviews.accept, people only) instead of refusing.',
    }),
  }),
  output: Item,
  error: WriteError,
})

/**
 * An earlier value of one field, reverted: a new edit, never a rewrite of the history (golden rule 17). It runs through
 * `backlog.update` or `backlog.move`, so it has exactly those rights — an agent still cannot put an item back to done —
 * and it records a version of its own. Any version of the field may be picked, not only the newest: the value it held
 * before is written over whatever the field reads now, checked against the item's revision. The text of an item mirrored
 * from GitHub or Linear changes here only; a column that crosses the tracker's own state is what the next sync sends,
 * and `pushes` says so in words.
 */
export const backlogRestore = defineOperation({
  id: 'backlog.restore',
  kind: 'mutation',
  exposure: ['default'],
  description: `Revert one field of an item to what one of its earlier versions held, as a new edit. ${userAsked} \`change\` is the activity entry's id from backlog.get (the rows that carry \`changes\`) and \`field\` the field of that entry to revert; any row of the field may be picked, not only the newest. Previews unless \`apply: true\`, and moves a column through backlog.move with its rules (an agent cannot restore an item to done). Text changes stay here for an item mirrored from GitHub or Linear; \`pushes\` names the column the next sync sends to the tracker when the restore crosses its own state.`,
  input: Schema.Struct({
    id: Schema.String,
    change: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)).annotate({
      description: 'The activity entry whose change to undo: its `id` in backlog.get.',
    }),
    field: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32)).annotate({
      description:
        'Which changed field of that entry to revert (`title`, `body`, `status`, `priority`, `tags`, `assignee`, `parent`, `project`, `estimate`, `dueOn`).',
    }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the earlier value back; without it, nothing changes.' })),
  }),
  output: Schema.Struct({
    applied: Schema.Boolean,
    field: Schema.String,
    /** What the field reads now, and what restoring it writes. */
    from: Schema.NullOr(Schema.String),
    to: Schema.NullOr(Schema.String),
    item: Item,
    /**
     * What the next sync sends to the tracker because of this restore, in one sentence (`reopens NOTRE-142 on linear`),
     * or null: only a column that crosses the tracker's own state is sent, and only where the source pushes.
     */
    pushes: Schema.NullOr(Schema.String),
  }),
  error: WriteError,
})

/**
 * The whole text of one change (`plans/work/backlog-versions.md`, review of ask00043): `backlog.get` leaves a value over
 * `ItemVersions.inlineLimit` out and names its size, so fifty description edits cost a page a few kilobytes instead of a
 * megabyte. The item's page reads the text here when a person asks to see it, before restoring it.
 */
export const backlogVersion = defineOperation({
  id: 'backlog.version',
  kind: 'query',
  exposure: ['default'],
  description: `The whole earlier and later text of one field of one activity entry, for a text too long to travel with every read of the item: backlog.get names the change and how many characters it holds. Read-only.`,
  input: Schema.Struct({
    id: ItemId,
    change: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)).annotate({ description: 'The activity entry, as backlog.get lists it.' }),
    field: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(32)).annotate({ description: 'The changed field of that entry to read.' }),
  }),
  output: Schema.Struct({
    field: Schema.String,
    /** What the field held before that write, and what it held after it; null when it was unset. */
    before: Schema.NullOr(Schema.String),
    after: Schema.NullOr(Schema.String),
  }),
  error: ReadError,
})

export const backlogCapture = defineOperation({
  id: 'backlog.capture',
  kind: 'mutation',
  exposure: ['default'],
  description: `Capture a brain dump as inbox items. ${userAsked} A list (every line starting with -, *, 1. or [ ]) is one item per entry; any other text is one item, its first line the title. In each title \`bug:\`, \`idea:\`, \`note:\`, \`question:\`, \`task:\` set a kind tag, \`!1\`–\`!4\` the priority (urgent to low) and \`#tag\` a tag; \`b:<id>\` links an item. With the board's \`triage\` setting on, the new items are triaged right away.`,
  input: Schema.Struct({
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(20_000)),
    status: Schema.optionalKey(ColumnId).annotate({ description: 'The column the items land in; default the first column (the inbox).' }),
    project: Schema.optionalKey(ProjectPath).annotate({
      description: 'The project every captured item belongs to: a folder `projects.list` knows. The board’s composer sends the project its picker shows.',
    }),
  }),
  output: Schema.Array(Item),
  error: WriteError,
})

export const TitleSuggestion = Schema.Struct({
  title: Title,
  /** The model that answered, after any fallback along the routes. */
  model: Schema.String,
  /** What the call spent, in micro-dollars. */
  costMicros: Count,
})
export type TitleSuggestion = typeof TitleSuggestion.Type

export const backlogSuggestTitle = defineOperation({
  id: 'backlog.suggestTitle',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Suggests a short title for an item from its title and body; it renames nothing. Asks the routes the board's `titleRoutes` setting names (a model, and the account that pays for it or any), in order, and refuses when none is configured. Spends a model call: runs only when the person asked, or when the backlog titles an item it just captured.",
  input: Schema.Struct({ id: Schema.String }),
  output: TitleSuggestion,
  error: ReadError,
})

export const backlogTitling = defineOperation({
  id: 'backlog.titling',
  kind: 'query',
  exposure: ['ui'],
  description: "Whether backlog.suggestTitle can answer: true once the board's `titleRoutes` setting names a model. Names no model or account. Read-only.",
  input: Schema.Struct({}),
  output: Schema.Struct({ configured: Schema.Boolean }),
})

const TriageOutcome = Schema.Literals(['accepted', 'kept', 'duplicate', 'skipped'])

export const TriageEntry = Schema.Struct({ id: ItemId, outcome: TriageOutcome, reason: Schema.String })
export type TriageEntry = typeof TriageEntry.Type

export const backlogTriage = defineOperation({
  id: 'backlog.triage',
  kind: 'mutation',
  exposure: ['default'],
  description: `Triage inbox items, Linear's way. ${userAsked} A suspected duplicate (an open item with the same title) is linked and flagged needs-input, never closed; a prioritised bug or task moves to the todo column; anything else stays in the inbox. With the board's \`triage\` setting on \`decide\`, the judge (decide.ask) is asked whether a kept item is actionable work and accepts it when it is. Items outside the inbox are skipped. Default: every inbox item. \`mode: preview\` answers what the rules would do and writes nothing (the board's inline suggestions); \`mode: dismiss\` turns those suggestions down, recorded on the item, until the item changes again.`,
  input: Schema.Struct({
    ids: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(200))),
    mode: Schema.optionalKey(Schema.Literals(['apply', 'preview', 'dismiss'])).annotate({
      description:
        'apply (default) makes the moves and flags; preview only reports them, by the rules alone, so it spends nothing; dismiss records that the person turned the suggestion down.',
    }),
  }),
  output: Schema.Array(TriageEntry),
  error: WriteError,
})

export const backlogReorder = defineOperation({
  id: 'backlog.reorder',
  kind: 'mutation',
  exposure: ['default'],
  description: `Change the board's shared manual order (Linear's "Manual" ordering): the items in \`ids\` move, in that order, right after \`after\` (null: to the top). ${userAsked} Status and every other field stay; returns every item whose rank changed.`,
  input: Schema.Struct({
    ids: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    after: Schema.NullOr(Schema.String).annotate({ description: 'The item the moved ones follow; null puts them first.' }),
  }),
  output: Schema.Array(Item),
  error: WriteError,
})

/**
 * The attributed branch of the done rule: a plugin that verified the work moves the item to a done column for the person
 * accountable for it. The activity records the caller as `actor`, that person as `onBehalfOf`, and the reason, while the
 * "only a person marks done" rule still holds through `onBehalfOf`. Internal: not exposed as an agent tool, an MCP tool,
 * a `notre` command or a palette action; task-collab calls it through the kernel.
 */
export const backlogDone = defineOperation({
  id: 'backlog.done',
  kind: 'mutation',
  description: `Move an item to a done column on behalf of the person accountable for it, recording the caller as the actor plus \`onBehalfOf\` and the reason. Internal: a plugin that verified the work calls it (task-collab); people use backlog.move. Runs only when the person asked.`,
  input: Schema.Struct({
    id: Schema.String,
    status: ColumnId,
    /** The person the done is attributed to: the done rule asks for a person, through this field. */
    onBehalfOf: Principal,
    /** Why this item is done, in the caller's words (`verified task b:<id>`). */
    reason: Schema.NonEmptyString.check(Schema.isMaxLength(500)),
    expectedRevision: Schema.optionalKey(Count),
  }),
  output: Item,
  error: WriteError,
})

export const backlogComment = defineOperation({
  id: 'backlog.comment',
  kind: 'mutation',
  exposure: ['default'],
  description: `Add a comment to an item as the caller. ${userAsked} Include text or an image artifact URI or both. Sync sends only text to the tracker.`,
  input: Schema.Struct({ id: Schema.String, body: Schema.String.check(Schema.isMaxLength(20_000)), image: Schema.optionalKey(ImageUri) }),
  output: Comment,
  error: WriteError,
})

export const backlogRemove = defineOperation({
  id: 'backlog.remove',
  ownerOnly: true,
  kind: 'mutation',
  description: `Preview items or permanently delete them with their comments, activity and receipts when confirm is true. ${userAsked} Tracker issues stay unchanged.`,
  input: Schema.Struct({ ids: Schema.NonEmptyArray(Schema.String), confirm: Schema.optionalKey(Schema.Literal(true)) }),
  output: Schema.Struct({
    results: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.Literals(['preview', 'removed', 'failed']), message: Schema.String })),
  }),
  error: WriteError,
})

// ── Claims and runs ───────────────────────────────────────────────────────────────────────────────────────

export const backlogClaim = defineOperation({
  id: 'backlog.claim',
  kind: 'mutation',
  exposure: ['default'],
  description: `Take an item for \`holder\` (default: the caller) for \`leaseMinutes\` (default from config). ${userAsked} The same holder renews its lease; anyone else gets ClaimConflict until the lease ends: do not retry, pick other work (backlog.list ready: true).`,
  input: Schema.Struct({
    id: Schema.String,
    holder: Schema.optionalKey(Principal),
    leaseMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }))),
  }),
  output: Item,
  error: Schema.Union([ClaimConflict, ...WriteError.members]),
})

export const backlogRelease = defineOperation({
  id: 'backlog.release',
  kind: 'mutation',
  exposure: ['default'],
  description: `Give up a claim. ${userAsked} Only its holder, who took it (a start is held by the agent it runs) or a person can release it.`,
  input: Schema.Struct({ id: Schema.String }),
  output: Item,
  error: Schema.Union([ClaimConflict, ...WriteError.members]),
})

/**
 * The executor a start names: the fleet worker whose CLI profile holds the account, the account itself, and the model
 * that profile runs. A bound start never picks another account and never lands on another worker.
 */
const ExecutionBinding = Schema.Struct({
  /** The fleet worker whose CLI profile holds `account`; the host whose `slots` bucket this attempt reserves. */
  workerId: Schema.NonEmptyString,
  /** The exact account the turn runs as, as the account plugin names it; never a profile path or a credential. */
  account: Schema.NonEmptyString,
  model: Schema.optionalKey(Schema.NonEmptyString),
})

export const StartResult = Schema.Struct({
  openThreadOnStart: Schema.optionalKey(Schema.Boolean),
  item: Item,
  threadId: Schema.String,
  runId: Schema.String,
  /** The JJ workspace directory the attempt works in; null without workspace or a project. */
  workspace: Schema.NullOr(Schema.String),
  /** Where the attempt's review came from: always on for item runs unless config sets `reviewMode: off`. */
  reviewMode: Schema.String,
})
export type StartResult = typeof StartResult.Type

/**
 * What a start runs on, once the caller has chosen: the agent, the route or model, the project, the workspace and what it
 * counts against. `backlog.start` and `backlog.startSelection` take the same fields, so a batch start asks one question of
 * the person and is one declaration for the CLI, agents and the page.
 */
const startChoices = {
  agent: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.optionalKey(Schema.NonEmptyString),
  route: Schema.optionalKey(StartRoute).annotate({
    description:
      'The model, the account that pays (`null`: the best usable one) and the reasoning effort the attempt runs on, as the model picker picks them. Exclusive with `model` and `execution`.',
  }),
  /** Absolute path of the project's JJ repository; the attempt gets its own workspace there. */
  project: Schema.optionalKey(Schema.NonEmptyString),
  /** `false` keeps the attempt in the project directory even with workspace loaded. Default true. */
  workspace: Schema.optionalKey(Schema.Boolean),
  base: Schema.optionalKey(Schema.NonEmptyString),
  /** Added under the item text. */
  instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))),
  host: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      'The machine this attempt counts against in the per-machine slots (config `slots`); local by default. It does not move the turn: the agent’s account decides where it runs.',
  }),
  /**
   * A named executor: the worker whose CLI profile holds `account`, and that account. Exclusive with `host` and
   * `model`, which carry no binding.
   */
  execution: Schema.optionalKey(ExecutionBinding).annotate({
    description:
      'Run the attempt as one named account on the worker that holds it (`{ workerId, account, model }`). The worker’s slots bucket is reserved before the thread exists, the turn leases exactly that account, and it never falls back to another account, another worker or the CLI’s ambient sign-in. Exclusive with `host` and `model`.',
  }),
  ignoreReadiness: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Start even when the item has open blockers or open children. Default false: such a start is refused with the blockers.',
  }),
} as const

export const backlogStart = defineOperation({
  id: 'backlog.start',
  kind: 'mutation',
  exposure: ['default'],
  description: `Start work on an item: claim it for the agent, create a thread (and a JJ workspace when \`project\` is given and workspace is loaded), post the item as the prompt (the project's WORKFLOW.md body is the template when present), run the agent, and move the item to the doing column. ${userAsked} Spends model tokens. The run ends in review; accepting the review moves the item to done. Refused while the item is blocked or has open children (backlog.ready says why) unless \`ignoreReadiness: true\`. A start that is not an agent's own names what runs (\`agent\`, \`model\`, \`route\` or \`execution\`): one naming none is refused, never run on a default. The attempt's project is \`project\` when given, else the item's own, else the caller's project scope. A thread that starts several items (\`alsoIds\`) carries the sum of the budgets they name, and holds one slot, not one per item; their projects have to agree, or \`project\` names the one that thread runs in.`,
  input: Schema.Struct({
    id: Schema.String,
    /**
     * The other items this one thread also starts: the first message names every item with its reference and title, every
     * item is claimed and linked to the thread the way one is, and all of them or none start: every item is checked
     * before any claim is written, and a claim already taken is given back if a later write fails. The thread is capped
     * by the sum of the items' budgets (an item without one adds nothing), and it holds one slot, not one per item.
     * `backlog.startSelection` mode `one` is this list.
     */
    alsoIds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(50))),
    ...startChoices,
    wait: Schema.optionalKey(Schema.Boolean),
  }),
  output: StartResult,
  error: Schema.Union([ClaimConflict, TrackerFailure, ...WriteError.members]),
})

/** How a start from a selection makes its threads: one for each item, or one thread for all of them. */
const StartMode = Schema.Literals(['each', 'one'])
type StartMode = typeof StartMode.Type

/** One thread a selection started: its thread and run, and the items it works on. */
const StartedThread = Schema.Struct({ threadId: Schema.String, runId: Schema.String, items: Schema.Array(ItemId) })

export const StartSelection = Schema.Struct({
  mode: StartMode,
  /** One entry per thread this selection started: one for `one`, one per item for `each`. */
  threads: Schema.Array(StartedThread),
  /** The items that started, as the caller named them. */
  started: Schema.Array(ItemId),
  /** The items that did not start, and why: the refusal's own words, with what to do next. */
  failed: Schema.Array(Schema.Struct({ id: ItemId, message: Schema.String, hint: Schema.String })),
})
export type StartSelection = typeof StartSelection.Type

export const backlogStartSelection = defineOperation({
  id: 'backlog.startSelection',
  kind: 'mutation',
  exposure: ['default'],
  description: `Start several items at once from one choice of agent and route. ${userAsked} Spends model tokens. \`mode: each\` (the default) starts one thread for each item, each its own attempt: one that fails does not stop the others, and the answer names which failed and why. \`mode: one\` starts one thread for every item, whose first message names each one with its reference and title, and links every item to it the way a single start links its item: all of them start or none does, and items of different projects are refused unless \`project\` says which project that thread runs in. Every start is a \`backlog.start\`, so its rules hold: the claim, the readiness, the per-machine slots and what a start must name all apply per start.`,
  input: Schema.Struct({
    // An array, not `NonEmptyArray`: the CLI repeats `--ids b:a --ids b:b` for one, and a `NonEmptyArray` flag takes one value.
    ids: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    mode: Schema.optionalKey(StartMode).annotate({
      description: '`each` (default): one thread for each item. `one`: one thread for all of them, whose first message names every item.',
    }),
    ...startChoices,
  }),
  output: StartSelection,
  // Every start is a `backlog.start`, so the selection fails with what one start fails with.
  error: Schema.Union([ClaimConflict, TrackerFailure, ...WriteError.members]),
})

export const ReconcileFlag = Schema.Struct({ id: ItemId, reason: Schema.String })
export type ReconcileFlag = typeof ReconcileFlag.Type

export const SyncReport = Schema.Struct({
  source: Schema.String,
  imported: Schema.Array(ItemId),
  updated: Schema.Array(ItemId),
  pushed: Schema.Array(Schema.Struct({ id: ItemId, change: Schema.String })),
  /** Disagreements left for a person: closed or reopened on the tracker, deleted there, or edited on both sides. */
  flagged: Schema.Array(ReconcileFlag),
  /** Runs auto-started for issues this source picked up. */
  started: Schema.Array(Schema.Struct({ id: ItemId, runId: Schema.String })),
  /** Auto-start candidates not started, with why. */
  deferred: Schema.Array(ReconcileFlag),
  error: Schema.NullOr(Schema.String),
})
export type SyncReport = typeof SyncReport.Type

const ReconcileReport = Schema.Struct({
  /** Items whose run ended without a review (moved to review) or failed (flagged). */
  runs: Schema.Array(ReconcileFlag),
  /** Claims whose lease ended and whose run is not active. */
  expired: Schema.Array(ItemId),
  sources: Schema.Array(SyncReport),
})

export const backlogReconcile = defineOperation({
  id: 'backlog.reconcile',
  kind: 'mutation',
  exposure: ['default'],
  description: `Bring the board in line with reality: items whose run failed or ended without a review get attention, expired claims are released, and every configured tracker is synced (backlog.sync). ${userAsked} Never marks an item done.`,
  input: Schema.Struct({ sources: Schema.optionalKey(Schema.Boolean) }),
  output: ReconcileReport,
  error: BacklogFailure,
})

// ── Tracker sources ───────────────────────────────────────────────────────────────────────────────────────

/**
 * One tracker. `kind` selects the `backlog.tracker.*` implementation (built in: `github` through the `gh` CLI, `linear`
 * through its GraphQL API); a plugin adds another kind with an impl matched on it.
 */
export const TrackerSource = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)),
  kind: Schema.NonEmptyString,
  /** github: `owner/repo`. */
  repo: Schema.optionalKey(Schema.NonEmptyString),
  /** linear: the team key (`ENG`). */
  team: Schema.optionalKey(Schema.NonEmptyString),
  /** `secret:ALIAS` of the API token (linear). github uses the `gh` login. */
  token: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^secret:[A-Za-z0-9_.-]+$/u)).annotate({ [settingKindKey]: 'secret' })),
  /** Executable for CLI trackers (`gh`); an absolute path avoids PATH lookups. */
  command: Schema.optionalKey(Schema.NonEmptyString),
  /** Arguments put before every call of `command` (a wrapper script, a profile flag). */
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  /** API endpoint override (linear: a self-hosted proxy, or a fake in tests). */
  endpoint: Schema.optionalKey(Schema.NonEmptyString),
  /** Only issues carrying every label. */
  labels: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Create items for open issues the board does not have. Default true. */
  importNew: Schema.optionalKey(Schema.Boolean),
  /** Send status (close/reopen) and comments to the tracker. Off unless `true`: other people may read what is sent there. */
  push: Schema.optionalKey(Schema.Boolean),
  /** Start an isolated run for a ready issue that carries `label`, or whose comment by one of `authors` contains `mention`. Off unless set: it spends tokens on outside input. */
  autoStart: Schema.optionalKey(
    Schema.Struct({
      project: Schema.NonEmptyString,
      label: Schema.optionalKey(Schema.NonEmptyString),
      mention: Schema.optionalKey(Schema.Struct({ text: Schema.NonEmptyString, authors: Schema.NonEmptyArray(Schema.NonEmptyString) })),
      agent: Schema.optionalKey(Schema.NonEmptyString),
      model: Schema.optionalKey(ModelId),
      maxActive: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
      budgetMicros: Schema.optionalKey(Count),
    }),
  ),
})
export type TrackerSource = typeof TrackerSource.Type

const TrackerComment = Schema.Struct({ id: Schema.String, author: Schema.String, body: Schema.String, at: Count })

export const TrackerIssue = Schema.Struct({
  key: Schema.NonEmptyString,
  url: Schema.String,
  title: Schema.String,
  body: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  /** Why a closed issue closed, when the tracker says: `done`, or `canceled` (won't do), which is never done; null when open or unsaid. */
  resolution: Schema.NullOr(Schema.Literals(['done', 'canceled'])),
  labels: Schema.Array(Schema.String),
  /** Opaque change marker (GitHub `updatedAt`); a different value means the issue changed since the last sync. */
  version: Schema.String,
  comments: Schema.Array(TrackerComment),
  /** Tracker keys of the issues that block this one (Linear's `blocks` relation); empty when the tracker says none. */
  blockedBy: Schema.Array(Schema.String),
})
export type TrackerIssue = typeof TrackerIssue.Type

export const backlogTrackerFetch = defineOperation({
  id: 'backlog.tracker.fetch',
  kind: 'query',
  description:
    'Internal: the issues of one tracker source, open and closed, and whether that is all of them (`complete`): only a complete read may count an issue as gone. Implemented per source `kind`.',
  seam: true,
  input: Schema.Struct({
    source: TrackerSource,
    updatedSince: Schema.optionalKey(
      Schema.String.annotate({ description: 'Only issues changed at or after this ISO time (a pull cursor minus an overlap); such a read is never complete.' }),
    ),
  }),
  output: Schema.Struct({
    issues: Schema.Array(TrackerIssue),
    complete: Schema.Boolean,
    /** The tracker's immutable id of what the source names (Linear's team id): a sync binding is keyed on it, never on a key a person can rename. */
    scope: Schema.optionalKey(Schema.Struct({ id: Schema.String, key: Schema.String })),
  }),
  error: TrackerFailure,
  matchKey: input => input.source.kind,
})

export const TrackerChange = Schema.Union([
  Schema.TaggedStruct('Comment', { body: Schema.String }),
  Schema.TaggedStruct('SetState', { state: Schema.Literals(['open', 'closed']), comment: Schema.NullOr(Schema.String) }),
  /** A new issue under the caller's UUID (the push `key`): a create whose answer was lost is read back by it, never sent twice. */
  Schema.TaggedStruct('Create', { title: Schema.String, body: Schema.String, status: Schema.Literals(['open', 'done']) }),
  /** A field patch of an existing issue; only the fields given are written. */
  Schema.TaggedStruct('Update', {
    title: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.Literals(['open', 'done'])),
  }),
])
export type TrackerChange = typeof TrackerChange.Type

export const backlogTrackerPush = defineOperation({
  id: 'backlog.tracker.push',
  kind: 'mutation',
  description:
    'Internal: write one change to a tracker issue (comment, close, reopen, create under a caller UUID, field update). Implemented per source `kind`; called by backlog.sync and the workstream sync. Runs only when the person asked (a sync they started or scheduled).',
  seam: true,
  input: Schema.Struct({ source: TrackerSource, key: Schema.NonEmptyString, change: TrackerChange }),
  /** The tracker's id of a created comment; the issue as the tracker stored it after a create or an update. */
  output: Schema.Struct({ externalId: Schema.NullOr(Schema.String), issue: Schema.optionalKey(TrackerIssue) }),
  error: TrackerFailure,
  matchKey: input => input.source.kind,
})

export const backlogSync = defineOperation({
  id: 'backlog.sync',
  kind: 'mutation',
  asksAs: { does: 'sends changes to a tracker', onlyWith: ['push'] },
  exposure: ['default'],
  description: `Syncs the configured trackers (or one \`source\`): sends local closes, reopens and comments to a source with \`push: true\`, then imports new open issues, mirrors remote edits and comments, and flags (never applies) a remote close, reopen or deletion. ${userAsked}`,
  input: Schema.Struct({ source: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(SyncReport),
  error: Schema.Union([TrackerFailure, BacklogFailure]),
})

export const backlogSources = defineOperation({
  id: 'backlog.sources',
  kind: 'query',
  exposure: ['default'],
  description: 'The configured tracker sources and when each last synced. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ source: TrackerSource, lastSync: Schema.NullOr(Count), lastError: Schema.NullOr(Schema.String) })),
  error: BacklogFailure,
})

/**
 * `Subscribed` comes first, once the watch is listening: read the board after it and no change is missed. `Changed`:
 * re-read the item (or drop it when removed).
 */
export const BacklogChange = Schema.Union([
  Schema.TaggedStruct('Subscribed', {}),
  Schema.TaggedStruct('Changed', { id: ItemId, revision: Count, removed: Schema.Boolean }),
])
export type BacklogChange = typeof BacklogChange.Type

export const backlogWatch = defineOperation({
  id: 'backlog.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default'],
  description: 'Item changes from now on, for live boards. Read-only.',
  input: Schema.Struct({}),
  output: BacklogChange,
  error: BacklogFailure,
})

/** Where one reviewed dispatch tick's order stands: the receipt, the refusal, or the honest intent a person must resolve. */
export const DispatchState = Schema.Literals(['started', 'already-started', 'held', 'in-flight', 'idle'])
export type DispatchState = typeof DispatchState.Type

/** What `backlog.dispatchOrder` answers: the receipt of one tick, or the check that held it. */
export const DispatchReport = Schema.Struct({
  lane: Schema.String,
  digest: Schema.NullOr(Schema.String),
  orderKey: Schema.NullOr(Schema.String),
  itemId: Schema.NullOr(Schema.String),
  state: DispatchState,
  /** What a held or in-flight tick is waiting for, in the words of the check that stopped it. */
  reason: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  /** The attempt's own run, the receipt `backlog.start` answered. */
  attemptRunId: Schema.NullOr(Schema.String),
  /** The durable run this intent is journaled as; the same key on every tick for one lane/digest/order. */
  intentRunId: Schema.NullOr(Schema.String),
  /** Attempts this tick started: 0 or 1, never more, and 0 for a refusal or a reconciliation. */
  starts: Schema.Number,
})
export type DispatchReport = typeof DispatchReport.Type

export class DispatchFailure extends Schema.TaggedError<DispatchFailure>()('DispatchFailure', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Read the fleet and runs state (`notre fleet workers`, `notre runs list`), then retry the dispatch.')),
  ),
}) {}

export const backlogDispatchOrder = defineOperation({
  id: 'backlog.dispatchOrder',
  kind: 'mutation',
  description:
    'Dispatches at most one order of a named, owner-approved executor lane: validates the packet through the plans contract against the approved digest and base, checks the exact bound worker’s free disk, slots and drain state, then starts the order through `backlog.start` without a readiness bypass. Default starts the first ready order in packet order; `orderKey` uses the same checks for one order. The intent is journaled in a durable run keyed by lane, digest and order before the start, so a crash reconciles the item’s attempt link or parks for a person instead of starting twice. Runs only when the person asked, an approved lane, or the lane’s own timer.',
  input: Schema.Struct({
    lane: Schema.String.annotate({ description: 'The configured lane to dispatch from.' }),
    orderKey: Schema.optionalKey(Schema.String).annotate({
      description: 'Dispatch this exact packet order instead of the first ready one; the checks are identical.',
    }),
  }),
  output: DispatchReport,
  error: DispatchFailure,
})

/** What one import did to a source item: created here, already there, or (on a dry run) what it would do. */
const ImportedItemState = Schema.Literals(['created', 'existing', 'would-create'])

export const ImportedItem = Schema.Struct({
  /** The source's own item id (DSH's ULID). */
  sourceId: Schema.String,
  /** The source's short reference, or its legacy number when it has none. */
  ref: Schema.String,
  /** The item here; `null` on a dry run for an item that would be created. */
  item: Schema.NullOr(ItemId),
  state: ImportedItemState,
})
export type ImportedItem = typeof ImportedItem.Type

export const backlogImport = defineOperation({
  id: 'backlog.import',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Import items from another backlog database. `dsh` reads the DSH backlog database (default <DSH_HOME>/plugins/backlog/backlog.db, read only) and stores each selected item with its title, body, status, priority, tags, URL links and dates; a rerun imports only items never imported, and `dryRun` reports what it would create without writing. `ids` narrows to named source items (DSH item ids or short references). Runs only when the person asked.',
  input: Schema.Struct({
    source: Schema.Literals(['dsh']),
    path: Schema.optionalKey(Schema.String.annotate({ description: 'The backlog database to read; default <DSH_HOME>/plugins/backlog/backlog.db.' })),
    ids: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64))).annotate({
        description: 'Only these source items, by their item id or short reference; every non-deleted item when omitted.',
      }),
    ),
    dryRun: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Report what would be imported without writing anything.' })),
  }),
  output: Schema.Struct({
    source: Schema.String,
    path: Schema.String,
    dryRun: Schema.Boolean,
    /** Items in the source database (after `ids` narrowing). */
    offered: Count,
    imported: Count,
    skipped: Count,
    /** Named `ids` that matched no item in the source database. */
    missing: Schema.Array(Schema.String),
    items: Schema.Array(ImportedItem),
  }),
  error: Schema.Union([BacklogImportFailure, BacklogFailure]),
})

export const operations = [
  backlogList,
  backlogGet,
  backlogReady,
  backlogSplit,
  backlogCreate,
  backlogUpdate,
  backlogMove,
  backlogRestore,
  backlogVersion,
  backlogReorder,
  backlogCapture,
  backlogTriage,
  backlogDone,
  backlogComment,
  backlogRemove,
  backlogClaim,
  backlogRelease,
  backlogStart,
  backlogStartSelection,
  backlogReconcile,
  backlogSync,
  backlogSources,
  backlogWatch,
  backlogTrackerFetch,
  backlogTrackerPush,
  backlogDispatchOrder,
  backlogSuggestTitle,
  backlogTitling,
  backlogImport,
]
