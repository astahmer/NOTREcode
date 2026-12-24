import { Subscription } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { encodedOperation } from '@notrecode/transport/client'
import { Deferred, Duration, Effect, Option, Queue, Schema, Stream } from 'effect'
import { KernelClient } from './client.ts'
import { pageShown } from './visibility.ts'

/**
 * A person's profile picture wherever a plugin draws their face outside presence (owner 2026-12-20: "il y a des zones où
 * il y a pas l'avatar personnalisé"): the Share sheet's people with access. The face keeps its initials under the
 * picture, so a person without one, a refused read or a picture still loading draws what it drew before.
 *
 * `participants.resolve` names each person's picture by its content hash; `load` reads the bytes with
 * `participants.avatar` once per hash per page, shared by every island that asks (a changed picture is a new hash). Read
 * by operation id, so this package needs no dependency on the participants plugin.
 *
 * `faces` (M31) is for a face drawn from a participant id and the installation it came from (a comment's author, a team
 * member): it keeps a picture only when the profile resolve answers is that same person, so a local `lee` never wears
 * the picture of a peer's `lee`, and an agent keeps its own look.
 *
 * `watch` (M37) reads again whenever a picture may have changed, so an open card or panel follows a new picture without
 * being reopened: each time the server says one of its people changed their profile (`participants.watch`, M41/D108),
 * a picture saved on this page (`changed`, which the profile settings run) and the person coming back to the page (its
 * window focused, its tab shown). The last two are the whole signal on a server that does not serve the stream (an
 * older one) and catch a change written by another process. A re-read is one `participants.resolve`; an unchanged
 * picture is not fetched again (its hash is the same).
 */

type Client = KernelClient['Service']

const decodePicture = Schema.decodeUnknownEffect(Schema.Struct({ mediaType: Schema.String, base64: Schema.String }))

/** The page's pictures by hash, each read's one answer; a read that failed answers `''` and is forgotten. */
const pictures = new Map<string, Deferred.Deferred<string>>()

/** The picture behind `hash` as a `data:` URL, `''` when it cannot be read: read once per page, shared by every island. */
const load = (client: Client, hash: string): Effect.Effect<string> =>
  Effect.suspend(() => {
    const known = pictures.get(hash)
    if (known !== undefined) return Deferred.await(known)
    const answer = Deferred.makeUnsafe<string>()
    pictures.set(hash, answer)
    return client.invokeById('participants.avatar', { hash }, { readOnly: true, keep: true }).pipe(
      Effect.flatMap(decodePicture),
      Effect.map(bytes => `data:${bytes.mediaType};base64,${bytes.base64}`),
      Effect.orElseSucceed(() => ''),
      Effect.onExit(exit =>
        Effect.sync(() => {
          const url = exit._tag === 'Success' ? exit.value : ''
          if (url === '') pictures.delete(hash)
          Deferred.doneUnsafe(answer, Effect.succeed(url))
        }),
      ),
    )
  })

/** What `faces` reads of `participants.resolve`'s answer: who each profile is, and the hash of its picture. */
const decodeProfiles = Schema.decodeUnknownEffect(
  Schema.Struct({
    profiles: Schema.Array(
      Schema.Struct({
        participant: Schema.String,
        installation: Schema.NullOr(Schema.String),
        kind: Schema.String,
        avatar: Schema.NullOr(Schema.Struct({ hash: Schema.String })),
      }),
    ),
  }),
)

/** A face to find: a participant id and the installation it belongs to, `null` for one of this installation. */
export interface Person {
  readonly id: string
  readonly installation: string | null
}

/** The most ids one `participants.resolve` takes. */
const maxIds = 200

const keyOf = (person: Person) => `${person.id}@${person.installation ?? ''}`

