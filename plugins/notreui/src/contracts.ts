import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * NOTREui's operations. The language and the renderer are pure (`./lang`, `./ui/*`); what needs the server is what
 * outlives a page: a card's state and lock per thread, the thread's shared `@` state, the cards a later message closed,
 * and the cards a person pinned.
 * `notreui.check` lets an agent validate a program before it answers with it, and `notreui.suggest` asks the judge which
 * components suit its data.
 */

const Json = Schema.Json
const Vars = Schema.Record(Schema.String, Json)

/** One scope's variables and the values each declaration started at (what `reset()` restores). */
export const ScopeState = Schema.Struct({ vars: Vars, initials: Vars })
export type ScopeState = typeof ScopeState.Type

const ThreadId = Schema.NonEmptyString.annotate({ description: 'The thread the card is drawn in.' })
/** `id:<Card id>` for a card that names `{id: "…"}`, else `hash:<sha-256 of the program, 16 hex>`. */
const CardKey = Schema.NonEmptyString.check(Schema.isMaxLength(200)).annotate({
  description: 'The card within the thread: `id:<the Card id>` when the program names one, else `hash:<16 hex of its program>`.',
})
const Source = Schema.String.check(Schema.isMaxLength(64_000)).annotate({ description: 'The NOTREui program, without its `<!--notreui` and `-->` lines.' })

export class NotreUiStorageFailure extends Schema.TaggedError<NotreUiStorageFailure>()('NotreUiStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class NotreUiNotFound extends Schema.TaggedError<NotreUiNotFound>()('NotreUiNotFound', {
  message: Schema.String,
  hint: Schema.String,
}) {}

// ---------------------------------------------------------------- check

export const CheckResult = Schema.Struct({
  /** A `root` that draws a catalog component, with no unknown name, no diagnostic and no problem. */
  ok: Schema.Boolean,
  cardId: Schema.NullOr(Schema.String),
  /** The catalog components the program draws, canonical names, in first-use order. */
  components: Schema.Array(Schema.String),
  /** Names outside the catalog (they draw nothing). */
  unknown: Schema.Array(Schema.String),
  diagnostics: Schema.Array(Schema.Struct({ line: Schema.Int, message: Schema.String })),
  /** Values a component would draw wrong: a figure that reads as no number (drawn as 0), data in no shape it reads (drawn as nothing). */
  problems: Schema.Array(Schema.String),
  /** What draws but not as written: a `theme` or hex colour the card ignores, a chart that runs out of inks. They do not make `ok` false. */
  warnings: Schema.Array(Schema.String),
})
export type CheckResult = typeof CheckResult.Type

export const notreuiCheck = defineOperation({
  id: 'notreui.check',
  kind: 'query',
  description:
    'Validate a NOTREui program (the body of a `<!--notreui … -->` comment) before answering with it: parses and evaluates it, and lists the components it draws, names outside the catalog, every line left out with why, values it would draw wrong (text where a chart needs a number), and warnings: the closest real name for a misspelt component, helper or name, and colours the card ignores. Read-only; spends nothing.',
  input: Schema.Struct({ source: Source }),
  output: CheckResult,
})

export const notreuiSuggest = defineOperation({
  id: 'notreui.suggest',
  kind: 'query',
  description:
    'Which NOTREui components suit some data, for an agent about to draw a card and unsure which to use. Describe the data in one sentence, with no private values: only that sentence goes to the installation’s judge (`decide.ask`: Jev or a cheap model), five small calls. Not for every answer. Names no component, and says why, when `notreui.componentAdvice` is off or no judge answers. Changes nothing.',
  input: Schema.Struct({
    data: Schema.NonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: 'The data in one sentence: `revenue per month over a year, for three regions`. No private values.',
    }),
  }),
  output: Schema.Struct({
    /** Canonical catalog names; empty when nothing is suggested. */
    components: Schema.Array(Schema.String),
    note: Schema.String.annotate({ description: 'How to read the answer, or why it names no component.' }),
  }),
})

// ---------------------------------------------------------------- card state

export const CardState = Schema.Struct({
  threadId: ThreadId,
  cardKey: CardKey,
  /** The card's `$` scope; empty for a card nobody touched. */
  card: ScopeState,
  /** The thread's shared `@` scope, the same for every card of the thread. */
  shared: ScopeState,
  /** Answered in `once` mode: every control is disabled until Change (or `reset()`) unlocks it. */
  locked: Schema.Boolean,
  /** The labels this card replied with, oldest first. */
  answered: Schema.Array(Schema.String),
  /** Bumped on every write; a write naming an older one is refused, so two pages never overwrite each other blindly. */
  revision: Schema.Int,
})
export type CardState = typeof CardState.Type

export class NotreUiConflict extends Schema.TaggedError<NotreUiConflict>()('NotreUiConflict', {
  message: Schema.String,
  hint: Schema.String,
  current: CardState,
}) {}

