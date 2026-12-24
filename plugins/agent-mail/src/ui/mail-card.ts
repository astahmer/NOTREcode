import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, idText, inlineError, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { pageBatch, perConnection } from '@notrecode/web-plugin/page-batch'
import { panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { chipStyles } from '@notrecode/web-plugin/reference-chip'
import { TimelineRead } from '@notrecode/threads/timeline'
import { MentionChips, MentionLabel, type MentionLabels } from '@notrecode/threads/web/mention-chips'
import { MentionLabelReads } from '@notrecode/threads/web/mention-labels'
import { Effect, Option, Schema } from 'effect'
import { MailState } from '../contracts.ts'
import { stateChip } from './mail-state.ts'

/**
 * The line under an `agents.send` or `agents.mail` tool call (`timeline.card:<tool>`): the mail it sent or looked up as
 * a person reads mail, "To agent:coder · the first line · delivered", in place of the call's JSON. Open, it shows the
 * whole body as Markdown, the mail id, the reply-to id and a failed call's error. Everything it draws travels with the
 * slot (`IslandParams`: the call's `input`, `output` and `isError`), except a `thread:<id>` recipient's title: that is
 * read once at mount through the timeline's own mention labels (`threads.titles`), in one read with the page's other
 * cards, and stays its short id when nothing answers.
 */

/** What the call's input names: a send's recipient and body, or a lookup's id. */
const CallInput = Schema.Struct({
  to: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  replyTo: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
})

/** The fields of a `Mail` the line shows: the rest of the contract may grow without the card failing to read it. */
const MailLine = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  to: Schema.String,
  /** A send answers without it: the call's own input holds the text. */
  body: Schema.optionalKey(Schema.String),
  replyTo: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: MailState,
})

const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(CallInput))
const decodeMail = Schema.decodeUnknownOption(Schema.fromJsonString(MailLine))
/** Claude's MCP spelling answers `{ text }`, the text being the mail's JSON. */
const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ text: Schema.String })))
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const MailCall = Schema.Struct({
  /** The recipient's address, or `reply` for an answer that names only the mail it answers. */
  to: Schema.String,
  line: Schema.String,
  body: Schema.String,
  id: Schema.NullOr(Schema.String),
  replyTo: Schema.NullOr(Schema.String),
  error: Schema.String,
  state: Schema.Union([MailState, Schema.Literals(['sending'])]),
})
type MailCall = typeof MailCall.Type

const firstLine = (body: string) =>
  body
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '') ?? ''

const mailOf = (output: string) => Option.orElse(decodeMail(output), () => Option.flatMap(decodeText(output), answer => decodeMail(answer.text)))

/** The failed call's error, from the slot's JSON output (a string or the wire error object the call returned). */
const errorOf = (output: string): string => {
  if (output === '') return ''
  const value = Option.getOrElse(decodeJson(output), () => output)
  const line = TimelineRead.shortError(value)
  return line === '' ? output : line
}

/** The call as one mail line: the result's mail when it has one, else what the input asked to send. */
const of = (call: { readonly input: string; readonly output: string; readonly isError: boolean }): MailCall => {
  const asked: typeof CallInput.Type = Option.getOrElse(decodeInput(call.input), () => ({}))
  const mail = call.isError ? undefined : Option.getOrUndefined(mailOf(call.output))
  const to = mail?.to ?? asked.to ?? (asked.replyTo === undefined ? '' : 'reply')
  const body = mail?.body ?? asked.body ?? ''
  const state = call.isError ? 'failed' : (mail?.state ?? (call.output === '' ? 'sending' : 'queued'))
  return {
    to,
    line: firstLine(body),
    body,
    id: mail?.id ?? asked.id ?? null,
    replyTo: mail?.replyTo ?? asked.replyTo ?? null,
    error: call.isError ? errorOf(call.output) : '',
    state,
  }
}

/** The thread a `thread:<id>` recipient names, or null for any other recipient. */
const threadTargetOf = (to: string): string | null => {
  const prefix = 'thread:'
  return to.startsWith(prefix) && to.length > prefix.length ? to.slice(prefix.length) : null
}

const shortId = (id: string): string => (id.length > 24 ? id.slice(0, 8) : id)
const commandName = (command: string): string => command.replace(/^page\./u, '')

/** The threads the cards of a page name, read together: each card is its own slot item and asks at its own mount. */
const threadLabelOf = perConnection((client: KernelClient['Service']) =>
  pageBatch({
    max: 100,
    read: ({ ids }) =>
      MentionLabelReads.resolve(ids.map(target => ({ kind: 'thread', target }))).pipe(
        Effect.provideService(KernelClient, client),
        Effect.orElseSucceed((): MentionLabels => ({})),
        Effect.map(
          labels =>
            new Map(
              ids.flatMap(target => {
                const label = labels[MentionChips.key({ kind: 'thread', target })]
                return label === undefined ? [] : [[target, label] as const]
              }),
            ),
        ),
      ),
  }),
)

