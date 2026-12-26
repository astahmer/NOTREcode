import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { threadsSideAsk, threadsSideOpen, threadsSidePromote } from '../contracts.ts'
import { runsWatch, RunStates } from '@notrecode/runs/contracts'
import type { Message } from '@notrecode/threads/contracts'
import { Effect, Schema, Stream } from 'effect'
import { inlineError, settingsNote } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { ThreadId, islandParams } from '@notrecode/web-plugin/island-params'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The side-chat panel (VISION 3.24): a fork of the current thread that only reads. It opens in the layout's right dock, so the thread keeps its own panel; on a phone the same view is a sheet.
 * Asking posts into the side thread only, and Promote copies one chosen answer into the thread as a note — the only write
 * this panel ever makes into the parent.
 */

/** One side-chat message as the panel draws it: who wrote it, and its text. */
const SideMessage = Schema.Struct({
  id: Schema.String,
  authorId: Schema.String,
  /** A `human` message is the question, which the server never promotes. */
  authorKind: Schema.String,
  /** Every `Text` part joined; empty for a tool call or a tool result. */
  text: Schema.String,
})
type SideMessage = typeof SideMessage.Type

const textOf = (message: Message): string => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

const rowOf = (message: Message): SideMessage => ({ id: message.id, authorId: message.author.id, authorKind: message.author.kind, text: textOf(message) })

export const SideChatMessage = UiSchema.TaggedEnum({
  Loaded: { sideThreadId: Schema.String, messages: Schema.Array(SideMessage), threadId: Schema.String },
  Asked: { runId: Schema.String },
  Settled: {},
  Promoted: { noteId: Schema.String },
  Failed: { message: Schema.String },
  Typed: { value: Schema.String },
  Submitted: {},
  ChosePromote: { messageId: Schema.String },
  Close: {},
  /** The panel was opened without its `threadId` param: its one line is the hint that names it. */
  Refused: { hint: Schema.String },
})

/** The parameters this panel reads: the thread whose side chat it opens. */
const ThreadParams = Schema.Struct({ threadId: ThreadId })

/** The panel's thread, decoded once from the params its host handed this panel (`IslandParamsInvalid` without one). */
const threadOf = (params: Readonly<Record<string, string>>) => islandParams(ThreadParams).pipe(Effect.provideService(IslandParams, params))

/** Opens (or reuses) the thread's side chat and reads its transcript. */
export class LoadSideChat extends Command.Service<LoadSideChat>()('side-chat-island/LoadSideChat', { args: {}, success: SideChatMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The panel's params are fixed when its host builds this layer: the panel is refused here, not retried later.
      const params = yield* IslandParams

      return () =>
        threadOf(params).pipe(
          Effect.flatMap(({ threadId }) =>
            client.invoke(threadsSideOpen, { thread: threadId }).pipe(
              Effect.match({
                onSuccess: opened => SideChatMessage.Loaded({ sideThreadId: opened.sideChat.threadId, messages: opened.messages.map(rowOf), threadId }),
                onFailure: error => SideChatMessage.Failed({ message: describeError(error) }),
              }),
            ),
          ),
          Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(SideChatMessage.Refused({ hint: error.hint }))),
        )
    }),
  )
}

/** Asks a question in the side chat: the answer lands in the side thread, never in the parent. */
export class Ask extends Command.Service<Ask>()('side-chat-island/Ask', { args: { text: Schema.String }, success: SideChatMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return ({ text }: { readonly text: string }) =>
        threadOf(params).pipe(
          Effect.flatMap(({ threadId }) =>
            client.invoke(threadsSideAsk, { thread: threadId, text, wait: false }).pipe(
              Effect.match({
                onSuccess: asked => SideChatMessage.Asked({ runId: asked.runId }),
                onFailure: error => SideChatMessage.Failed({ message: describeError(error) }),
              }),
            ),
          ),
          Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(SideChatMessage.Refused({ hint: error.hint }))),
        )
    }),
  )
}