/**
 * The pictures of `people` as `data:` URLs by `keyOf`: one resolve for their ids, then each picture once per page. A
 * profile counts only for the person it is about: the same installation (resolve answers the caller's own profile for
 * the caller's id and a peer's announced one before a local default) and not an agent. No picture or a picture that
 * cannot be read answers no key; profiles that cannot be read at all (a refused resolve, no participants plugin) fail,
 * so `watch` can tell "nobody has a picture now" from "nothing was learned".
 */
const read = (client: Client, people: ReadonlyArray<Person>): Effect.Effect<Record<string, string>, unknown> => {
  const wanted = new Set(people.map(keyOf))
  const ids = [...new Set(people.map(person => person.id))].slice(0, maxIds)
  if (ids.length === 0) return Effect.succeed({})
  return client.invokeById('participants.resolve', { ids }, { readOnly: true }).pipe(
    Effect.flatMap(decodeProfiles),
    Effect.flatMap(answer =>
      Effect.forEach(
        answer.profiles.flatMap(profile => {
          const key = keyOf({ id: profile.participant, installation: profile.installation })
          return profile.avatar === null || profile.kind === 'agent' || !wanted.has(key) ? [] : [[key, profile.avatar.hash] as const]
        }),
        ([key, hash]) => Effect.map(load(client, hash), url => [key, url] as const),
        { concurrency: 4 },
      ),
    ),
    Effect.map(found => Object.fromEntries(found.filter(([, url]) => url !== ''))),
  )
}

/** Each open `watch`'s wake-up for a picture saved on this page. */
const savedHere = new Set<() => void>()

/** Each time a picture saved on this page was saved: every open `watch` reads again. */
const saved: Stream.Stream<void> = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const wake = () => {
        Queue.offerUnsafe(queue, undefined)
      }
      savedHere.add(wake)
      return wake
    }),
    wake => Effect.sync(() => savedHere.delete(wake)),
  ),
)

/** Tells every open `watch` on this page that a picture may have changed (the profile settings saved one). */
const changed: Effect.Effect<void> = Effect.sync(() => {
  for (const wake of savedHere) wake()
})

/** A focus and a shown tab both fire when the person comes back: one read for the pair. */
const settle = Duration.millis(100)

/** When a watch reads again: a picture saved here, or the person back on the page, settled into one signal per burst. */
const again: Stream.Stream<void> = Stream.merge(saved, pageShown).pipe(Stream.debounce(settle))

/**
 * Once the server listens for `people`, then each time it says one of them changed their profile (D108): a read made on
 * the first signal misses no change after it. `refused` stands in on a server that cannot serve it (an older one, the
 * participants plugin off).
 */
const signalled = (client: Client, people: ReadonlyArray<string>, refused: Stream.Stream<void>): Stream.Stream<void> => {
  const ids = [...new Set(people)].slice(0, maxIds)
  return ids.length === 0
    ? Stream.empty
    : client.stream(encodedOperation('participants.watch', 'subscription'), { ids }).pipe(
        Stream.as(undefined),
        Stream.catchCause(() => refused),
        Stream.orElseIfEmpty(() => refused),
      )
}

/** Each change alone, for a surface that made its own read: the signal that the server listens is left out. */
const changedThere = (client: Client, people: ReadonlyArray<string>) => signalled(client, people, Stream.empty).pipe(Stream.drop(1))

/** `read`, with profiles that cannot be read answering no picture, so every face stays the one drawn before. */
const faces = (client: Client, people: ReadonlyArray<Person>): Effect.Effect<Record<string, string>> =>
  read(client, people).pipe(Effect.orElseSucceed(() => ({})))

const styles = {
  /** The face the picture covers: its box clips the picture to its shape. */
  holder: css.class({ position: 'relative', overflow: 'hidden' }),
  /** Absolute, so the face keeps its size with or without it; `alt=""` draws nothing when it fails, never a broken icon. */
  photo: css.class({
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    pointerEvents: 'none',
    userSelect: 'none',
  }),
  /** A picture in a line of text (a byline, a row's name): a 20px round face, the comment card's (M31). */
  face: css.class({
    display: 'inline-block',
    flex: 'none',
    alignSelf: 'center',
    verticalAlign: 'middle',
    width: '20px',
    height: '20px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
  }),
}