/** The timeline's own thread chip lookup: its title and open command, or null when nothing answers for the id. */
const recipientOf = Effect.fn('mail recipient read')(function* (to: string) {
  const target = threadTargetOf(to)
  if (target === null) return null
  const client = yield* Effect.serviceOption(KernelClient)
  if (Option.isNone(client)) return null
  const label = yield* threadLabelOf(client.value)({ group: 'thread', id: target })

  return label !== undefined && label.found && label.label !== '' ? label : null
})

export const MailCardMessage = UiSchema.TaggedEnum({
  Loaded: { call: MailCall, recipient: Schema.NullOr(MentionLabel), callId: Schema.optionalKey(Schema.String) },
  Toggled: {},
  OpenedThread: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json), intent: Schema.Literals(['current', 'newTab', 'split']) },
})

/** The call this card sits under, from the slot's params: decoded once, at mount. */
export class ReadMailCall extends Command.Service<ReadMailCall>()('mail-card/Read', { args: {}, success: MailCardMessage }) {
  static readonly callOf = of
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const call = of({ input: params['input'] ?? '', output: params['output'] ?? '', isError: params['isError'] === 'true' })

      return () =>
        Effect.gen(function* () {
          const recipient = yield* recipientOf(call.to)

          return MailCardMessage.Loaded({ call, recipient, callId: params['callId'] ?? '' })
        })
    }),
  )
}

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, maxWidth: '100%' }),
  line: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    maxWidth: '100%',
    minHeight: '28px',
    paddingBlock: 0.25,
    color: 'fg-muted',
    fontSize: 'sm',
    phone: { minHeight: '44px' },
  }),
  toggle: css.class({
    position: 'absolute',
    inset: 0,
    width: '100%',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  content: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: '1',
    minWidth: 0,
    maxWidth: '100%',
    pointerEvents: 'none',
  }),
  chevron: css.class({ transitionProperty: 'transform', transitionDuration: 'fast' }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  recipient: css.class({ pointerEvents: 'auto', flex: '0 1 auto', minWidth: 0 }),
  to: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '0 1 auto',
    minWidth: 0,
    maxWidth: '100%',
    whiteSpace: 'nowrap',
    color: 'fg',
    fontWeight: 'medium',
  }),
  toPrefix: css.class({ flex: 'none', whiteSpace: 'pre' }),
  toText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // The row's right edge in both states: open, the room the hidden preview leaves goes to this chip.
  state: css.class({ flex: 'none', marginLeft: 'auto', whiteSpace: 'nowrap' }),
  text: css.class({ minWidth: 0, flex: 1 }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginBottom: 1,
    $raw: { marginLeft: '3px' },
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    color: 'fg',
    fontSize: 'sm',
  }),
  meta: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, color: 'fg-muted', fontSize: 'xs' }),
}

const MailCardModel = Schema.Struct({
  call: Schema.NullOr(MailCall),
  recipient: Schema.NullOr(MentionLabel),
  callId: Schema.String,
  open: Schema.Boolean,
})

const Def = Html.component({ name: 'MailCallCard', model: MailCardModel, message: MailCardMessage, events: IslandEvents })

