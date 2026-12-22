import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { openLink } from '@notrecode/web-plugin/open-link'
import { Effect, Match, Schema, Stream } from 'effect'
import {
  notreuiClosedWatch,
  notreuiSavedList,
  notreuiSavedRemove,
  notreuiSavedSave,
  notreuiStateGet,
  notreuiStatePut,
  CardState as CardStateSchema,
  type CardState as StoredState,
  replyPartKind,
} from '../contracts.ts'
import { runAction, writeBinding } from '../lang/actions.ts'
import { Coerce } from '../lang/coerce.ts'
import { evaluateProgram } from '../lang/evaluate.ts'
import type { ActionEffect, ActionValue, Evaluation, Program, ProgramState, Value } from '../lang/types.ts'
import { CardChrome, CardState } from './card-chrome.ts'
import { renderValue } from './render.ts'

const { isAction, isBinding, isComponent } = Coerce
const { actionsRow, answeredStrip, building, classes: chromeClasses, closedNote, codeFallback, diagnosticsDisclosure, errorLine, expandDialog } = CardChrome

/**
 * A hidden `<!--notreui … -->` comment drawn as its card (`markdown.comment:notreui`), the island upstream's `init.js`
 * was for Rune. The Markdown renderer passes `{ threadId, name }`, and the comment's `text` and `open` as props that change
 * while the reply streams. While `open` the card draws what has arrived, locked, over a "Building view…" line, and calls
 * nothing; once `-->` arrives the same card is stored under its `cardKey` in that thread (`id:<Card id>` or
 * `hash:<16 hex sha-256 of the program>`), so the same program in the same thread is the same card across reloads and pages.
 *
 * - **State.** Read once with `notreui.state.get`; every bound field and every action re-evaluates the program locally
 *   and writes the new state with `notreui.state.put`, naming the revision it read. Writes run one at a time (a burst
 *   of keystrokes coalesces into the next write); a write another page beat is refused with the current state, which
 *   this card adopts. Password fields' variables stay on the page: they are dropped from every write and every pin.
 * - **Effects.** `reply` posts the text with `messages.send` and starts a turn with `agent.run`; in `once` mode the
 *   card locks first and shows the answer, and a refused post unlocks it again. The post carries a `notreui.reply`
 *   part, so it closes no card. `copy` writes the clipboard, `open` opens an `http(s)` URL in a new tab, `reset()` unlocks.
 * - **Closed.** The card follows `notreui.closed.watch` for its thread (one subscription the page shares between the
 *   thread's cards): once the person writes a message after it, an unanswered card turns read-only and shows Closed
 *   where the answered strip would be; Expand, Pin and Copy program still work. An answered card keeps its strip.
 * - **Chrome** (`card-chrome.ts`): Expand, Pin / Unpin, Copy program, the answered strip with Change, the lines left
 *   out; a program that draws nothing shows its code.
 */

const Stored = Schema.NullOr(CardStateSchema)

export const CardMessage = UiSchema.TaggedEnum({
  /** The whole program is here, and this is the key it is stored under. */
  Configured: { source: Schema.String, threadId: Schema.String, cardKey: Schema.String },
  Loaded: { state: CardStateSchema, savedId: Schema.NullOr(Schema.String) },
  /** Whether a message the person wrote after this card closed it, from `notreui.closed.watch`. */
  ClosedChanged: { closed: Schema.Boolean },
  LoadFailed: { message: Schema.String },
  SetUi: { key: Schema.String, value: Schema.Json },
  Act: { action: Schema.NullOr(Schema.Json), fallback: Schema.NullOr(Schema.String), label: Schema.NullOr(Schema.String) },
  Bind: { binding: Schema.Json, value: Schema.Json },
  Persisted: { state: CardStateSchema },
  Conflicted: { current: CardStateSchema },
  PersistFailed: { message: Schema.String },
  Replied: {},
  ReplyFailed: { message: Schema.String, locked: Schema.Boolean, answered: Schema.Array(Schema.String) },
  Change: {},
  Expand: {},
  Collapse: {},
  PinToggled: {},
  Pinned: { id: Schema.String },
  Unpinned: {},
  PinFailed: { message: Schema.String },
  CopyProgram: {},
  /** A copy press inside the card (Code, DiffCard, Link, Sources, Copy CSV). */
  CopyRequested: { text: Schema.String },
  Copied: { ok: Schema.Boolean, what: Schema.String },
  Opened: {},
})
export type CardMessage = typeof CardMessage.Type

