import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes } from '@notrecode/web-plugin/design'
import { Effect, Schema, Stream } from 'effect'
import { Avatar } from './avatar.ts'
import { BarPress, PresentBarState, PresentPage } from './present.ts'

/**
 * Present's bar (M12, spotlight): one 32 px line under the thread's header, in the conversation's row there
 * (`thread.rail`'s region, before the rail), so it never scrolls away and never covers the composer. Everyone else reads "Sam is presenting" with
 * Follow and Ignore in Sam's colour; the presenter reads "Presenting · N following" with a Stop that is always in sight
 * (Escape is never the only way out); a Present while someone else presents asks "Take over from Sam?". After 8 s it
 * shrinks to a chip in the header.
 *
 * A thin view: the thread's watching chip knows its people, colours and follows and says which bar to draw
 * (`PresentPage.showBar`); each press goes back to it (`PresentPage.pressBar`), which does what the people list does.
 */

/** The phone width (`watching.ts`'s): each press grows to 44 px. */
const narrowQuery = '(max-width: 767px)'

export const PresentBarMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  /** The bar the thread's chip asks for now; null for none. */
  Changed: { bar: Schema.NullOr(PresentBarState) },
  Pressed: { press: BarPress },
  Handed: {},
  WidthChanged: { narrow: Schema.Boolean },
})
export type PresentBarMessage = typeof PresentBarMessage.Type

/** The bar's thread, read once: another thread is another bar. */
export class Configure extends Command.Service<Configure>()('presence-present-bar/Configure', { args: {}, success: PresentBarMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(PresentBarMessage.Configured({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** Hands a press to the thread's watching chip. */
export class Press extends Command.Service<Press>()('presence-present-bar/Press', {
  args: { thread: Schema.String, press: BarPress },
  success: PresentBarMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ thread, press }) => PresentPage.pressBar(thread, press).pipe(Effect.as(PresentBarMessage.Handed()))))
}

/** The bar now, then each change the thread's chip makes. */
const watch = (threadId: string) =>
  Stream.concat(
    Stream.sync(() => PresentPage.barNow(threadId)),
    PresentPage.barChanges(threadId),
  ).pipe(Stream.map(bar => PresentBarMessage.Changed({ bar })))

const tones = {
  cobalt: { edge: css.class({ borderLeftColor: 'accent' }), fill: css.class({ backgroundColor: 'accent-subtle' }), ink: css.class({ color: 'accent-ink' }) },
  green: { edge: css.class({ borderLeftColor: 'success' }), fill: css.class({ backgroundColor: 'success-subtle' }), ink: css.class({ color: 'success-ink' }) },
  ink: { edge: css.class({ borderLeftColor: 'fg' }), fill: css.class({ backgroundColor: 'bg-muted' }), ink: css.class({ color: 'fg' }) },
}

const styles = {
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    boxSizing: 'border-box',
    height: '32px',
    minWidth: 0,
    paddingLeft: 1.25,
    paddingRight: 0.5,
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'tight',
  }),
  /** The presenter's own bar is in the page's accent: it is this person's presentation, not someone's colour. */
  self: css.class({ borderLeftColor: 'accent', backgroundColor: 'accent-subtle' }),
  /** A bar with no colour to wear (one atomic class never overrides another, so each bar takes one of these). */
  plain: css.class({ borderLeftColor: 'border-strong', backgroundColor: 'bg-muted' }),
  words: css.class({ flex: '1', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  who: css.class({ fontWeight: 'medium' }),
  muted: css.class({ color: 'fg-muted' }),
  dot: css.class({ display: 'inline-block', flex: 'none', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'danger' }),
  actions: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.5 }),
  button: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    height: '24px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderRadius: 'md',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  /** Each press takes one of these: the move the bar offers, or the other one. */
  primary: css.class({ borderColor: 'accent', backgroundColor: 'accent', color: 'accent-fg', _hover: { backgroundColor: 'accent' } }),
  secondary: css.class({ borderColor: 'border-strong', backgroundColor: 'bg', color: 'fg', _hover: { backgroundColor: 'bg-hover' } }),
  /** At phone width each press is 44 px tall and at least as wide; the bar stays 32 px. */
  narrow: css.class({
    _before: { content: '""', position: 'absolute', top: '50%', left: '50%', width: 'max(100%, 44px)', height: '44px', transform: 'translate(-50%, -50%)' },
  }),
}

