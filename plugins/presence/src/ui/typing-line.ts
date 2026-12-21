import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { Effect, Schema, Stream } from 'effect'
import { RowWatcher, type ThreadPresence } from '../contracts/views.ts'
import { Avatar } from './avatar.ts'
import { AvatarPictures } from './avatar-pictures.ts'
import { overview } from './overview.ts'
import { typingSentence, typistsOf } from './typing-words.ts'

/**
 * Who is typing in this thread's composer (plan §8.1): "Lee is typing…", "Lee and Bea are typing…", "Several people are
 * typing…", in small muted words after 16 px faces, as Slack says it. It reads the thread's row of the page's one
 * `presence.overview` stream, so it costs no stream of its own; the server already left out the reader, hidden people,
 * agents and threads the reader cannot read. It shows whether or not the draft is shared: the composer reports
 * keystrokes (`typing-beat.ts`), not the draft.
 *
 * The line is a fixed 20 px slot, held while another person is on the thread whether or not anyone types, so the
 * composer never moves as the words come and go; alone on a thread it takes no room. Slack draws it under the message
 * box; here it is the last row of the stack just above the card (`thread.composer.dock`, `{ threadId }`): the one slot
 * under the card, `thread.composer.meter`, is the usage line a phone folds behind its ⓘ, where the words would never show.
 */

/** The thread's typists as the line draws them: at most the row's faces, and how many type in all. */
export const Typing = Schema.Struct({ count: Schema.Number, typists: Schema.Array(RowWatcher) })
export type Typing = typeof Typing.Type

/** What the line knows of its thread: whether another person is there (the slot is held), and who types (null: nobody). */
export const TypingSeat = Schema.Struct({ held: Schema.Boolean, typing: Schema.NullOr(Typing) })
export type TypingSeat = typeof TypingSeat.Type

export const TypingLineMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  /** Whether the slot is held and who types in the thread now. */
  Received: { seat: TypingSeat },
  /** `participants.resolve` named the faces' colours (cobalt, green, ink) and their pictures' hashes. */
  Colored: { colors: Schema.Record(Schema.String, Schema.String), avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /** A picture was read (`''`: it could not be). */
  Pictured: { hash: Schema.String, url: Schema.String },
  /** A picture of someone typing may have changed (`ProfilePictures.changes`, M44): they are resolved again. */
  FacesChanged: {},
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

/** The typists' colours and pictures; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-typing-line/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: TypingLineMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) => AvatarPictures.resolve(client, ids).pipe(Effect.map(TypingLineMessage.Colored))
    }),
  )
}

/** One typist's picture, read once for the whole page (`avatar-pictures.ts`). */
export class LoadPicture extends Command.Service<LoadPicture>()('presence-typing-line/LoadPicture', {
  args: { hash: Schema.String },
  success: TypingLineMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hash }) => AvatarPictures.load(client, hash).pipe(Effect.map(url => TypingLineMessage.Pictured({ hash, url })))
    }),
  )
}

const same = (left: TypingSeat, right: TypingSeat) => JSON.stringify(left) === JSON.stringify(right)

/**
 * The line's seat from the thread's row: held while a person other than the reader is there (an agent never types; a
 * face past the row's three may be a person), and its typists.
 */
export const seatOf = (row: ThreadPresence | undefined): TypingSeat => {
  const typists = typistsOf(row?.watchers ?? [])
  const count = row?.typing ?? typists.length
  const held = row !== undefined && (row.watchers.some(watcher => watcher.kind !== 'agent') || row.watching > row.watchers.length)
  return { held: held || count > 0, typing: count === 0 ? null : { count, typists } }
}

/** The thread's seat, only when it changes; another face coming or going on the row redraws nothing here. */
const watch = (threadId: string) =>
  overview.pipe(
    Stream.map(answer => seatOf(answer.threads.find(each => each.thread === threadId))),
    Stream.changesWith(same),
    Stream.map(seat => TypingLineMessage.Received({ seat })),
    // Presence is a courtesy: a failed stream leaves the composer as it was.
    Stream.catchCause(() => Stream.empty),
  )