/** Follows the side thread's run until it settles, then reloads: the answer appears without a poll. */
export class FollowAnswer extends Command.Service<FollowAnswer>()('side-chat-island/FollowAnswer', {
  args: { runId: Schema.String },
  success: SideChatMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId }: { readonly runId: string }) =>
        client.stream(runsWatch, { runId }).pipe(
          Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
          Stream.runHead,
          Effect.match({
            onSuccess: () => SideChatMessage.Settled(),
            onFailure: error => SideChatMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Copies one chosen answer into the thread as a note the whole thread sees. */
export class Promote extends Command.Service<Promote>()('side-chat-island/Promote', { args: { messageId: Schema.String }, success: SideChatMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return ({ messageId }: { readonly messageId: string }) =>
        threadOf(params).pipe(
          Effect.flatMap(({ threadId }) =>
            client.invoke(threadsSidePromote, { thread: threadId, messageIds: [messageId] }).pipe(
              Effect.match({
                onSuccess: promoted => SideChatMessage.Promoted({ noteId: promoted.note.id }),
                onFailure: error => SideChatMessage.Failed({ message: describeError(error) }),
              }),
            ),
          ),
          Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(SideChatMessage.Refused({ hint: error.hint }))),
        )
    }),
  )
}

const styles = {
  // A phone shows the side panel as a sheet rising from the bottom of the viewport, never covering the whole screen.
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    boxSizing: 'border-box',
    height: '100%',
    minHeight: 0,
    padding: 2.5,
    phone: {
      position: 'fixed',
      insetBlockEnd: 0,
      insetInline: 0,
      zIndex: 45,
      maxHeight: '82vh',
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      borderTopLeftRadius: 'lg',
      borderTopRightRadius: 'lg',
      backgroundColor: 'bg',
    },
  }),
  handle: css.class({
    display: 'none',
    phone: { display: 'block', alignSelf: 'center', width: '36px', height: '4px', borderRadius: 'sm', backgroundColor: 'border' },
  }),
  head: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  title: css.class({ fontSize: 'md', fontWeight: 'semibold' }),
  hint: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  transcript: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    minHeight: 0,
    overflowY: 'auto',
    flex: '1 1 auto',
  }),
  turn: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflowWrap: 'anywhere',
  }),
  author: css.class({ color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono' }),
  body: css.class({ margin: 0, fontSize: 'sm', whiteSpace: 'pre-wrap' }),
  empty: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  composer: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  input: css.class({ width: '100%', boxSizing: 'border-box', resize: 'none', fontFamily: 'inherit', fontSize: 'sm', padding: 1.25, borderRadius: 'md' }),
  actions: css.class({ display: 'flex', gap: 1, justifyContent: 'flex-end' }),
  touch: css.class({ phone: { minHeight: '44px', minWidth: '44px' } }),
  // Desktop keeps the thread beside the dock; only the sheet needs a way back to it.
  sheetClose: css.class({ display: 'none', phone: { display: 'flex' } }),
}

const model = Schema.Struct({
  threadId: Schema.String,
  sideThreadId: Schema.String,
  messages: Schema.Array(SideMessage),
  text: Schema.String,
  busy: Schema.Boolean,
  loaded: Schema.Boolean,
  notice: Schema.String,
  /** The hint of the refusal a panel opened without its `threadId` param draws, `''` while it has one. */
  refusal: Schema.String,
  error: Schema.String,
})

const Definition = Html.component({ name: 'SideChat', model, message: SideChatMessage, events: IslandEvents })

export const SideChatNoDeps = Definition.make({
  init: $ =>
    $.set({ threadId: '', sideThreadId: '', messages: [], text: '', busy: false, loaded: false, notice: '', refusal: '', error: '' }).run(LoadSideChat.make()),
  update: {
    Loaded: ($, { sideThreadId, messages, threadId }) => $.evolve({ sideThreadId, messages, threadId, loaded: true, busy: false }),
    // A phone shows this panel as a sheet over nothing else: its close goes back to the thread it reads.
    Close: ($, _) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: $.model.threadId } })),
    Typed: ($, { value }) => $.evolve({ text: value }),
    Submitted: $ =>
      $.model.text.trim() === '' || $.model.busy ? $.evolve({}) : $.evolve({ busy: true, notice: '', error: '' }).run(Ask.make({ text: $.model.text })),
    Asked: ($, { runId }) => $.evolve({ text: '' }).run(FollowAnswer.make({ runId })),
    Settled: $ => $.run(LoadSideChat.make()),
    ChosePromote: ($, { messageId }) => ($.model.busy ? $.evolve({}) : $.evolve({ busy: true, notice: '', error: '' }).run(Promote.make({ messageId }))),
    Promoted: ($, { noteId }) => $.evolve({ busy: false, notice: `Copied into the thread as note ${noteId}.` }).run(LoadSideChat.make()),
    Refused: ($, { hint }) => $.evolve({ threadId: '', sideThreadId: '', messages: [], loaded: false, refusal: hint, busy: false, error: '' }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'side-chat')
      .class(styles.root)
      .children(
        h.div.class(styles.handle),
        h.header.class(styles.head).children(
          h.h2.attr('id', 'side-chat-title').class(styles.title).children('Side chat'),
          h.div.class(styles.sheetClose).children(
            Button(h, { props: { type: 'button' }, onPress: SideChatMessage.Close() })
              .attr('id', 'side-chat-close')
              .class(buttonClasses.ghostSm, styles.touch)
              .children('Back to thread'),
          ),
          h.p
            .class(styles.hint)
            .children(
              model.refusal !== ''
                ? model.refusal
                : model.sideThreadId === ''
                  ? 'Opens when a thread is open.'
                  : `Knows this thread up to where it was opened, and only reads · ${model.sideThreadId}`,
            ),
        ),
        model.error === '' ? [] : h.p.attr('role', 'alert').class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('role', 'status').class(settingsNote).children(model.notice),
        !model.loaded ? h.p.class(styles.empty).children('Opening…') : [],
        model.loaded && model.messages.length === 0 ? h.p.class(styles.empty).children('Ask anything about this thread: the answer stays here.') : [],
        h.ul
          .attr('id', 'side-chat-transcript')
          .class(styles.transcript)
          .children(
            model.messages.map(message =>
              h.li
                .key(message.id)
                .class(styles.turn)
                .attr('data-side-message', message.id)
                .children(
                  h.span.class(styles.author).children(message.authorId),
                  h.p.class(styles.body).children(message.text === '' ? '(tool activity)' : message.text),
                  message.text === '' || message.authorKind === 'human'
                    ? []
                    : h.div.class(styles.actions).children(
                        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SideChatMessage.ChosePromote({ messageId: message.id }) })
                          .key(`promote-${message.id}`)
                          .attr('data-promote', message.id)
                          .class(buttonClasses.secondarySm, styles.touch)
                          .children('Promote'),
                      ),
                ),
            ),
          ),
        h.form
          .class(styles.composer)
          .on('submit', () => SideChatMessage.Submitted())
          .children(
            h.textarea
              .attr('id', 'side-chat-input')
              .attr('aria-labelledby', 'side-chat-title')
              .attr('placeholder', 'Ask about this thread')
              .attr('rows', '2')
              .class(styles.input)
              .value(model.text)
              .on('input', ({ value }) => SideChatMessage.Typed({ value }))
              .on('keydown', ({ key, shift, alt, composing }) => (composing || key !== 'Enter' || shift || alt ? undefined : SideChatMessage.Submitted()), {
                preventDefault: true,
              }),
            h.div.class(styles.actions).children(
              Button(h, { props: { type: 'submit', disabled: model.busy || model.text.trim() === '' }, onPress: SideChatMessage.Submitted() })
                .attr('id', 'side-chat-ask')
                .class(buttonClasses.primarySm, styles.touch)
                .children(model.busy ? 'Asking…' : 'Ask'),
            ),
          ),
      ),
})

/** The panel as the island mounts it: its commands read and write through the page's connection. */
export const SideChat = SideChatNoDeps.pipe(Component.provide([LoadSideChat.layer, Ask.layer, FollowAnswer.layer, Promote.layer], { local: true }))

export const SideChatEvents = IslandEvents

export default { component: SideChat, events: SideChatEvents } satisfies IslandModule