const CardModel = Schema.Struct({
  source: Schema.String,
  threadId: Schema.String,
  cardKey: Schema.String,
  /** The state the card draws: the last one stored, with this page's unsaved changes on top. `null` until read. */
  state: Stored,
  loading: Schema.Boolean,
  /** A write is in flight; `dirty` means the page changed again since it left, so another write follows. */
  saving: Schema.Boolean,
  dirty: Schema.Boolean,
  replying: Schema.Boolean,
  /** A message the person wrote after this card closed it; it shows Closed only while nothing was answered. */
  closed: Schema.Boolean,
  ui: Schema.Record(Schema.String, Schema.Json),
  savedId: Schema.NullOr(Schema.String),
  pinning: Schema.Boolean,
  expanded: Schema.Boolean,
  status: Schema.String,
  error: Schema.String,
})
type CardModel = typeof CardModel.Type

const fresh = (threadId: string, cardKey: string): StoredState => ({
  threadId,
  cardKey,
  card: { vars: {}, initials: {} },
  shared: { vars: {}, initials: {} },
  locked: false,
  answered: [],
  revision: 0,
})

/** The program evaluated against what the card draws now (`fresh` until the stored state is read). */
const evaluationOf = (model: CardModel): Evaluation => {
  const state = model.state ?? fresh(model.threadId, model.cardKey)
  return evaluateProgram(CardState.program(model.source), { card: state.card, shared: state.shared })
}

/** Closed and never answered: read-only, with the Closed label where the answered strip would be (upstream `retired && !answered`). */
const isClosed = (model: CardModel): boolean => model.closed && (model.state?.answered.length ?? 0) === 0

// ---------------------------------------------------------------- commands

class LoadState extends Command.Service<LoadState>()('notreui/CardLoad', {
  args: { threadId: Schema.String, cardKey: Schema.String, source: Schema.String },
  success: CardMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly threadId: string; readonly cardKey: string; readonly source: string }) =>
        Effect.all([
          client.invoke(notreuiStateGet, { threadId: input.threadId, cardKey: input.cardKey }),
          // Whether this program is pinned from this thread: the pin button reads Unpin. A failed list only hides that.
          client.invoke(notreuiSavedList, { search: input.source.slice(0, 2_000) }).pipe(
            Effect.map(saved => saved.cards.find(card => card.source === input.source && card.threadId === input.threadId)?.id ?? null),
            Effect.orElseSucceed(() => null),
          ),
        ]).pipe(
          Effect.match({
            onSuccess: ([state, savedId]) => CardMessage.Loaded({ state, savedId }),
            onFailure: error => CardMessage.LoadFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

class PutState extends Command.Service<PutState>()('notreui/CardPut', {
  args: { state: CardStateSchema, secrets: Schema.Array(Schema.String) },
  success: CardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ state, secrets }: { readonly state: StoredState; readonly secrets: ReadonlyArray<string> }) =>
        client
          .invoke(notreuiStatePut, {
            threadId: state.threadId,
            cardKey: state.cardKey,
            expectedRevision: state.revision,
            card: { vars: CardState.withoutSecrets(state.card.vars, secrets), initials: CardState.withoutSecrets(state.card.initials, secrets) },
            shared: { vars: CardState.withoutSecrets(state.shared.vars, secrets), initials: CardState.withoutSecrets(state.shared.initials, secrets) },
            locked: state.locked,
            answered: state.answered,
          })
          .pipe(
            Effect.match({
              onSuccess: next => CardMessage.Persisted({ state: next }),
              onFailure: error =>
                error._tag === 'NotreUiConflict'
                  ? CardMessage.Conflicted({ current: error.current })
                  : CardMessage.PersistFailed({ message: describeError(error) }),
            }),
          )
    }),
  )
}

