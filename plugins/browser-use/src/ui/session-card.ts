import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { askCard } from '@notrecode/web-plugin/ask-card'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { Notice } from '@notrecode/web-plugin/notice'
import { Effect, Schema, Stream } from 'effect'
import { ChromeSession, chromeSession, BrowserUse } from '../contracts.ts'

/**
 * What an agent does in the person's Chrome, above the composer of its thread, on the desktop and the phone: at work,
 * asking them, waiting for them in the tab, or stopped and why. The one place a question is answered and a stop lifted.
 */
const Step = Schema.Union([
  Schema.TaggedStruct('Answer', { id: Schema.Int, answer: Schema.Literals(['yes', 'no']) }),
  Schema.TaggedStruct('Stop', {}),
  Schema.TaggedStruct('GoOn', {}),
])

export const SessionCardMessage = UiSchema.TaggedEnum({
  Loaded: { session: ChromeSession },
  ReadFailed: { message: Schema.String },
  Pressed: { step: Step },
  Dismissed: {},
  Done: {},
  StepFailed: { message: Schema.String },
})

export class TakeStep extends Command.Service<TakeStep>()('browser-use/session-card/TakeStep', {
  args: { step: Step },
  success: SessionCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const { threadId = '' } = yield* IslandParams
      const settled = Effect.match({
        onSuccess: () => SessionCardMessage.Done(),
        onFailure: (error: unknown) => SessionCardMessage.StepFailed({ message: describeError(error) }),
      })

      return ({ step }) => {
        if (step._tag === 'Answer') return settled(client.invoke(BrowserUse.answer, { threadId, id: step.id, answer: step.answer }))
        return step._tag === 'Stop' ? settled(client.invoke(BrowserUse.stop, { threadId })) : settled(client.invoke(BrowserUse.goOn, { threadId }))
      }
    }),
  )
}

const followed = Stream.unwrap(
  IslandParams.use(({ threadId = '' }) =>
    Effect.map(KernelClient, client =>
      threadId === ''
        ? Stream.empty
        : LiveRead.follow({
            opensWithWord: true,
            changes: changeEvents({ watch: [watchOf(BrowserUse.watch, { retried: true })] }),
            read: Effect.map(client.invoke(chromeSession, { threadId }), ({ session }) => SessionCardMessage.Loaded({ session })),
            failed: error => SessionCardMessage.ReadFailed({ message: describeError(error) }),
          }),
    ),
  ),
)

const Model = Schema.Struct({ session: ChromeSession, dismissed: Schema.Boolean, busy: Schema.Boolean, error: Schema.String })
type Model = typeof Model.Type

const cardBase = {
  boxSizing: 'border-box',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 1,
  padding: 1.5,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'md',
  backgroundColor: 'bg',
  color: 'fg',
  fontSize: 'sm',
} as const

const styles = {
  dock: css.class({ '&[data-empty="true"]': { display: 'none' } }),
  /** Nothing is asked: a quiet edge, and the words beside their buttons where there is room. */
  quiet: css.class(cardBase),
  words: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, flex: '1 1 18rem', minWidth: 0 }),
  asking: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  head: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0 }),
  dot: css.class({
    flex: 'none',
    width: '7px',
    height: '7px',
    borderRadius: 'full',
    backgroundColor: 'fg-subtle',
    marginTop: 0.75,
    '&[data-live]': { backgroundColor: 'accent' },
  }),
  title: css.class({ margin: 0, minWidth: 0, fontWeight: 'semibold', overflowWrap: 'anywhere' }),
  /** Under the title, past its mark. */
  line: css.class({ margin: 0, paddingInlineStart: '15px', color: 'fg-muted', overflowWrap: 'anywhere', whiteSpace: 'pre-line' }),
  /** What a yes covers, in the ink of the question: the last thing read before the answer. */
  scope: css.class({ margin: 0, marginTop: 0.5, paddingInlineStart: '15px', overflowWrap: 'anywhere' }),
  warning: css.class({ margin: 0, paddingInlineStart: '15px', color: 'warning-ink', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  actions: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    // Under the words, past the mark.
    paddingInlineStart: '15px',
    phone: { '& button': { minHeight: '44px' } },
    touch: { '& button': { minHeight: '44px' } },
  }),
  /** On a phone the answers share one row evenly, and what does more than answer stands under a line. */
  answer: css.class({ phone: { flex: '1 1 0' } }),
  apart: css.class({
    marginInlineStart: 'auto',
    phone: {
      display: 'flex',
      flexBasis: '100%',
      marginInlineStart: 0,
      paddingTop: 1,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      '& button': { flex: '1 1 auto' },
    },
  }),
}

const Def = Html.component({ name: 'ChromeSessionCard', model: Model, message: SessionCardMessage, events: IslandEvents })

const pressed = (step: typeof Step.Type) => SessionCardMessage.Pressed({ step })

interface CardAction {
  readonly label: string
  readonly onPress: typeof SessionCardMessage.Type
  readonly primary?: boolean
  /** At the far end: it does more than answer the question beside it. */
  readonly apart?: boolean
}

const stopIt: CardAction = { label: 'Stop using Chrome', onPress: pressed({ _tag: 'Stop' }) }

const isHidden = ({ session, dismissed }: Model) => session._tag === 'None' || (session._tag === 'Ended' && dismissed)

