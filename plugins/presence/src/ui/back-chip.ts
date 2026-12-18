import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes } from '@notrecode/web-plugin/design'
import { Effect, Schema, Stream } from 'effect'
import { FollowBack } from './follow-back.ts'

/**
 * "← Back to where I was" (M22): a small chip floating at the top of the thread view the follow left the page on, for
 * 10 s after a follow stops, whatever stopped it. A press opens the thread the follower was on and reveals the message
 * they were at (the same reveal Here now's row makes), or puts the scroll back; a press anywhere else, Escape or the
 * 10 s take it down. In `thread.rail`, as Present's bar is, so it never sits over the composer; it floats over the
 * thread's top instead of pushing it down.
 */

/** The phone width (`watching.ts`'s). */
const narrowQuery = '(max-width: 767px)'

const Place = Schema.Struct({ thread: Schema.String, messageId: Schema.NullOr(Schema.String), scrollTop: Schema.Number })
const Offer = Schema.Struct({ place: Place, shownIn: Schema.String, id: Schema.Number })

export const BackChipMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  /** The page's offer now; null for none. */
  Offered: { offer: Schema.NullOr(Offer) },
  Pressed: {},
  /** The 10 s ran out. */
  Expired: {},
  /** A press anywhere but the chip, or Escape. */
  PressedElsewhere: {},
  Closed: {},
  WidthChanged: { narrow: Schema.Boolean },
})
export type BackChipMessage = typeof BackChipMessage.Type

/** The chip's thread, read once: another thread is another chip. */
export class Configure extends Command.Service<Configure>()('presence-back-chip/Configure', { args: {}, success: BackChipMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(BackChipMessage.Configured({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** Takes the offer down for every thread view. */
export class Close extends Command.Service<Close>()('presence-back-chip/Close', { args: { id: Schema.Number }, success: BackChipMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(({ id }) => FollowBack.close(id).pipe(Effect.as(BackChipMessage.Closed()))))
}

/** Puts a thread with no message to name back at its scroll, once its view is drawn. */
export class RestoreScroll extends Command.Service<RestoreScroll>()('presence-back-chip/RestoreScroll', { args: { place: Place }, success: BackChipMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(({ place }) => FollowBack.restoreScroll(place).pipe(Effect.as(BackChipMessage.Closed()))))
}

const styles = {
  /** No height of its own: the chip floats over the thread's top rather than pushing it down. */
  anchor: css.class({ position: 'relative', flex: 'none', height: '0px', zIndex: 20 }),
  chip: css.class({
    position: 'absolute',
    top: '8px',
    left: '50%',
    transform: 'translateX(-50%)',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    boxShadow: 'raised',
    color: 'fg',
    fontFamily: 'sans',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    // A 44 px target around a 32 px chip, at every width: it is reached for in a hurry.
    _before: { content: '""', position: 'absolute', top: '50%', left: '50%', width: 'max(100%, 44px)', height: '44px', transform: 'translate(-50%, -50%)' },
  }),
  /** The chip takes one of these (one atomic class never overrides another): 32 px at a desk, a thumb's 44 px on a phone. */
  wide: css.class({ height: '32px', paddingInline: 1.5, fontSize: 'xs' }),
  narrow: css.class({ height: '44px', paddingInline: 2, fontSize: 'sm' }),
  arrow: css.class({ color: 'fg-muted' }),
}

const Model = Schema.Struct({ threadId: Schema.String, offer: Schema.NullOr(Offer), narrow: Schema.Boolean })

const Def = Html.component({ name: 'PresenceBackChip', model: Model, message: BackChipMessage, events: IslandEvents })

/** The offer this thread view draws: the page's, when the follow left the page on this thread. */
const shownHere = (model: typeof Model.Type) => (model.offer !== null && model.threadId !== '' && model.offer.shownIn === model.threadId ? model.offer : null)

export const BackChipNoDeps = Def.make({
  init: $ => $.set({ threadId: '', offer: null, narrow: false }).run(Configure.make()),
  subscriptions: $ => {
    const offer = shownHere($.model)
    return [
      $.model.threadId === ''
        ? false
        : Subscription.make('back-offers', $.model.threadId, () => FollowBack.offers.pipe(Stream.map(next => BackChipMessage.Offered({ offer: next })))),
      offer !== null && Subscription.make('back-expiry', offer.id, () => FollowBack.expiry.pipe(Stream.map(() => BackChipMessage.Expired()))),
      offer !== null &&
        Subscription.make('back-elsewhere', offer.id, () => FollowBack.pressedElsewhere.pipe(Stream.map(() => BackChipMessage.PressedElsewhere()))),
      HtmlSubscription.onMediaQuery(narrowQuery, narrow => BackChipMessage.WidthChanged({ narrow })),
    ]
  },
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Offered: ($, { offer }) => $.evolve({ offer }),
    // Back: the thread the follower was on, then the message they were at (Here now's jump), or the scroll.
    Pressed: $ => {
      const offer = shownHere($.model)
      if (offer === null) return $
      const { place } = offer
      const gone = $.evolve({ offer: null }).run(Close.make({ id: offer.id }))
      const open = IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: place.thread } })
      if (place.messageId !== null)
        return gone.emit(open, IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: place.messageId } }))
      return gone.emit(open).run(RestoreScroll.make({ place }))
    },
    Expired: $ => {
      const offer = shownHere($.model)
      return offer === null ? $ : $.evolve({ offer: null }).run(Close.make({ id: offer.id }))
    },
    PressedElsewhere: $ => {
      const offer = shownHere($.model)
      return offer === null ? $ : $.evolve({ offer: null }).run(Close.make({ id: offer.id }))
    },
    Closed: $ => $,
    WidthChanged: ($, { narrow }) => $.evolve({ narrow }),
  },
  view: (h, model) => {
    const offer = shownHere(model)
    if (offer === null) return h.div.attr('data-presence', 'back-chip').attr('hidden', '')
    return h.div
      .attr('data-presence', 'back-chip')
      .attr('role', 'status')
      .class(styles.anchor)
      .children(
        h.button
          .attr('type', 'button')
          .attr('data-part', 'back-chip')
          .attr('aria-label', 'Back to where I was before following')
          .class(classes(styles.chip, model.narrow ? styles.narrow : styles.wide))
          .on('click', BackChipMessage.Pressed())
          .children(h.span.attr('aria-hidden', 'true').class(styles.arrow).children('←'), 'Back to where I was'),
      )
  },
})

/** The chip on Effect UI: each thread body draws its own (`local`). */
export const BackChip = BackChipNoDeps.pipe(Component.provide([Configure.layer, Close.layer, RestoreScroll.layer], { local: true }))

export default { component: BackChip, events: IslandEvents } satisfies IslandModule