/** Posts the reply to the thread and starts a turn; a refusal carries the lock and answers to go back to. */
class SendReply extends Command.Service<SendReply>()('notreui/CardReply', {
  args: { threadId: Schema.String, cardKey: Schema.String, text: Schema.String, locked: Schema.Boolean, answered: Schema.Array(Schema.String) },
  success: CardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: {
        readonly threadId: string
        readonly cardKey: string
        readonly text: string
        readonly locked: boolean
        readonly answered: ReadonlyArray<string>
      }) =>
        Effect.andThen(
          // The `notreui.reply` part marks the post as this card's answer: it closes no card, a message typed by hand does.
          client.invokeById('messages.send', {
            thread: input.threadId,
            parts: [
              { _tag: 'Text', text: input.text },
              { _tag: 'Extension', kind: replyPartKind, data: { cardKey: input.cardKey } },
            ],
          }),
          client.invokeById('agent.run', { threadId: input.threadId }),
        ).pipe(
          Effect.match({
            onSuccess: () => CardMessage.Replied(),
            onFailure: error => CardMessage.ReplyFailed({ message: describeError(error), locked: input.locked, answered: input.answered }),
          }),
        )
    }),
  )
}

class Pin extends Command.Service<Pin>()('notreui/CardPin', {
  args: { source: Schema.String, threadId: Schema.String, vars: Schema.Record(Schema.String, Schema.Json) },
  success: CardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly source: string; readonly threadId: string; readonly vars: { readonly [name: string]: Schema.Json } }) =>
        client.invoke(notreuiSavedSave, { source: input.source, vars: input.vars, ...(input.threadId === '' ? {} : { threadId: input.threadId }) }).pipe(
          Effect.match({
            onSuccess: card => CardMessage.Pinned({ id: card.id }),
            onFailure: error => CardMessage.PinFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

class Unpin extends Command.Service<Unpin>()('notreui/CardUnpin', { args: { id: Schema.String }, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(notreuiSavedRemove, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => CardMessage.Unpinned(),
            // Already gone (deleted from the Saved panel): the card is unpinned either way.
            onFailure: error => (error._tag === 'NotreUiNotFound' ? CardMessage.Unpinned() : CardMessage.PinFailed({ message: describeError(error) })),
          }),
        )
    }),
  )
}

class CopyText extends Command.Service<CopyText>()('notreui/CardCopy', { args: { text: Schema.String, what: Schema.String }, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text, what }: { readonly text: string; readonly what: string }) => Effect.map(copyText(text), ok => CardMessage.Copied({ ok, what }))),
  )
}

class OpenUrl extends Command.Service<OpenUrl>()('notreui/CardOpen', { args: { url: Schema.String }, success: CardMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }: { readonly url: string }) =>
      Effect.sync(() => {
        openLink(url)
        return CardMessage.Opened()
      }),
    ),
  )
}

// ---------------------------------------------------------------- update helpers

type CardCommand = ReturnType<typeof PutState.make> | ReturnType<typeof SendReply.make> | ReturnType<typeof CopyText.make> | ReturnType<typeof OpenUrl.make>

/** What an update decides: the next model and the commands it starts. */
interface Next {
  readonly model: CardModel
  readonly commands: ReadonlyArray<CardCommand>
}

const secretsOf = (model: CardModel): ReadonlyArray<string> => CardState.secrets(evaluationOf(model).root)

/** Sets the state the card draws and writes it, unless a write is in flight (then the next write carries it). */
const persist = (model: CardModel, state: StoredState, extra: Partial<CardModel> = {}): Next => {
  const next: CardModel = { ...model, ...extra, state }
  if (model.threadId === '') return { model: next, commands: [] }
  if (model.saving) return { model: { ...next, dirty: true }, commands: [] }
  return { model: { ...next, saving: true, dirty: false }, commands: [PutState.make({ state, secrets: secretsOf(next) })] }
}

const withProgram = (
  stored: StoredState,
  program: ProgramState,
  extra: { readonly locked?: boolean; readonly answered?: ReadonlyArray<string> } = {},
): StoredState => ({
  ...stored,
  card: program.card,
  shared: program.shared,
  locked: extra.locked ?? stored.locked,
  answered: [...(extra.answered ?? stored.answered)],
})