const Model = Schema.Struct({ threadId: Schema.String, bar: Schema.NullOr(PresentBarState), narrow: Schema.Boolean })

const Def = Html.component({ name: 'PresencePresentBar', model: Model, message: PresentBarMessage, events: IslandEvents })

export const PresentBarNoDeps = Def.make({
  init: $ => $.set({ threadId: '', bar: null, narrow: false }).run(Configure.make()),
  subscriptions: $ => [
    $.model.threadId === '' ? false : Subscription.make('present-bar', $.model.threadId, watch),
    HtmlSubscription.onMediaQuery(narrowQuery, narrow => PresentBarMessage.WidthChanged({ narrow })),
  ],
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Changed: ($, { bar }) => $.evolve({ bar }),
    Pressed: ($, { press }) => $.run(Press.make({ thread: $.model.threadId, press })),
    Handed: $ => $,
    WidthChanged: ($, { narrow }) => $.evolve({ narrow }),
  },
  view: (h, model) => {
    const bar = model.bar
    if (bar === null) return h.div.attr('data-presence', 'present-bar').attr('hidden', '')
    const tone = bar.role !== 'presenter' && Avatar.isPersonColor(bar.color) ? tones[bar.color] : null
    const button = (part: string, label: string, text: string, press: BarPress, options: { readonly primary?: boolean; readonly follow?: boolean }) =>
      h.button
        .attr('type', 'button')
        .attr('data-part', part)
        .attr('aria-label', label)
        // A press that starts or stops a follow must not end the follow it starts (`web/follow.ts`).
        .attr('data-follow-control', options.follow === true ? '' : undefined)
        .class(classes(styles.button, options.primary === true ? styles.primary : styles.secondary, model.narrow && styles.narrow))
        .on('click', PresentBarMessage.Pressed({ press }))
        .children(text)
    const who = (text: string) =>
      h.span
        .attr('data-part', 'present-who')
        .class(classes(styles.who, tone !== null && tone.ink))
        .children(text)
    const line = (() => {
      switch (bar.role) {
        case 'viewer':
          return {
            words: [who(bar.who), ' is presenting'],
            actions: [
              button('present-follow', `Follow ${bar.who}`, 'Follow', 'follow', { primary: true, follow: true }),
              button('present-ignore', `Ignore ${bar.who}’s presentation`, 'Ignore', 'ignore', {}),
            ],
          }
        case 'presenter':
          return {
            words: [
              h.span.attr('data-part', 'present-label').class(styles.who).children('Presenting'),
              h.span.class(styles.muted).children(' · '),
              h.span
                .attr('data-part', 'present-count')
                .class(styles.muted)
                .children(`${String(bar.following)} following`),
            ],
            actions: [button('present-stop', 'Stop presenting', 'Stop', 'stop', { primary: true, follow: true })],
          }
        case 'ask':
          return {
            words: ['Take over from ', who(bar.who), '?'],
            actions: [
              button('present-take-over', `Take over from ${bar.who}`, 'Take over', 'take-over', { primary: true }),
              button('present-cancel', 'Cancel', 'Cancel', 'cancel', {}),
            ],
          }
      }
    })()
    return h.div
      .attr('data-presence', 'present-bar')
      .attr('data-role', bar.role)
      .attr('data-color', bar.color)
      .attr('role', bar.role === 'ask' ? 'alert' : 'status')
      .class(classes(styles.bar, ...(bar.role === 'presenter' ? [styles.self] : tone === null ? [styles.plain] : [tone.edge, tone.fill])))
      .children(
        ...(bar.role === 'presenter' ? [h.span.attr('aria-hidden', 'true').class(styles.dot)] : []),
        h.span
          .attr('data-part', 'present-words')
          .class(styles.words)
          .children(...line.words),
        h.span.class(styles.actions).children(...line.actions),
      )
  },
})

/** The bar on Effect UI: each thread body draws its own (`local`). */
export const PresentBar = PresentBarNoDeps.pipe(Component.provide([Configure.layer, Press.layer], { local: true }))

export default { component: PresentBar, events: IslandEvents } satisfies IslandModule
