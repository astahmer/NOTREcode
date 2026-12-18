import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { participantsResolve } from '@notrecode/participants/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { Effect, Schema, Stream } from 'effect'
import { RowWatcher } from '../contracts.ts'
import { Avatar } from './avatar.ts'
import { overview } from './overview.ts'
import { typingSentence, typistsOf } from './typing-words.ts'

/**
 * Who is typing in this thread's composer (plan §8.1): "Lee is typing…", "Lee and Bea are typing…", "3 people are
 * typing…", with their faces, just above the composer (`thread.composer.dock`, `{ threadId }`). It reads the thread's
 * row of the page's one `presence.overview` stream, so it costs no stream of its own; the server already left out the
 * reader, hidden people, agents and threads the reader cannot read. It shows whether or not the draft is shared: the
 * composer reports keystrokes (`typing-beat.ts`), not the draft.
 */

/** The thread's typists as the line draws them: at most the row's faces, and how many type in all. */
export const Typing = Schema.Struct({ count: Schema.Number, typists: Schema.Array(RowWatcher) })
export type Typing = typeof Typing.Type

export const TypingLineMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  /** Who types in the thread now: null when nobody does. */
  Received: { typing: Schema.NullOr(Typing) },
  /** `participants.resolve` named the faces' colours (cobalt, green, ink). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String) },
})
export type TypingLineMessage = typeof TypingLineMessage.Type

/** The composer's thread, read once: another thread is another composer. */
export class Configure extends Command.Service<Configure>()('presence-typing-line/Configure', { args: {}, success: TypingLineMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(TypingLineMessage.Configured({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** The typists' colours; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-typing-line/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: TypingLineMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        client.invoke(participantsResolve, { ids }).pipe(
          Effect.match({
            onSuccess: answer =>
              TypingLineMessage.Colored({ colors: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color])) }),
            onFailure: () => TypingLineMessage.Colored({ colors: {} }),
          }),
        )
    }),
  )
}

const same = (left: Typing | null, right: Typing | null) => JSON.stringify(left) === JSON.stringify(right)

/** The thread's typists, only when they change; another face coming or going on the row redraws nothing here. */
const watch = (threadId: string) =>
  overview.pipe(
    Stream.map((answer): Typing | null => {
      const row = answer.threads.find(each => each.thread === threadId)
      const typists = typistsOf(row?.watchers ?? [])
      const count = row?.typing ?? typists.length
      return count === 0 ? null : { count, typists }
    }),
    Stream.changesWith(same),
    Stream.map(typing => TypingLineMessage.Received({ typing })),
    // Presence is a courtesy: a failed stream leaves the composer as it was.
    Stream.catchCause(() => Stream.empty),
  )

const styles = {
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: '1.5',
    minWidth: 0,
    paddingInline: '1',
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'tight',
    animationName: 'fade',
    animationDuration: 'base',
    '@media (prefers-reduced-motion: reduce)': { animationName: 'none' },
  }),
  faces: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center' }),
  words: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  typing: Schema.NullOr(Typing),
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
})

const Def = Html.component({ name: 'PresenceTypingLine', model: Model, message: TypingLineMessage, events: IslandEvents })

export const TypingLineNoDeps = Def.make({
  init: $ => $.set({ threadId: '', typing: null, colors: {}, asked: [] }).run(Configure.make()),
  subscriptions: $ => ($.model.threadId === '' ? [] : [Subscription.make('presence-typing', $.model.threadId, watch)]),
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Received: ($, { typing }) => {
      const colors = Avatar.unasked(typing?.typists ?? [], $.model.asked)
      return $.evolve({ typing, asked: colors.asked }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    Colored: ($, { colors }) => $.evolve({ colors: { ...$.model.colors, ...colors } }),
  },
  view: (h, model) => {
    const typing = model.typing
    if (typing === null) return h.div.attr('hidden', '')
    const sentence = typingSentence(typing.typists, typing.count)
    return h.div
      .attr('data-presence', 'typing')
      .attr('data-count', String(typing.count))
      .attr('role', 'status')
      .attr('aria-live', 'polite')
      .class(styles.line)
      .children(
        h.span
          .attr('aria-hidden', 'true')
          .class(styles.faces)
          .children(
            ...typing.typists.map((typist, index) =>
              h.span
                .key(typist.participant)
                .attr('data-typist', typist.participant)
                .attr('data-color', model.colors[typist.participant] ?? '')
                .class(
                  classes(
                    Avatar.styles.avatar,
                    Avatar.styles.size.row,
                    index > 0 && Avatar.styles.stacked,
                    Avatar.fillOf(typist, model.colors[typist.participant]),
                  ),
                )
                .children(Avatar.initials(typist)),
            ),
          ),
        h.span.attr('data-part', 'typing-words').class(styles.words).children(sentence),
      )
  },
})

/** The line on Effect UI: each composer reads its own thread (`local`). */
export const TypingLine = TypingLineNoDeps.pipe(Component.provide([Configure.layer, ResolveColors.layer], { local: true }))

export default { component: TypingLine, events: IslandEvents } satisfies IslandModule