/** Runs a press: the action's state change, then its effects in order (reply, copy, open, unlock), then one write. */
const press = (model: CardModel, input: { readonly action: ActionValue | null; readonly fallback: string | null; readonly label: string | null }): Next => {
  const stored = model.state ?? fresh(model.threadId, model.cardKey)
  if (stored.locked || model.replying || isClosed(model)) return { model, commands: [] }
  const evaluation = evaluationOf(model)
  const outcome: { readonly state: ProgramState; readonly effects: ReadonlyArray<ActionEffect> } =
    input.action === null
      ? { state: evaluation.state, effects: input.fallback === null ? [] : [{ _tag: 'Reply', text: input.fallback, mode: 'once' }] }
      : runAction(CardState.program(model.source), evaluation.state, input.action)
  let locked: boolean = stored.locked
  let answered: ReadonlyArray<string> = stored.answered
  let replying: boolean = model.replying
  let error = ''
  const commands: Array<CardCommand> = []
  for (const effect of outcome.effects) {
    Match.valueTags(effect, {
      Reply: reply => {
        if (model.threadId === '') {
          error = 'This card is not in a thread, so its answer cannot be sent.'
          return
        }
        commands.push(SendReply.make({ threadId: model.threadId, cardKey: model.cardKey, text: reply.text, locked, answered: [...answered] }))
        answered = [...answered, CardState.answeredLabel(input.label, reply.text)]
        if (reply.mode === 'once') locked = true
        replying = true
      },
      Copy: copy => {
        commands.push(CopyText.make({ text: copy.text, what: 'Copied' }))
      },
      Open: open => {
        if (CardState.openable(open.url)) commands.push(OpenUrl.make({ url: open.url.trim() }))
      },
      Unlock: () => {
        locked = false
        answered = []
      },
    })
  }
  const written = persist(model, withProgram(stored, outcome.state, { locked, answered }), { replying, error, status: '' })
  return { model: written.model, commands: [...written.commands, ...commands] }
}

// ---------------------------------------------------------------- component

/** The comment as the Markdown renderer hands it over, changing while the reply streams (`markdown.comment:notreui`). */
const CardProps = Schema.Struct({ text: Schema.optionalKey(Schema.String), open: Schema.optionalKey(Schema.String) })

const CardDef = Html.component({ name: 'NotreUiCard', props: CardProps, model: CardModel, message: CardMessage, events: IslandEvents })

/** The card itself, drawn through the catalog with this island as its host; `path` keeps the expand copy's state apart. */
const cardBody = CardDef.fragment((h, model: CardModel, input: { readonly evaluation: Evaluation; readonly program: Program; readonly path: string }) => {
  const stored = model.state ?? fresh(model.threadId, model.cardKey)
  const drawn = renderValue<CardMessage>(
    {
      h,
      // Until the stored state is read the card draws its starting values, but a press could not name a revision yet.
      locked: stored.locked || isClosed(model) || model.loading,
      answered: stored.answered,
      ui: key => model.ui[key],
      setUi: (key, value) => CardMessage.SetUi({ key, value }),
      act: act => CardMessage.Act({ action: act.action === null ? null : { ...act.action }, fallback: act.fallback ?? null, label: act.label ?? null }),
      bind: (binding, value) => CardMessage.Bind({ binding: { ...binding }, value }),
      copy: text => CardMessage.CopyRequested({ text }),
      effects: action => runAction(input.program, input.evaluation.state, action).effects,
    },
    input.evaluation.root,
    input.path,
  )
  return drawn.length === 0 ? [codeFallback(h, model.source)] : drawn
})

/** The key of a program that arrived whole, in the thread the card stands in. */
const configured = ([source]: readonly [string]) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const cardKey = yield* CardState.key(source)

      return CardMessage.Configured({ source, threadId: params['threadId'] ?? '', cardKey })
    }),
  )

/** What the card draws of `source`: the state it holds for that program, or its starting values until that is read. */
const modelFor = (model: CardModel, source: string): CardModel =>
  model.cardKey !== '' && model.source === source ? model : { ...model, source, state: null, loading: true, closed: false, error: '' }

/**
 * Whether this card is closed, as the thread's closed list changes. `replay`: a card drawn after the page's shared
 * subscription already sent its list gets that list too; a page that cannot follow it leaves the card open.
 */
