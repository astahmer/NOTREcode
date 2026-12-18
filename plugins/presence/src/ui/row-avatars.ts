import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { participantsResolve } from '@notrecode/participants/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Effect, Schema, Stream } from 'effect'
import { presenceOverview, type RowWatcher, ThreadPresence } from '../contracts.ts'
import { Avatar } from './avatar.ts'

/**
 * Who else is on a thread, on its row in the thread list (M11, D20, D42): the header's avatars, smaller and quieter, at
 * most three and a "+N". A slot item of `thread.row.badges`, which the thread list draws on each row with
 * `{ threadId, inPanel, selected }`; only `threadId` matters here.
 *
 * Every row follows one `presence.overview` stream (the transport shares it and replays its last answers to a row drawn
 * late), so a page of rows holds one server stream. The server already left out the reader, threads they cannot read
 * and people who hide where they are; the row draws what it is given and nothing while nobody else is there.
 */

export const RowAvatarsMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  /** This row's part of an overview: null when nobody else is on the thread. */
  Received: { presence: Schema.NullOr(ThreadPresence) },
  /** `participants.resolve` named the faces' colours (cobalt, green, ink). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String) },
})
export type RowAvatarsMessage = typeof RowAvatarsMessage.Type

/** The row's thread, read once: a host that redraws a row for another thread mounts another island. */
export class Configure extends Command.Service<Configure>()('presence-row-avatars/Configure', { args: {}, success: RowAvatarsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(RowAvatarsMessage.Configured({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** The colours of the faces named here; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-row-avatars/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: RowAvatarsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        client.invoke(participantsResolve, { ids }).pipe(
          Effect.match({
            onSuccess: answer =>
              RowAvatarsMessage.Colored({ colors: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color])) }),
            onFailure: () => RowAvatarsMessage.Colored({ colors: {} }),
          }),
        )
    }),
  )
}

/** The one overview every row follows: snapshots only, so a row drawn late takes the last one replayed. */
const overview = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceOverview, {}, { replay: true }))))

const same = (left: ThreadPresence | null, right: ThreadPresence | null) => JSON.stringify(left) === JSON.stringify(right)

/** One thread's part of the overview, only when it changes. Row presence is the lowest priority (D20): a failure is quiet. */
const watch = (threadId: string) =>
  overview.pipe(
    Stream.map(answer => answer.threads.find(row => row.thread === threadId) ?? null),
    Stream.changesWith(same),
    Stream.map(presence => RowAvatarsMessage.Received({ presence })),
    Stream.catchCause(() => Stream.empty),
  )

const styles = {
  wrap: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', color: 'fg-muted', fontSize: '2xs', whiteSpace: 'nowrap' }),
  extra: css.class({ marginLeft: 0.25, fontVariantNumeric: 'tabular-nums' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  presence: Schema.NullOr(ThreadPresence),
  /** Each face's colour, by participant; `asked` the ids already asked for. */
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
})

const Def = Html.component({ name: 'PresenceRowAvatars', model: Model, message: RowAvatarsMessage, events: IslandEvents })

/** "Ada", "Ada and Bea", "Ada, Bea and 3 more": who is here, as the tooltip and the label say it. */
const namesOf = (presence: ThreadPresence) => {
  const names = presence.watchers.map(Avatar.labelOf)
  const more = presence.watching - names.length
  const listed = more > 0 ? [...names, `${String(more)} more`] : names
  const last = listed.at(-1) ?? ''
  return listed.length < 2 ? last : `${listed.slice(0, -1).join(', ')} and ${last}`
}

export const RowAvatarsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', presence: null, colors: {}, asked: [] }).run(Configure.make()),
  subscriptions: $ => ($.model.threadId === '' ? [] : [Subscription.make('presence-row', $.model.threadId, watch)]),
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Received: ($, { presence }) => {
      const colors = Avatar.unasked(presence?.watchers ?? [], $.model.asked)
      return $.evolve({ presence, asked: colors.asked }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    Colored: ($, { colors }) => $.evolve({ colors: { ...$.model.colors, ...colors } }),
  },
  view: (h, model) => {
    const presence = model.presence
    if (presence === null || presence.watchers.length === 0) return h.span.attr('hidden', '')
    const extra = presence.watching - presence.watchers.length
    const names = namesOf(presence)
    // An agent wears its directory tile: its glyph, else its name's first letter; a person, initials.
    const face = (watcher: RowWatcher) => {
      const glyph = watcher.agent?.glyph ?? ''
      if (isMask(glyph)) return h.span.class(classes(iconMasks[glyph], Avatar.styles.glyph.row)).attr('data-glyph', glyph).attr('aria-hidden', 'true')
      return watcher.agent === null ? Avatar.initials(watcher) : watcher.agent.name.slice(0, 1).toUpperCase()
    }
    return h.span
      .attr('data-presence', 'row')
      .attr('role', 'img')
      .attr('aria-label', `Here: ${names}`)
      .attr('data-tip', `${names} ${presence.watching === 1 ? 'is' : 'are'} here`)
      .class(styles.wrap)
      .children(
        ...presence.watchers.map((watcher, index) =>
          h.span
            .key(watcher.participant)
            .attr('data-watcher', watcher.participant)
            .attr('data-color', model.colors[watcher.participant] ?? '')
            .attr('data-shape', Avatar.isAgent(watcher) ? 'square' : 'circle')
            .attr('aria-hidden', 'true')
            .class(
              classes(
                Avatar.styles.avatar,
                Avatar.styles.size.row,
                Avatar.isAgent(watcher) && Avatar.styles.agentShape,
                index > 0 && Avatar.styles.stacked,
                Avatar.fillOf(watcher, model.colors[watcher.participant]),
              ),
            )
            .children(face(watcher)),
        ),
        ...(extra > 0
          ? [
              h.span
                .attr('data-part', 'presence-extra')
                .attr('aria-hidden', 'true')
                .class(styles.extra)
                .children(`+${String(extra)}`),
            ]
          : []),
      )
  },
})

/** The avatars on Effect UI: each row reads its own thread (`local`). */
export const RowAvatars = RowAvatarsNoDeps.pipe(Component.provide([Configure.layer, ResolveColors.layer], { local: true }))

export default { component: RowAvatars, events: IslandEvents } satisfies IslandModule