/** One card for every state: amber and marked while it waits on the person (the shared ask card), quiet otherwise. */
const cardOf = Def.fragment(
  (
    h,
    card: {
      readonly look: 'asks' | 'live' | 'ended'
      readonly title: string
      readonly warning?: string
      readonly detail: string
      readonly scope?: string
      readonly actions: ReadonlyArray<CardAction>
      readonly busy: boolean
    },
  ) => {
    const asks = card.look === 'asks'
    const buttonOf = (action: CardAction) =>
      h.button
        .attr('type', 'button')
        .attr('data-card-action', action.label)
        .disabled(card.busy)
        .class(classes(action.primary === true ? buttonClasses.primarySm : buttonClasses.secondarySm, asks && action.apart !== true && styles.answer))
        .on('click', action.onPress)
        .children(action.label)
    return h.div
      .attr('role', 'status')
      .class(asks ? askCard.card : styles.quiet)
      .children(
        h.div.class(asks ? styles.asking : styles.words).children(
          h.div.class(styles.head).children(
            h.span
              .class(asks ? askCard.mark : styles.dot)
              .attr('data-live', card.look === 'live' ? '' : undefined)
              .attr('aria-hidden', 'true'),
            h.p.class(styles.title).children(card.title),
          ),
          card.warning !== undefined && card.warning !== '' && h.p.class(styles.warning).attr('data-part', 'warning').children(card.warning),
          card.detail !== '' && h.p.class(styles.line).children(card.detail),
          card.scope !== undefined && h.p.class(styles.scope).attr('data-part', 'scope').children(card.scope),
        ),
        h.div
          .class(styles.actions)
          .children(...card.actions.map(action => (action.apart === true ? h.div.class(styles.apart).children(buttonOf(action)) : buttonOf(action)))),
      )
  },
)

const contentOf = Def.fragment((h, model: Model) => {
  const { session, busy, error } = model
  if (session._tag === 'None' || isHidden(model)) return null
  if (error !== '')
    return Notice.view(h, {
      marker: 'browser-use',
      busy,
      tone: 'danger',
      text: `${error} To stop the agent at once, press Cancel in the bar at the top of Chrome.`,
      actions: [stopIt],
    })
  if (session._tag === 'Asking')
    return cardOf(h, {
      look: 'asks',
      busy,
      title: session.question,
      warning: session.warning,
      detail: session.detail,
      scope: session.scope,
      actions: [
        // Nothing is the easy choice when it may pay or send: both answers weigh the same.
        { label: session.yes, primary: session.warning === '', onPress: pressed({ _tag: 'Answer', id: session.id, answer: 'yes' }) },
        { label: 'No', onPress: pressed({ _tag: 'Answer', id: session.id, answer: 'no' }) },
        ...(session.begins ? [] : [{ ...stopIt, apart: true }]),
      ],
    })
  if (session._tag === 'HandedOver')
    return cardOf(h, {
      look: 'asks',
      busy,
      title: 'The agent gave you its tab in Chrome',
      detail: `${session.reason} Press Continue there when you are done.`,
      actions: [stopIt],
    })
  if (session._tag === 'Ended')
    return cardOf(h, {
      look: 'ended',
      busy,
      title: 'The agent can no longer use your Chrome',
      detail: `${session.reason.slice(0, 1).toUpperCase()}${session.reason.slice(1)}.`,
      actions: [
        { label: 'Let it use Chrome again', onPress: pressed({ _tag: 'GoOn' }) },
        { label: 'Dismiss', onPress: SessionCardMessage.Dismissed() },
      ],
    })
  return cardOf(h, {
    look: 'live',
    busy,
    title: `The agent is using your Chrome${session.site === '' ? '' : ` on ${session.site}`}`,
    detail: `In a tab of its own.${session.note === '' ? '' : ` ${session.note}`}`,
    actions: [stopIt],
  })
})

export const SessionCardNoDeps = Def.make({
  init: $ => $.set({ session: { _tag: 'None' }, dismissed: false, busy: false, error: '' }),
  update: {
    Loaded: ($, { session }) => $.evolve({ session, error: '', busy: false, dismissed: $.model.dismissed && session._tag === 'Ended' }),
    ReadFailed: ($, { message }) => $.evolve({ error: message }),
    Pressed: ($, { step }) => ($.model.busy ? $ : $.evolve({ busy: true }).run(TakeStep.make({ step }))),
    Dismissed: $ => $.evolve({ dismissed: true }),
    Done: $ => $.evolve({ busy: false, error: '' }),
    StepFailed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  subscriptions: () => [Subscription.make('session', [], () => followed)],
  view: (h, model) =>
    h.div
      .attr('data-browser-use', model.session._tag)
      // A thread without a session draws no box, so the stack keeps no gap for it.
      .attr('data-empty', isHidden(model) ? 'true' : 'false')
      // Twice the room while it waits on a person, or a phone hides the buttons under the fold.
      .attr('data-dock-approval', model.session._tag === 'Asking' ? '' : undefined)
      .class(styles.dock)
      .children(contentOf(h, model)),
})

export const SessionCard = SessionCardNoDeps.pipe(Component.provide([TakeStep.layer], { local: true }))

export default { component: SessionCard, events: IslandEvents } satisfies IslandModule