export const MailCardNoDeps = Def.make({
  init: $ => $.set({ call: null, recipient: null, callId: '', open: false }).run(ReadMailCall.make()),
  update: {
    Loaded: ($, { call, recipient, callId }) => $.evolve({ call, recipient, callId: callId ?? '', open: false }),
    Toggled: $ => $.evolve({ open: !$.model.open }),
    OpenedThread: ($, { command, input, intent }) => $.emit(IslandEvents.RunCommand(Link.command({ command, input }, intent))),
  },
  view: (h, model) => {
    const call = model.call
    if (call === null) return h.div.attr('data-mail-call', 'loading')
    const open = model.open
    const bodyId = model.callId === '' ? undefined : `mail-call-${model.callId}`
    const target = threadTargetOf(call.to)
    const face = target === null || model.recipient === null ? null : MentionChips.faceOf({ kind: 'thread', target }, model.recipient)
    const titled = face !== null && face.state === 'known' && face.label !== ''
    const recipientTitle = titled ? face.label : target === null ? null : shortId(target)
    const recipientWords = call.to === 'reply' ? 'Reply' : call.to === '' ? 'Mail' : `To ${recipientTitle ?? call.to}`
    const chipOpen = face !== null && titled ? face.open : null
    const chipCommand = chipOpen === null ? '' : commandName(chipOpen.command)
    const chipInput = chipOpen === null ? {} : chipOpen.input
    const chip =
      face === null || chipOpen === null
        ? null
        : Link.on(
            h.button
              .attr('type', 'button')
              .attr('data-mail-call-recipient', target ?? '')
              .attr('data-mention-chip', 'thread')
              .attr('data-mention-target', target ?? '')
              .attr('data-state', face.state)
              .attr('aria-label', MentionChips.describe(face))
              .class(classes(chipStyles.chip, face.tone, styles.recipient)),
            {
              as: 'button',
              activate: intent => MailCardMessage.OpenedThread({ command: chipCommand, input: chipInput, intent }),
            },
          ).children(
            h.span
              .attr('data-part', 'chip-face')
              .class(chipStyles.face)
              .children(
                ...(face.icon === '' ? [] : [h.span.class(classes(face.icon, chipStyles.icon)).attr('aria-hidden', 'true')]),
                h.span.class(chipStyles.label).children(...(face.prefix === '' ? [] : [h.span.class(chipStyles.prefix).children(face.prefix)]), face.label),
              ),
          )
    const toChildren =
      call.to === 'reply'
        ? [h.span.attr('aria-hidden', 'true').class(styles.toPrefix).children('Reply')]
        : call.to === ''
          ? [h.span.attr('aria-hidden', 'true').class(styles.toPrefix).children('Mail')]
          : [
              h.span.attr('aria-hidden', 'true').class(styles.toPrefix).children('To '),
              chip ??
                h.span
                  .attr('aria-hidden', 'true')
                  .class(styles.toText)
                  .children(recipientTitle ?? call.to),
            ]
    const toggleLabel = [recipientWords, call.line, call.state].filter(part => part !== '').join(', ')
    const meta = [
      ...(call.id === null ? [] : [h.span.attr('data-mail-call-id', call.id).children('Mail ', h.span.class(idText).children(call.id))]),
      ...(call.replyTo === null
        ? []
        : [h.span.attr('data-mail-call-reply-to', call.replyTo).children('Reply to ', h.span.class(idText).children(call.replyTo))]),
    ]
    return h.div
      .attr('data-mail-call', call.state)
      .attr('data-mail-call-open', open ? 'true' : 'false')
      .class(styles.root)
      .children(
        h.div.class(styles.line).children(
          h.button
            .attr('type', 'button')
            .attr('data-mail-call-toggle', '')
            .class(styles.toggle)
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-controls', bodyId)
            .attr('aria-label', toggleLabel)
            .attr('data-tip', call.line)
            .on('click', MailCardMessage.Toggled()),
          h.div.class(styles.content).children(
            h.span
              .class(classes(iconMasks.chevron, styles.chevron, open && styles.chevronOpen))
              .attr('data-part', 'fold-chevron')
              .attr('aria-hidden', 'true'),
            h.span.class(panelIcons.inbox).attr('aria-hidden', 'true'),
            h.span
              .attr('data-mail-call-to', call.to)
              .class(styles.to)
              .children(...toChildren),
            ...(open
              ? []
              : [
                  h.span
                    .attr('data-mail-call-line', '')
                    .class(classes(styles.text, truncate))
                    .attr('aria-hidden', 'true')
                    .attr('data-tip', call.line)
                    .children(call.line),
                ]),
            h.span
              .attr('data-mail-state', call.state)
              .attr('aria-hidden', 'true')
              .class(classes(styles.state, call.state === 'sending' ? panelClasses.chip : stateChip[call.state]))
              .children(call.state),
          ),
        ),
        ...(open
          ? [
              h.div
                .attr('id', bodyId)
                .attr('data-mail-call-body', '')
                .class(styles.body)
                .children(
                  ...(call.body === ''
                    ? []
                    : [
                        h.div
                          .attr('data-mail-call-text', '')
                          .class(prose)
                          .children(...markdownNodes(h, call.body)),
                      ]),
                  ...(call.error === '' ? [] : [h.p.attr('data-mail-call-error', '').class(inlineError).children(call.error)]),
                  ...(meta.length === 0
                    ? []
                    : [
                        h.div
                          .attr('data-mail-call-meta', '')
                          .class(styles.meta)
                          .children(...meta),
                      ]),
                ),
            ]
          : []),
      )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's for all. */
export const MailCard = MailCardNoDeps.pipe(Component.provide([ReadMailCall.layer], { local: true }))

export default { component: MailCard, events: IslandEvents } satisfies IslandModule
