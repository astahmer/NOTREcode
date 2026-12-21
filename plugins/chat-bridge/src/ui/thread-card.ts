import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schedule, Schema, Stream } from 'effect'
import { ChatCatchUpInput, ChatGuestRights, ChatThreadState, chatBridgeCatchUp, chatBridgeGuests, chatBridgeThread } from '../contracts.ts'
import { guestsSentence, guestsSwitch, ChatPlatform } from './guests-switch.ts'

const Action = ChatCatchUpInput.fields.action
export const Message = UiSchema.TaggedEnum({
  Mounted: { thread: Schema.String },
  Loaded: { state: ChatThreadState },
  Choose: { action: Action },
  Decided: { through: Schema.String },
  PickGuests: { rights: ChatGuestRights },
  GuestsSet: { rights: ChatGuestRights },
  Failed: { message: Schema.String },
})

export class Mount extends Command.Service<Mount>()('bridge-thread/Mount', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(Effect.map(IslandParams, params => () => Effect.succeed(Message.Mounted({ thread: params.threadId ?? '' }))))
}

export class Decide extends Command.Service<Decide>()('bridge-thread/Decide', { args: ChatCatchUpInput.fields, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        client.invoke(chatBridgeCatchUp, input).pipe(
          Effect.match({
            onFailure: error => Message.Failed({ message: describeError(error) }),
            onSuccess: () => Message.Decided({ through: input.through }),
          }),
        ),
    ),
  )
}

/**
 * Sets what Discord guests may do on this thread (M50; only Turn off before). Off stops admitting new people, and those
 * already admitted keep their share until it is revoked in Share; Comment also narrows guests admitted with queue.
 */
export class SetGuests extends Command.Service<SetGuests>()('bridge-thread/SetGuests', {
  args: { thread: Schema.String, rights: ChatGuestRights },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client => input =>
        client.invoke(chatBridgeGuests, input).pipe(
          Effect.match({
            onFailure: error => Message.Failed({ message: describeError(error) }),
            onSuccess: result => Message.GuestsSet({ rights: result.rights }),
          }),
        ),
    ),
  )
}

const Model = Schema.Struct({ thread: Schema.String, state: Schema.NullOr(ChatThreadState), busy: Schema.Boolean, error: Schema.String })
const styles = {
  card: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 1,
    paddingInline: 1.5,
    paddingBlock: 0.5,
    border: 'default',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
  }),
  actions: css.class({ display: 'flex', gap: 0.5 }),
  button: css.class({
    minHeight: '32px',
    paddingInline: 1,
    border: 'default',
    borderRadius: 'sm',
    color: 'fg',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  guests: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, flexBasis: '100%', justifyContent: 'space-between' }),
  muted: css.class({ color: 'fg-muted' }),
  run: css.class({ backgroundColor: 'bg-inverse', color: 'fg-inverse', _hover: { backgroundColor: 'fg-muted' } }),
}

const Def = Html.component({ name: 'ChatBridgeThreadCard', model: Model, message: Message, events: IslandEvents })
export const ThreadCardNoDeps = Def.make({
  init: $ => $.set({ thread: '', state: null, busy: false, error: '' }).run(Mount.make()),
  subscriptions: ({ model }) => [
    model.thread === ''
      ? false
      : Subscription.make('bridge-state', model.thread, thread =>
          Stream.unwrap(
            KernelClient.use(client =>
              Effect.succeed(Stream.fromEffectSchedule(client.invoke(chatBridgeThread, { thread }).pipe(Effect.result), Schedule.spaced('5 seconds'))),
            ),
          ).pipe(
            Stream.filterMap(value => value),
            Stream.map(state => Message.Loaded({ state })),
          ),
        ),
  ],
  update: {
    Mounted: ($, value) => $.evolve({ thread: value.thread }),
    Loaded: ($, value) => $.evolve({ state: value.state }),
    Choose: ($, value) => {
      const offer = $.model.state?.offer
      if ($.model.busy || offer === null || offer === undefined) return $.evolve({})
      return $.evolve({ busy: true, error: '' }).run(Decide.make({ thread: $.model.thread, through: offer.through, action: value.action }))
    },
    Decided: ($, value) => {
      const state = $.model.state
      return $.evolve({ busy: false, state: state !== null && state.offer?.through === value.through ? { ...state, offer: null } : state })
    },
    PickGuests: ($, { rights }) =>
      $.model.busy || $.model.state?.guests === rights
        ? $.evolve({})
        : $.evolve({ busy: true, error: '' }).run(SetGuests.make({ thread: $.model.thread, rights })),
    GuestsSet: ($, { rights }) => {
      const state = $.model.state
      return $.evolve({ busy: false, state: state === null ? null : { ...state, guests: rights } })
    },
    Failed: ($, value) => $.evolve({ busy: false, error: value.message }),
  },
  view: (h, model) => {
    const platform = ChatPlatform.label(model.state?.platform)
    const pause = model.state?.pause
    if (pause != null)
      return h.div
        .class(styles.card)
        .attr('role', 'status')
        .attr('data-chat-bridge', 'paused')
        .children(`⏸ ${platform} answers paused by ${pause.pausedBy}${pause.until === null ? '' : ` until ${new Date(pause.until).toLocaleString()}`}`)
    const offer = model.state?.offer
    const guests = model.state?.guests ?? 'off'
    // Multiplayer M45 (D116): guests are off by default. M50: who may share the thread gets the switch, in every state;
    // anyone else sees only a sentence once guests are on, and nothing while they are off — exactly as before.
    const switchable = model.state?.guestsSwitch === true
    const guestsOn = guests !== 'off'
    const guestLine =
      !guestsOn && !switchable
        ? []
        : h.div
            .class(styles.guests)
            .attr('data-chat-guests', guests)
            .children(
              h.span
                .attr('role', 'status')
                .class(guestsOn ? '' : styles.muted)
                .children(guestsSentence(guests, platform)),
              switchable && guestsSwitch(h, { value: guests, platform, onPick: rights => Message.PickGuests({ rights }) }),
            )
    if (offer == null && model.error === '' && !guestsOn && !switchable) return h.span.attr('hidden', '')
    return h.div
      .class(styles.card)
      .attr('data-chat-bridge', offer == null ? 'guests' : 'offer')
      .children(
        offer == null
          ? []
          : [
              h.span.attr('role', 'status').children(`${offer.count} ${platform} ${offer.count === 1 ? 'message' : 'messages'} to catch up on`),
              h.div.class(styles.actions).children(
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: Message.Choose({ action: 'run' }) })
                  .attr('data-chat-action', 'run')
                  .class(styles.button, styles.run)
                  .children('Run'),
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: Message.Choose({ action: 'dismiss' }) })
                  .attr('data-chat-action', 'dismiss')
                  .class(styles.button)
                  .children('Dismiss'),
              ),
            ],
        guestLine,
        model.error === '' ? [] : h.span.attr('role', 'alert').children(model.error),
      )
  },
})

export default {
  component: ThreadCardNoDeps.pipe(Component.provide([Mount.layer, Decide.layer, SetGuests.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
