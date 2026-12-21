import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * BetterUI's operations. The language and the renderer are pure (`./lang`, `./ui/*`); what needs the server is what
 * outlives a page: a card's state and lock per thread, the thread's shared `@` state, the cards a later message closed,
 * and the cards a person pinned.
 * `betterui.check` lets an agent validate a program before it answers with it.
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
const Source = Schema.String.check(Schema.isMaxLength(64_000)).annotate({ description: 'The BetterUI program, without its `<!--betterui` and `-->` lines.' })

export class BetterUiStorageFailure extends Schema.TaggedError<BetterUiStorageFailure>()('BetterUiStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class BetterUiNotFound extends Schema.TaggedError<BetterUiNotFound>()('BetterUiNotFound', {
  message: Schema.String,
  hint: Schema.String,
}) {}

// ---------------------------------------------------------------- check

export const CheckResult = Schema.Struct({
  /** No diagnostic and a `root` that draws a catalog component. */
  ok: Schema.Boolean,
  cardId: Schema.NullOr(Schema.String),
  /** The catalog components the program draws, canonical names, in first-use order. */
  components: Schema.Array(Schema.String),
  /** Names outside the catalog (they draw nothing). */
  unknown: Schema.Array(Schema.String),
  diagnostics: Schema.Array(Schema.Struct({ line: Schema.Int, message: Schema.String })),
})
export type CheckResult = typeof CheckResult.Type

export const betteruiCheck = defineOperation({
  id: 'betterui.check',
  kind: 'query',
  description:
    'Validate a BetterUI program (the body of a `<!--betterui … -->` comment) before answering with it: parses and evaluates it, and lists the components it draws, names outside the catalog and every line left out with why. Read-only; spends nothing.',
  input: Schema.Struct({ source: Source }),
  output: CheckResult,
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

export class BetterUiConflict extends Schema.TaggedError<BetterUiConflict>()('BetterUiConflict', {
  message: Schema.String,
  hint: Schema.String,
  current: CardState,
}) {}

export const betteruiStateGet = defineOperation({
  id: 'betterui.state.get',
  kind: 'query',
  exposure: ['default'],
  description:
    "Read one BetterUI card's state in a thread: its `$` variables, the thread's shared `@` variables, whether it is locked and what it answered. Read-only.",
  input: Schema.Struct({ threadId: ThreadId, cardKey: CardKey }),
  output: CardState,
  error: BetterUiStorageFailure,
})

export const betteruiStatePut = defineOperation({
  id: 'betterui.state.put',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Write one BetterUI card's state after a person used it (a field, a pick, Change). Runs only from the card a person pressed. `expectedRevision` must be the revision read; otherwise nothing changes and the error carries the current state. Variables whose name the card marks secret (a password field) are never stored.",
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
  error: Schema.Union([BetterUiStorageFailure, BetterUiConflict]),
})

// ---------------------------------------------------------------- closed cards

/**
 * The `Extension` part kind a card's reply carries (`{ cardKey }`): a message the person sent by pressing a card, which
 * closes no card, unlike one they wrote themselves.
 */
export const replyPartKind = 'betterui.reply'

export const ClosedCards = Schema.Struct({
  threadId: ThreadId,
  /**
   * The cards a later message the person wrote closed, by card key, sorted. A closed card is read-only; one already
   * answered is listed too and keeps its answered strip instead of the Closed label.
   */
  closed: Schema.Array(CardKey),
})
export type ClosedCards = typeof ClosedCards.Type

export const betteruiClosedWatch = defineOperation({
  id: 'betterui.closed.watch',
  kind: 'subscription',
  exposure: ['default'],
  description:
    "The BetterUI cards of a thread that a later message the person wrote closed: the list now, then again each time a new message changes it. A message sent by pressing a card closes nothing. A closed card stays readable (Expand, Pin, Copy program) but takes no more answers. Read-only.",
  input: Schema.Struct({ threadId: ThreadId }),
  output: ClosedCards,
  error: BetterUiNotFound,
})

// ---------------------------------------------------------------- saved (pinned) cards

export const SavedCard = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The program, so the card draws again anywhere; Copy program copies it as a `<!--betterui … -->` comment. */
  source: Source,
  /** The card's public `$` variables when it was pinned (secret ones are never saved). */
  vars: Vars,
  /** The thread it was pinned from; `null` for an imported program. */
  threadId: Schema.NullOr(Schema.String),
  /** Epoch milliseconds. */
  createdAt: Schema.Int,
})
export type SavedCard = typeof SavedCard.Type

export const betteruiSavedList = defineOperation({
  id: 'betterui.saved.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'List the BetterUI cards a person pinned or imported, newest first. `search` keeps those whose title or program holds it (case-insensitive). Read-only.',
  input: Schema.Struct({
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Struct({ cards: Schema.Array(SavedCard) }),
  error: BetterUiStorageFailure,
})

export const betteruiSavedSave = defineOperation({
  id: 'betterui.saved.save',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Pin a BetterUI card (or import a program) into the saved cards. Runs only when the user asked. Saving the same program from the same thread again returns the existing card instead of a duplicate. A program that does not draw a catalog component is refused.',
  input: Schema.Struct({
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    source: Source,
    vars: Schema.optionalKey(Vars),
    threadId: Schema.optionalKey(ThreadId),
  }),
  output: SavedCard,
  error: Schema.Union([BetterUiStorageFailure, BetterUiNotFound]),
})

export const betteruiSavedRemove = defineOperation({
  id: 'betterui.saved.remove',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Delete one saved BetterUI card. Runs only when the user asked. Irreversible: `confirm: true` is required.',
  input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.String }),
  error: Schema.Union([BetterUiStorageFailure, BetterUiNotFound]),
})

export const operations = [
  betteruiCheck,
  betteruiStateGet,
  betteruiStatePut,
  betteruiClosedWatch,
  betteruiSavedList,
  betteruiSavedSave,
  betteruiSavedRemove,
] as const