const styles = {
  // A fixed 20 px, filled or not: the composer under it never moves (Slack reserves its line the same way).
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    height: '20px',
    minWidth: 0,
    paddingInline: '1',
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: 'xs',
    lineHeight: 'none',
  }),
  said: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: '0.75',
    minWidth: 0,
    animationName: 'fade',
    animationDuration: 'base',
    '@media (prefers-reduced-motion: reduce)': { animationName: 'none' },
  }),
  faces: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center' }),
  words: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  seat: TypingSeat,
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  /** Each typist's picture hash, by participant, and each picture's URL by hash (`''` while it loads, or when it failed). */
  avatars: Schema.Record(Schema.String, Schema.String),
  pictures: Schema.Record(Schema.String, Schema.String),
})

const Def = Html.component({ name: 'PresenceTypingLine', model: Model, message: TypingLineMessage, events: IslandEvents })

export const TypingLineNoDeps = Def.make({
  init: $ => $.set({ threadId: '', seat: { held: false, typing: null }, colors: {}, asked: [], avatars: {}, pictures: {} }).run(Configure.make()),
  subscriptions: $ => {
    if ($.model.threadId === '') return []
    const people = AvatarPictures.people($.model.seat.typing?.typists ?? [])
    return [
      Subscription.make('presence-typing', $.model.threadId, watch),
      // The faces of the people typing follow their pictures (M44) only while someone types: a quiet line opens no stream.
      ...(people === '' ? [] : [Subscription.make('presence-faces', people, ids => AvatarPictures.changes(ids, TypingLineMessage.FacesChanged()))]),
    ]
  },
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Received: ($, { seat }) => {
      const colors = Avatar.unasked(seat.typing?.typists ?? [], $.model.asked)
      return $.evolve({ seat, asked: colors.asked }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    Colored: ($, { colors, avatars }) => {
      const next = AvatarPictures.unloaded($.model, avatars ?? {}, Object.keys(colors))
      return $.evolve({ colors: { ...$.model.colors, ...colors }, avatars: next.avatars, pictures: next.pictures }).run(
        ...next.hashes.map(hash => LoadPicture.make({ hash })),
      )
    },
    Pictured: ($, { hash, url }) => $.evolve({ pictures: { ...$.model.pictures, [hash]: url } }),
    FacesChanged: $ => {
      const people = AvatarPictures.people($.model.seat.typing?.typists ?? [])
      return people === '' ? $ : $.run(ResolveColors.make({ ids: AvatarPictures.idsOf(people) }))
    },
  },
  view: (h, model) => {
    const { held, typing } = model.seat
    if (!held) return h.div.attr('hidden', '')
    // The live region stays while the slot is held, so a screen reader hears the words arrive.
    const line = h.div.attr('data-presence', 'typing').attr('role', 'status').attr('aria-live', 'polite').class(styles.line)
    if (typing === null) return line.attr('data-typing', 'off')
    return line
      .attr('data-typing', 'on')
      .attr('data-count', String(typing.count))
      .children(
        h.span.class(styles.said).children(
          h.span
            .attr('aria-hidden', 'true')
            .class(styles.faces)
            .children(
              ...typing.typists.map((typist, index) =>
                h.span
                  .key(typist.participant)
                  .attr('data-typist', typist.participant)
                  .attr('data-color', model.colors[typist.participant] ?? '')
                  .attr('data-photo', AvatarPictures.urlOf(model, typist) === '' ? undefined : 'on')
                  .class(
                    classes(
                      Avatar.styles.avatar,
                      Avatar.styles.size.mark,
                      index > 0 && Avatar.styles.stacked,
                      Avatar.fillOf(typist, model.colors[typist.participant]),
                    ),
                  )
                  // A 16 px face holds one initial, under the picture when there is one.
                  .children(Avatar.initialsAt(typist, 'mark'), ...Avatar.photo(h, typist, AvatarPictures.urlOf(model, typist), 'mark')),
              ),
            ),
          h.span.attr('data-part', 'typing-words').class(styles.words).children(typingSentence(typing.typists, typing.count)),
        ),
      )
  },
})

/** The line on Effect UI: each composer reads its own thread (`local`). */
export const TypingLine = TypingLineNoDeps.pipe(Component.provide([Configure.layer, ResolveColors.layer, LoadPicture.layer], { local: true }))

export default { component: TypingLine, events: IslandEvents } satisfies IslandModule