const watchClosed = ([threadId, cardKey]: readonly [string, string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(notreuiClosedWatch, { threadId }, { replay: true })))).pipe(
    Stream.map(event => CardMessage.ClosedChanged({ closed: event.closed.includes(cardKey) })),
    Stream.catch(() => Stream.empty),
  )

const titleOf = (root: Value): string => {
  if (isComponent(root)) {
    const head = root.args[0]
    if (typeof head === 'string' && head.trim() !== '') return head.trim()
  }
  return 'Card'
}

export const NotreUiCard = CardDef.make({
  init: $ =>
    $.set({
      source: '',
      threadId: '',
      cardKey: '',
      state: null,
      loading: true,
      saving: false,
      dirty: false,
      replying: false,
      closed: false,
      ui: {},
      savedId: null,
      pinning: false,
      expanded: false,
      status: '',
      error: '',
    }),
  subscriptions: $ => [
    $.props.open !== 'true' && Subscription.make('program', [$.props.text ?? ''] as const, configured),
    $.model.threadId !== '' && $.model.cardKey !== '' && Subscription.make('closed', [$.model.threadId, $.model.cardKey] as const, watchClosed),
  ],
  update: {
    Configured: ($, { source, threadId, cardKey }) => {
      // Tabs switched and rows opened while the program streamed (`ui`) stay as they are.
      const model = { ...modelFor($.model, source), threadId, cardKey }
      return threadId === ''
        ? $.set({ ...model, loading: false, state: fresh(threadId, cardKey) })
        : $.set(model).run(LoadState.make({ threadId, cardKey, source }))
    },
    Loaded: ($, { state, savedId }) => $.set({ ...$.model, state, savedId, loading: false, error: '' }),
    ClosedChanged: ($, { closed }) => $.set({ ...$.model, closed }),
    LoadFailed: ($, { message }) =>
      // The card still draws from its program; it only cannot remember what was typed or answered.
      $.set({ ...$.model, loading: false, threadId: '', state: fresh('', $.model.cardKey), error: `The card's saved state could not be read: ${message}` }),
    SetUi: ($, { key, value }) => $.set({ ...$.model, ui: { ...$.model.ui, [key]: value } }),
    Bind: ($, { binding, value }) => {
      const model = $.model
      const stored = model.state ?? fresh(model.threadId, model.cardKey)
      if (stored.locked || isClosed(model) || !isBinding(binding)) return $.set(model)
      const next = persist(model, withProgram(stored, writeBinding(evaluationOf(model).state, binding, value)))
      return $.set(next.model).run(...next.commands)
    },
    Act: ($, input) => {
      const next = press($.model, { action: isAction(input.action) ? input.action : null, fallback: input.fallback, label: input.label })
      return $.set(next.model).run(...next.commands)
    },
    Persisted: ($, { state }) => {
      const model = $.model
      if (!model.dirty)
        return $.set({ ...model, state: { ...state, card: model.state?.card ?? state.card, shared: model.state?.shared ?? state.shared }, saving: false })
      // The page changed while that write was out: write what it draws now, on the revision just stored.
      const local = { ...(model.state ?? state), revision: state.revision }
      return $.set({ ...model, state: local, saving: true, dirty: false }).run(PutState.make({ state: local, secrets: secretsOf(model) }))
    },
    Conflicted: ($, { current }) =>
      $.set({ ...$.model, state: current, saving: false, dirty: false, status: 'This card changed on another page; it shows that version now.' }),
    PersistFailed: ($, { message }) => $.set({ ...$.model, saving: false, dirty: false, error: `The card's state was not saved: ${message}` }),
    Replied: $ => $.set({ ...$.model, replying: false }),
    ReplyFailed: ($, { message, locked, answered }) => {
      const model = $.model
      const stored = model.state ?? fresh(model.threadId, model.cardKey)
      const next = persist(model, { ...stored, locked, answered: [...answered] }, { replying: false, error: `The answer was not sent: ${message}` })
      return $.set(next.model).run(...next.commands)
    },
    Change: $ => {
      const model = $.model
      const stored = model.state ?? fresh(model.threadId, model.cardKey)
      const next = persist(model, { ...stored, locked: false }, { error: '' })
      return $.set(next.model).run(...next.commands)
    },
    Expand: $ => $.set({ ...$.model, expanded: true }),
    Collapse: $ => $.set({ ...$.model, expanded: false }),
    PinToggled: $ => {
      const model = $.model
      if (model.pinning) return $.set(model)
      if (model.savedId !== null) return $.set({ ...model, pinning: true, error: '' }).run(Unpin.make({ id: model.savedId }))
      const vars = CardState.withoutSecrets((model.state ?? fresh('', '')).card.vars, secretsOf(model))
      return $.set({ ...model, pinning: true, error: '' }).run(Pin.make({ source: model.source, threadId: model.threadId, vars: { ...vars } }))
    },
    Pinned: ($, { id }) => $.set({ ...$.model, pinning: false, savedId: id, status: 'Pinned to Saved cards' }),
    Unpinned: $ => $.set({ ...$.model, pinning: false, savedId: null, status: 'Unpinned' }),
    PinFailed: ($, { message }) => $.set({ ...$.model, pinning: false, error: message }),
    CopyRequested: ($, { text }) => $.set($.model).run(CopyText.make({ text, what: 'Copied' })),
    CopyProgram: $ => $.set($.model).run(CopyText.make({ text: CardState.comment($.model.source), what: 'Program copied' })),
    Copied: ($, { ok, what }) =>
      what === '' ? $.set($.model) : $.set({ ...$.model, status: ok ? what : '', error: ok ? $.model.error : 'The clipboard is not available on this page.' }),
    Opened: $ => $.set($.model),
  },
  view: (h, held) => {
    const model = modelFor(held, h.props.text ?? '')
    if (h.props.open === 'true') {
      const program = CardState.program(model.source, true)
      const evaluation = evaluateProgram(program, fresh('', ''))
      const started = CardState.draws(evaluation.root)
      return h.section
        .class(chromeClasses.island)
        .attr('data-notreui-card-island', '')
        .attr('aria-busy', 'true')
        .children(started && h.div.class(chromeClasses.body).children(...cardBody(h, model, { evaluation, program, path: 'root' })), building(h, started))
    }
    const program = CardState.program(model.source)
    const evaluation = evaluationOf(model)
    const stored = model.state ?? fresh(model.threadId, model.cardKey)
    const draws = CardState.draws(evaluation.root)
    const closed = isClosed(model)
    const strip = () =>
      closed
        ? closedNote(h)
        : stored.locked && answeredStrip(h, { answered: stored.answered, change: model.threadId === '' ? null : CardMessage.Change(), busy: model.replying })
    return h.section
      .class(chromeClasses.island)
      .attr('data-notreui-card-island', model.cardKey)
      .attr('data-notreui-locked', String(stored.locked || closed))
      .attr('data-notreui-closed', String(closed))
      .attr('aria-busy', String(model.loading || model.saving || model.replying))
      .children(
        h.div.class(chromeClasses.body).children(...(draws ? cardBody(h, model, { evaluation, program, path: 'root' }) : [codeFallback(h, model.source)])),
        strip(),
        diagnosticsDisclosure(h, evaluation.diagnostics),
        errorLine(h, model.error),
        actionsRow(h, {
          expand: draws ? CardMessage.Expand() : null,
          pin: draws && !model.loading ? { pinned: model.savedId !== null, busy: model.pinning, onPress: CardMessage.PinToggled() } : null,
          copy: CardMessage.CopyProgram(),
          status: model.status,
        }),
        draws &&
          expandDialog(h, {
            key: `notreui-expand-${model.cardKey}`,
            open: model.expanded,
            title: titleOf(evaluation.root),
            close: CardMessage.Collapse(),
            body: () => [...cardBody(h, model, { evaluation, program, path: 'root' }), strip()],
          }),
      )
  },
})

export default {
  component: NotreUiCard.pipe(
    Component.provide([LoadState.layer, PutState.layer, SendReply.layer, Pin.layer, Unpin.layer, CopyText.layer, OpenUrl.layer], {
      local: true,
    }),
  ),
  events: IslandEvents,
} satisfies IslandModule
