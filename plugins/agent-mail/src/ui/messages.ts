import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Schema, Stream } from 'effect'
import { agentsRead, type Mail, MailBox } from '../contracts.ts'
import { stateChip } from './mail-state.ts'

/**
 * The Agent messages panel: what agents of this installation sent each other, newest first, with each mail's delivery
 * state. It reads `agents.read` only; the box (`All`, `To me`, `From me`) is the panel's own URL state, so two panels
 * keep their own box.
 */

/** How many mails one read asks for: the store's ceiling is 500, a person pages through far fewer. */
const pageSize = 100

export const messagesUrl = PanelUrl.make({ plugin: 'agent-mail', fields: { box: MailBox }, defaults: { box: 'all' } })

const boxes: ReadonlyArray<{ readonly value: typeof MailBox.Type; readonly label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'in', label: 'To me' },
  { value: 'out', label: 'From me' },
]

export const MessagesMessage = UiSchema.TaggedEnum({
  ReadUrl: { box: MailBox },
  Loaded: { box: MailBox, rows: agentsRead.output },
  Failed: { message: Schema.String },
  PickedBox: { box: Schema.String },
  Retried: {},
})

/** `agents.read { box }`: the mails of one box, newest first. */
export class LoadMessages extends Command.Service<LoadMessages>()('agent-mail/LoadMessages', {
  args: { box: MailBox },
  success: MessagesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ box }) =>
        client.invoke(agentsRead, { box, limit: pageSize }).pipe(
          Effect.match({
            onSuccess: rows => MessagesMessage.Loaded({ box, rows }),
            onFailure: error => MessagesMessage.Failed({ message: `The messages could not be read (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

const MessagesModel = Schema.Struct({
  box: MailBox,
  rows: agentsRead.output,
  /** Whether a read of `box` answered: before it does, no count and no empty state claim there is nothing. */
  loaded: Schema.Boolean,
  error: Schema.String,
})
type MessagesModel = typeof MessagesModel.Type

const styles = {
  body: css.class({ margin: 0, fontSize: 'sm', color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
}

const time = (at: number | null) => (at === null ? '' : new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))

/** When it was sent, read and answered: the moments it has reached, in order. */
const moments = (mail: Mail) => [time(mail.createdAt), time(mail.readAt), time(mail.answeredAt)].filter(text => text !== '').join(' · ')

const isBox = Schema.is(MailBox)

const MessagesDef = Html.component({ name: 'AgentMessages', model: MessagesModel, message: MessagesMessage, events: IslandEvents })

const rowView = MessagesDef.fragment((h, _model: MessagesModel, mail: Mail) =>
  h.li
    .key(mail.id)
    .attr('data-mail', mail.id)
    .class(panelClasses.row, panelClasses.rowStack)
    .children(
      h.div
        .class(panelClasses.rowHead)
        .children(
          h.span.attr('data-mail-state', mail.state).class(stateChip[mail.state]).children(mail.state),
          h.span.attr('data-mail-route', mail.id).class(panelClasses.rowMeta).children(`${mail.from.id} → ${mail.to}`),
          h.span.class(panelClasses.mono).children(moments(mail)),
        ),
      h.p
        .attr('data-mail-body', mail.id)
        .class(styles.body)
        .children(mail.reason ?? mail.body),
    ),
)

/** The list, or what stands in for it: the refusal with its recovery, the first read, or no messages yet. */
const bodyView = MessagesDef.fragment((h, model: MessagesModel) => {
  if (model.error !== '')
    return PanelParts.error(h, {
      message: model.error,
      id: 'agent-mail-error',
      recovery: 'Check that the agent-mail plugin is on with `notre plugins list`, then retry.',
      action: { label: 'Retry', onPress: MessagesMessage.Retried() },
    })
  if (!model.loaded) return PanelParts.loading(h, { label: 'Reading the messages' })
  return model.rows.length === 0
    ? PanelParts.empty(h, { icon: panelIcons.inbox, title: 'No messages.', marker: 'data-mail-empty' })
    : h.ol
        .attr('aria-live', 'polite')
        .class(panelClasses.list)
        .children(...model.rows.map(mail => rowView(h, model, mail)))
})

export const MessagesNoDeps = MessagesDef.make({
  init: $ => $.set({ box: 'all', rows: [], loaded: false, error: '' }).run(messagesUrl.load(values => MessagesMessage.ReadUrl(values))),
  update: {
    ReadUrl: ($, { box }) => $.evolve({ box, loaded: false, error: '' }).run(LoadMessages.make({ box })),
    Loaded: ($, { box, rows }) => (box === $.model.box ? $.evolve({ rows, loaded: true, error: '' }) : $),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    PickedBox: ($, { box }) =>
      !isBox(box) || box === $.model.box ? $ : $.evolve({ box, loaded: false, error: '' }).run(messagesUrl.save({ box }, 'push'), LoadMessages.make({ box })),
    Retried: $ => $.evolve({ loaded: false, error: '' }).run(LoadMessages.make({ box: $.model.box })),
  },
  subscriptions: () => [Subscription.make('messagesUrl', messagesUrl.changes.pipe(Stream.map(values => MessagesMessage.ReadUrl(values))))],
  view: (h, model) =>
    h.section
      .attr('data-panel-page', '')
      .attr('data-agent-mail', model.box)
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Agent messages',
          count: model.loaded && model.error === '' ? model.rows.length : undefined,
        }),
        h.div.class(panelClasses.toolbar).children(
          PanelParts.segmented(h, {
            label: 'Mailbox',
            value: model.box,
            options: boxes,
            marker: 'data-mail-box',
            onPick: box => MessagesMessage.PickedBox({ box }),
          }),
        ),
        bodyView(h, model),
      ),
})

export const Messages = MessagesNoDeps.pipe(Component.provide([LoadMessages.layer]))

export default { component: Messages, events: IslandEvents } satisfies IslandModule