export class ProfilePictures {
  static readonly styles = styles

  static readonly load = load

  /** The key `faces` answers a person's picture under: their id and their installation. */
  static readonly keyOf = keyOf

  static readonly faces = faces

  /**
   * Tells every open `watch` on this page to read again: run it after a picture is saved here (the profile settings do),
   * so a card or panel already open shows the new picture at once.
   */
  static readonly changed = changed

  /**
   * `faces` as an island's Subscription: it reads while the island shows those people's faces, keyed by who they are, so
   * a new person reads again. It reads once at the start and again whenever a picture may have changed (the server says
   * one of them changed, `changed`, the person back on the page), so an open card follows a new picture without being
   * reopened. The pictures arrive as
   * `toMessage`, the whole answer for these people: an island replaces what it had, so a picture its person removed
   * goes on the next read rather than staying until the page reloads. A refused read answers nothing, so the faces an
   * island already drew stay.
   */
  static readonly watch = <Msg>(people: ReadonlyArray<Person>, toMessage: (pictures: Record<string, string>) => Msg) =>
    Subscription.make(
      'profile-pictures',
      people.flatMap(person => [person.id, person.installation]),
      deps =>
        Stream.unwrap(
          Effect.gen(function* () {
            const client = yield* KernelClient

            const pairs: Array<Person> = []
            for (let index = 0; index + 1 < deps.length; index += 2) {
              const id = deps[index]
              const installation = deps[index + 1]
              if (typeof id === 'string') pairs.push({ id, installation: typeof installation === 'string' ? installation : null })
            }
            return Stream.merge(
              again,
              signalled(
                client,
                pairs.map(person => person.id),
                // Not served here: one read, then the page signals alone.
                Stream.make(undefined),
              ),
            ).pipe(
              Stream.mapEffect(() => Effect.option(read(client, pairs))),
              Stream.filter(Option.isSome),
              Stream.map(answer => answer.value),
            )
          }),
        ).pipe(Stream.map(toMessage)),
    )

  /**
   * When a picture of one of `ids` may have changed, for a surface that reads profiles with its own resolve (the
   * timeline's authors, a thread row's creator face, Here now, M44): the signals `watch` reads again on, without its
   * first read. Each time the server says one of them changed (`participants.watch`), a picture is saved on this page,
   * or the person comes back to it; on a server that does not serve the stream, the last two alone, as before. No ids,
   * no signal. The surface re-reads its own profiles on each, so a new picture redraws with no reload.
   */
  static readonly changes = (ids: ReadonlyArray<string>): Stream.Stream<void, never, KernelClient> =>
    ids.length === 0
      ? Stream.empty
      : Stream.unwrap(
          Effect.gen(function* () {
            const client = yield* KernelClient

            return Stream.merge(again, changedThere(client, ids))
          }),
        )

  /**
   * A person's picture before their name in a line of text (a discussion's byline, an inbox row, a settings row), drawn
   * only once it is read: until then, and without one, the line is the name alone, as before (D89). Hidden from assistive
   * tech, since the name beside it says who it is.
   */
  static readonly face = <M>(h: Html.Tags<M>, url: string | undefined) =>
    url === undefined || url === ''
      ? null
      : h.span
          .class(`${styles.face} ${styles.holder}`)
          .attr('aria-hidden', 'true')
          .attr('data-part', 'face')
          .children(...ProfilePictures.photo(h, url))

  /** The picture over a face's initials (the face carries `styles.holder`), or nothing without one. */
  static readonly photo = <M>(h: Html.Tags<M>, url: string | undefined) =>
    url === undefined || url === '' ? [] : [h.img.attr('src', url).attr('alt', '').attr('draggable', 'false').attr('data-part', 'photo').class(styles.photo)]
}
