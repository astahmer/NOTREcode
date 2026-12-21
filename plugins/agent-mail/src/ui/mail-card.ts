import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { Effect, Option, Schema } from 'effect'
import { MailState } from '../contracts.ts'
import { stateChip } from './mail-state.ts'

/**
 * The line under an `agents.send` or `agents.mail` tool call (`timeline.card:<tool>`): the mail it sent or looked up as
 * a person reads mail, "To agent:coder · the first line · delivered", in place of the call's JSON. Everything it draws
 * travels with the slot (`IslandParams`: the call's `input`, `output` and `isError`): it reads nothing.
 */

/** What the call's input names: a send's recipient and body, or a lookup's id. */
const CallInput = Schema.Struct({
  to: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  replyTo: Schema.optionalKey(Schema.String),
})

/** The fields of a `Mail` the line shows: the rest of the contract may grow without the card failing to read it. */
const MailLine = Schema.Struct({ to: Schema.String, body: Schema.String, state: MailState })

const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(CallInput))
const decodeMail = Schema.decodeUnknownOption(Schema.fromJsonString(MailLine))
/** Claude's MCP spelling answers `{ text }`, the text being the mail's JSON. */
const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ text: Schema.String })))

const MailCall = Schema.Struct({
  /** The recipient's address, or `reply` for an answer that names only the mail it answers. */
  to: Schema.String,
  line: Schema.String,
  state: Schema.Union([MailState, Schema.Literals(['sending'])]),
})
type MailCall = typeof MailCall.Type

const firstLine = (body: string) =>
  body
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '') ?? ''

const mailOf = (output: string) => Option.orElse(decodeMail(output), () => Option.flatMap(decodeText(output), answer => decodeMail(answer.text)))

/** The call as one mail line: the result's mail when it has one, else what the input asked to send. */
const of = (call: { readonly input: string; readonly output: string; readonly isError: boolean }): MailCall => {
  const asked: typeof CallInput.Type = Option.getOrElse(decodeInput(call.input), () => ({}))
  const mail = call.isError ? undefined : Option.getOrUndefined(mailOf(call.output))
  const to = mail?.to ?? asked.to ?? (asked.replyTo === undefined ? '' : 'reply')
  const state = call.isError ? 'failed' : (mail?.state ?? (call.output === '' ? 'sending' : 'queued'))
  return { to, line: firstLine(mail?.body ?? asked.body ?? ''), state }
}

export const MailCardMessage = UiSchema.TaggedEnum({ Loaded: { call: MailCall } })

/** The call this card sits under, from the slot's params: decoded once, at mount. */
export class ReadMailCall extends Command.Service<ReadMailCall>()('mail-card/Read', { args: {}, success: MailCardMessage }) {
  static readonly callOf = of
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.succeed(
          MailCardMessage.Loaded({ call: of({ input: params['input'] ?? '', output: params['output'] ?? '', isError: params['isError'] === 'true' }) }),
        )
    }),
  )
}

const styles = {
  line: css.class({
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
  to: css.class({ flex: 'none', color: 'fg', fontWeight: 'medium' }),
  text: css.class({ minWidth: 0, flex: 1 }),
}

const MailCardModel = Schema.Struct({ call: Schema.NullOr(MailCall) })

const Def = Html.component({ name: 'MailCallCard', model: MailCardModel, message: MailCardMessage, events: IslandEvents })

export const MailCardNoDeps = Def.make({
  init: $ => $.set({ call: null }).run(ReadMailCall.make()),
  update: { Loaded: ($, { call }) => $.evolve({ call }) },
  view: (h, model) => {
    const call = model.call
    if (call === null) return h.div.attr('data-mail-call', 'loading')
    return h.div
      .attr('data-mail-call', call.state)
      .class(styles.line)
      .children(
        h.span.class(panelIcons.inbox).attr('aria-hidden', 'true'),
        h.span
          .attr('data-mail-call-to', call.to)
          .class(styles.to)
          .children(call.to === 'reply' ? 'Reply' : call.to === '' ? 'Mail' : `To ${call.to}`),
        h.span.attr('data-mail-call-line', '').class(classes(styles.text, truncate)).attr('data-tip', call.line).children(call.line),
        h.span
          .attr('data-mail-state', call.state)
          .class(call.state === 'sending' ? panelClasses.chip : stateChip[call.state])
          .children(call.state),
      )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's for all. */
export const MailCard = MailCardNoDeps.pipe(Component.provide([ReadMailCall.layer], { local: true }))

export default { component: MailCard, events: IslandEvents } satisfies IslandModule
