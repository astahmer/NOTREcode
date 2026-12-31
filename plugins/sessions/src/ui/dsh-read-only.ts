import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema, Stream } from 'effect'
import { sessionsDshWatch } from '../contracts.ts'

/**
 * A DSH session's composer place (`thread.composer`, standing in for the card on a `dsh:` thread): the thread is DSH's,
 * read here and answered in DSH, so one line in the card's place says so and links to the session in DSH's GUI
 * (`link`, from `sessions.dshGuiUrl`), led by DSH's working state while it runs a turn (`sessions.dshWatch` for this
 * session). The shell's own "View only" line is the model: the card's
 * height and inset, quiet words, no field (Google Docs' "View only" bar, GitHub's locked-conversation notice).
 */

export const ReadOnlyMessage = UiSchema.TaggedEnum({
  Configured: { thread: Schema.String },
  Read: { link: Schema.String, working: Schema.Boolean },
})

/** The line's thread, read once from the slot's params. */
export class ConfigureLine extends Command.Service<ConfigureLine>()('dsh-read-only/Configure', { args: {}, success: ReadOnlyMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(ReadOnlyMessage.Configured({ thread: params['threadId'] ?? '' }))
    }),
  )
}

/** The session's DSH link and whether DSH works on it now, again each time DSH writes it; an unreadable one keeps the words. */
const following = (thread: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(sessionsDshWatch, { thread })))).pipe(
    Stream.map(answer => ReadOnlyMessage.Read({ link: answer.sessions[0]?.link ?? '', working: answer.sessions[0]?.working === true })),
    Stream.catch(() => Stream.empty),
  )

const styles = {
  // A narrow line wraps between its phrases, never inside one ("Open in" / "DSH").
  line: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.25,
    minHeight: '44px',
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  icon: css.class({ flex: 'none' }),
  words: css.class({ whiteSpace: 'nowrap' }),
  dot: css.class({ color: 'fg-subtle' }),
  // While DSH works on the turn, the line starts with DSH's working state: a pulsing accent dot and its words.
  working: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, color: 'fg', whiteSpace: 'nowrap' }),
  pulse: css.class({
    flex: 'none',
    width: '6px',
    height: '6px',
    borderRadius: 'round',
    backgroundColor: 'accent',
    animation: 'pulse 1.4s ease-in-out infinite',
  }),
  link: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '32px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    color: 'accent-ink',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    textDecoration: 'none',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: 'tap' },
  }),
}

const Model = Schema.Struct({ thread: Schema.String, link: Schema.String, working: Schema.Boolean })

export const dshReadOnlyComponent = Html.component({ name: 'DshReadOnly', model: Model, message: ReadOnlyMessage, events: IslandEvents }).make({
  init: $ => $.set({ thread: '', link: '', working: false }).run(ConfigureLine.make()),
  update: {
    Configured: ($, { thread }) => $.evolve({ thread }),
    Read: ($, { link, working }) => $.evolve({ link, working }),
  },
  subscriptions: $ => ($.model.thread === '' ? [] : [Subscription.make('dsh-session', $.model.thread, following)]),
  view: (h, model) =>
    h.p
      .class(styles.line)
      .attr('data-dsh-read-only', '')
      .attr('data-working', String(model.working))
      .attr('role', 'status')
      .children(
        model.working
          ? h.span.class(styles.working).children(h.span.class(styles.pulse).attr('aria-hidden', 'true'), 'DSH is working')
          : h.span.class(`${iconMasks.eye} ${styles.icon}`).attr('aria-hidden', 'true'),
        model.working && h.span.class(styles.dot).attr('aria-hidden', 'true').children('·'),
        h.span.class(styles.words).children('DSH session that only reads'),
        model.link !== '' && h.span.class(styles.dot).attr('aria-hidden', 'true').children('·'),
        model.link !== '' &&
          h.a
            .class(styles.link)
            .attr('href', model.link)
            .attr('target', '_blank')
            .attr('rel', 'noopener noreferrer')
            .attr('data-dsh-open', '')
            .children('Open in DSH', h.span.class(iconMasks.arrowRight).attr('aria-hidden', 'true')),
      ),
})

export default {
  component: dshReadOnlyComponent.pipe(Component.provide([ConfigureLine.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
