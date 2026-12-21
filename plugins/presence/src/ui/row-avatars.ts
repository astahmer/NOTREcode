import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Effect, Schema, Stream } from 'effect'
import { type RowWatcher, ThreadPresence } from '../contracts/views.ts'
import { Avatar } from './avatar.ts'
import { AvatarPictures } from './avatar-pictures.ts'
import { overview } from './overview.ts'
import { typingSentence, typistsOf } from './typing-words.ts'

/**
 * Who else is on a thread, on its row in the thread list (M11, D20, D42): the header's avatars, smaller and quieter, at
 * most three and a "+N". A slot item of `thread.row.badges`, which the thread list draws on each row with
 * `{ threadId, inPanel, selected }`; only `threadId` matters here.
 *
 * Every row follows one `presence.overview` stream (the transport shares it and replays its last answers to a row drawn
 * late), so a page of rows holds one server stream. The server already left out the reader, threads they cannot read
 * and people who hide where they are; the row draws what it is given and nothing while nobody else is there. Whoever
 * types in the thread's composer comes first and wears a small still dot (plan §8.2.3): motion in the navigation is noise
 * (council, 2026-12-18), and the words are the composer's typing line.
 */

export const RowAvatarsMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  /** This row's part of an overview: null when nobody else is on the thread. */
  Received: { presence: Schema.NullOr(ThreadPresence) },
  /** `participants.resolve` named the faces' colours (cobalt, green, ink) and their pictures' hashes. */
  Colored: { colors: Schema.Record(Schema.String, Schema.String), avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /** A picture was read (`''`: it could not be). */
  Pictured: { hash: Schema.String, url: Schema.String },
  /** One of the people on the row may have a new picture (M44): resolve them again. */
  FacesChanged: {},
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

/** The colours and pictures of the faces named here; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-row-avatars/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: RowAvatarsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) => AvatarPictures.resolve(client, ids).pipe(Effect.map(RowAvatarsMessage.Colored))
    }),
  )
}

/** One face's picture, read once for the whole page (`avatar-pictures.ts`). */
export class LoadPicture extends Command.Service<LoadPicture>()('presence-row-avatars/LoadPicture', {
  args: { hash: Schema.String },
  success: RowAvatarsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hash }) => AvatarPictures.load(client, hash).pipe(Effect.map(url => RowAvatarsMessage.Pictured({ hash, url })))
    }),
  )
}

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
  /** A typist's face wears a small still dot at its lower right (plan §8.2.3): no animation, so nothing for reduced motion to stop. */
  typing: css.class({
    position: 'absolute',
    right: '-3px',
    bottom: '-3px',
    width: '8px',
    height: '8px',
    boxSizing: 'border-box',
    borderRadius: 'full',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'bg',
    backgroundColor: 'accent',
  }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  presence: Schema.NullOr(ThreadPresence),
  /** Each face's colour, by participant; `asked` the ids already asked for. */
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  /** Each face's picture hash, by participant, and each picture's URL by hash (`''` while it loads, or when it failed). */
  avatars: Schema.Record(Schema.String, Schema.String),
  pictures: Schema.Record(Schema.String, Schema.String),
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
  init: $ => $.set({ threadId: '', presence: null, colors: {}, asked: [], avatars: {}, pictures: {} }).run(Configure.make()),
  subscriptions: $ => {
    if ($.model.threadId === '') return []
    const people = AvatarPictures.people($.model.presence?.watchers ?? [])
    return [
      Subscription.make('presence-row', $.model.threadId, watch),
      // Only a row with people on it follows their pictures (M44): most rows have none, and open no stream.
      ...(people === '' ? [] : [Subscription.make('presence-faces', people, ids => AvatarPictures.changes(ids, RowAvatarsMessage.FacesChanged()))]),
    ]
  },
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Received: ($, { presence }) => {
      const colors = Avatar.unasked(presence?.watchers ?? [], $.model.asked)
      return $.evolve({ presence, asked: colors.asked }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    Colored: ($, { colors, avatars }) => {
      const next = AvatarPictures.unloaded($.model, avatars ?? {}, Object.keys(colors))
      return $.evolve({ colors: { ...$.model.colors, ...colors }, avatars: next.avatars, pictures: next.pictures }).run(
        ...next.hashes.map(hash => LoadPicture.make({ hash })),
      )
    },
    Pictured: ($, { hash, url }) => $.evolve({ pictures: { ...$.model.pictures, [hash]: url } }),
    FacesChanged: $ => {
      const people = AvatarPictures.people($.model.presence?.watchers ?? [])
      return people === '' ? $ : $.run(ResolveColors.make({ ids: AvatarPictures.idsOf(people) }))
    },
  },
  view: (h, model) => {
    const presence = model.presence
    if (presence === null || presence.watchers.length === 0) return h.span.attr('hidden', '')
    const extra = presence.watching - presence.watchers.length
    const typists = typistsOf(presence.watchers)
    const typing = typists.length === 0 ? '' : `; ${typingSentence(typists, presence.typing ?? typists.length)}`
    const names = namesOf(presence)
    // An agent wears its directory tile: its glyph, else its name's first letter; a person, initials.
    const face = (watcher: RowWatcher) => {
      const glyph = watcher.agent?.glyph ?? ''
      if (isMask(glyph)) return h.span.class(classes(iconMasks[glyph], Avatar.styles.glyph.row)).attr('data-glyph', glyph).attr('aria-hidden', 'true')
      return watcher.agent === null ? Avatar.initialsAt(watcher, 'row') : Avatar.agentLetter(watcher.agent)
    }
    return h.span
      .attr('data-presence', 'row')
      .attr('role', 'img')
      .attr('aria-label', `Here: ${names}${typing}`)
      .attr('data-tip', `${names} ${presence.watching === 1 ? 'is' : 'are'} here${typing}`)
      .class(styles.wrap)
      .children(
        ...presence.watchers.map((watcher, index) =>
          h.span
            .key(watcher.participant)
            .attr('data-watcher', watcher.participant)
            .attr('data-color', model.colors[watcher.participant] ?? '')
            .attr('data-shape', Avatar.isAgent(watcher) ? 'square' : 'circle')
            .attr('data-agent-identity', watcher.agent?.identity)
            .attr('data-photo', AvatarPictures.urlOf(model, watcher) === '' ? undefined : 'on')
            .attr('data-typing', watcher.typing === true ? 'on' : undefined)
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
            .children(
              face(watcher),
              ...Avatar.photo(h, watcher, AvatarPictures.urlOf(model, watcher), 'row'),
              ...(watcher.typing === true ? [h.span.attr('data-part', 'presence-typing').class(styles.typing)] : []),
            ),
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
export const RowAvatars = RowAvatarsNoDeps.pipe(Component.provide([Configure.layer, ResolveColors.layer, LoadPicture.layer], { local: true }))

export default { component: RowAvatars, events: IslandEvents } satisfies IslandModule