export const notreuiStateGet = defineOperation({
  id: 'notreui.state.get',
  kind: 'query',
  exposure: ['default'],
  description:
    "Read one NOTREui card's state in a thread: its `$` variables, the thread's shared `@` variables, whether it is locked and what it answered. Read-only.",
  input: Schema.Struct({ threadId: ThreadId, cardKey: CardKey }),
  output: CardState,
  error: NotreUiStorageFailure,
})

export const notreuiStatePut = defineOperation({
  id: 'notreui.state.put',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Write one NOTREui card's state after a person used it (a field, a pick, Change). Runs only from the card a person pressed. `expectedRevision` must be the revision read; otherwise nothing changes and the error carries the current state. Variables whose name the card marks secret (a password field) are never stored.",
  input: Schema.Struct({
    threadId: ThreadId,
    cardKey: CardKey,
    expectedRevision: Schema.Int,
    card: Schema.optionalKey(ScopeState),
    shared: Schema.optionalKey(ScopeState),
    locked: Schema.optionalKey(Schema.Boolean),
    answered: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  output: CardState,
  error: Schema.Union([NotreUiStorageFailure, NotreUiConflict]),
})

// ---------------------------------------------------------------- closed cards

/**
 * The `Extension` part kind a card's reply carries (`{ cardKey }`): a message the person sent by pressing a card, which
 * closes no card, unlike one they wrote themselves.
 */
export const replyPartKind = 'notreui.reply'

export const ClosedCards = Schema.Struct({
  threadId: ThreadId,
  /**
   * The cards a later message the person wrote closed, by card key, sorted. A closed card is read-only; one already
   * answered is listed too and keeps its answered strip instead of the Closed label.
   */
  closed: Schema.Array(CardKey),
})
export type ClosedCards = typeof ClosedCards.Type

export const notreuiClosedWatch = defineOperation({
  id: 'notreui.closed.watch',
  kind: 'subscription',
  exposure: ['default'],
  description:
    'The NOTREui cards of a thread that a later message the person wrote closed: the list now, then again each time a new message changes it. A message sent by pressing a card closes nothing. A closed card stays readable (Expand, Pin, Copy program) but takes no more answers. Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: ClosedCards,
  error: NotreUiNotFound,
})

// ---------------------------------------------------------------- saved (pinned) cards

export const SavedCard = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The program, so the card draws again anywhere; Copy program copies it as a `<!--notreui … -->` comment. */
  source: Source,
  /** The card's public `$` variables when it was pinned (secret ones are never saved). */
  vars: Vars,
  /** The thread it was pinned from; `null` for an imported program. */
  threadId: Schema.NullOr(Schema.String),
  /** Epoch milliseconds. */
  createdAt: Schema.Int,
})
export type SavedCard = typeof SavedCard.Type

export const notreuiSavedList = defineOperation({
  id: 'notreui.saved.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'List the NOTREui cards a person pinned or imported, newest first. `search` keeps those whose title or program holds it (case-insensitive). Read-only.',
  input: Schema.Struct({
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))).annotate({
      description: 'Keep the cards whose title or program holds this text.',
    }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
      description: 'The most cards to list, newest first.',
    }),
  }),
  output: Schema.Struct({ cards: Schema.Array(SavedCard) }),
  error: NotreUiStorageFailure,
})

export const notreuiSavedSave = defineOperation({
  id: 'notreui.saved.save',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Pin a NOTREui card (or import a program) into the saved cards. Runs only when the user asked. Saving the same program from the same thread again returns the existing card instead of a duplicate. A program that does not draw a catalog component is refused.',
  input: Schema.Struct({
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))).annotate({ description: 'The name shown in Saved cards.' }),
    source: Source,
    vars: Schema.optionalKey(Vars).annotate({ description: 'The card’s `$` values to save with it.' }),
    threadId: Schema.optionalKey(ThreadId),
  }),
  output: SavedCard,
  error: Schema.Union([NotreUiStorageFailure, NotreUiNotFound]),
})

export const notreuiSavedRemove = defineOperation({
  id: 'notreui.saved.remove',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Delete one saved NOTREui card. Runs only when the user asked. Irreversible: `confirm: true` is required.',
  input: Schema.Struct({
    id: Schema.String.annotate({ description: 'The saved card’s id, as `notreui.saved.list` gives it.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Required: a deleted card cannot be brought back.' }),
  }),
  output: Schema.Struct({ removed: Schema.String }),
  error: Schema.Union([NotreUiStorageFailure, NotreUiNotFound]),
})

export const operations = [
  notreuiCheck,
  notreuiSuggest,
  notreuiStateGet,
  notreuiStatePut,
  notreuiClosedWatch,
  notreuiSavedList,
  notreuiSavedSave,
  notreuiSavedRemove,
] as const
