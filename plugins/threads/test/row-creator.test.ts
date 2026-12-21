import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect, Fiber, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type CreatorRead, readCreators } from '../src/ui/row-creator.ts'

/**
 * M44: a thread row's creator face follows a new picture with no reload. The list reads its creators' profiles once,
 * then again each time the server says one of them changed (`participants.watch`) or a picture is saved on this page;
 * a server without the stream keeps the page signals (focus, a save here) alone.
 */

const profile = (participant: string, hash: string | null) => ({
  participant,
  name: participant,
  kind: 'human',
  initials: participant.slice(0, 2).toUpperCase(),
  color: 'cobalt',
  avatar: hash === null ? null : { hash },
})

/** The picture a `participants.avatar` read asks for. */
const hashOf = Schema.decodeUnknownSync(Schema.Struct({ hash: Schema.String }))

const client = (options: { readonly hash: () => string | null; readonly changes: Stream.Stream<unknown, unknown>; readonly watched: Array<unknown> }) =>
  KernelClient.of({
    participant: { id: 'sam', kind: 'human' },
    invoke: () => Effect.die('creators are read by operation id'),
    invokeById: (operation, input) =>
      operation === 'participants.resolve'
        ? Effect.succeed({ profiles: [profile('lee', options.hash())] })
        : Effect.succeed({ mediaType: 'image/png', base64: hashOf(input).hash }),
    stream: (operation, input) => {
      if (operation.id !== 'participants.watch') return Stream.die('no such stream')
      options.watched.push(input)
      // SAFETY: the fake answers what each case streams, whatever the operation's own output type; `stream` is generic
      // in that type, so a fake serving several operations cannot name it.
      return options.changes as Stream.Stream<never>
    },
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const avatarOf = (read: CreatorRead) => (read._tag === 'faces' ? (read.faces['lee']?.avatar ?? null) : `picture ${read.hash}`)

/** Lets the page's fibers run until `done` holds: the readiness signal, in place of a fixed wait. */
const until = (done: () => boolean) => Effect.yieldNow.pipe(Effect.repeat({ until: done }))

describe('a row’s creator face', () => {
  it.effect('reads the creators again when participants.watch says one changed, and loads the new picture', () =>
    Effect.gen(function* () {
      let hash: string | null = 'row-1'
      const watched: Array<unknown> = []
      const changes = yield* Queue.unbounded<unknown>()
      let seen = 0
      const reads = yield* readCreators('lee').pipe(
        Stream.tap(() => Effect.sync(() => seen++)),
        Stream.take(5),
        Stream.runCollect,
        Effect.provideService(KernelClient, client({ hash: () => hash, changes: Stream.fromQueue(changes), watched })),
        Effect.forkChild,
      )
      yield* until(() => seen >= 2)
      yield* Queue.offer(changes, { changed: [] })
      // Ready once the list has taken the subscription's first event off the stream.
      yield* Effect.yieldNow.pipe(Effect.andThen(Queue.size(changes)), Effect.repeat({ until: size => size === 0 }))
      hash = 'row-2'
      yield* Queue.offer(changes, { changed: ['lee'] })
      yield* until(() => seen >= 4)
      hash = null
      yield* Queue.offer(changes, { changed: ['lee'] })
      assert.deepStrictEqual((yield* Fiber.join(reads)).map(avatarOf), ['row-1', 'picture row-1', 'row-2', 'picture row-2', null])
      assert.deepStrictEqual(watched, [{ ids: ['lee'] }])
    }),
  )

  it.effect('falls back to the page signals on a server without participants.watch', () =>
    Effect.gen(function* () {
      let seen = 0
      const reads = yield* readCreators('lee').pipe(
        Stream.tap(() => Effect.sync(() => seen++)),
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(KernelClient, client({ hash: () => 'row-1', changes: Stream.fail('OperationNotFound'), watched: [] })),
        Effect.forkChild,
      )
      yield* until(() => seen >= 2)
      // A save said before the list listens is heard by nobody: say it again, letting the page signals settle on the test
      // clock, until the list reads again.
      yield* ProfilePictures.changed.pipe(Effect.andThen(TestClock.adjust('100 millis')), Effect.repeat({ until: () => seen >= 3 }))
      assert.deepStrictEqual((yield* Fiber.join(reads)).map(avatarOf), ['row-1', 'picture row-1', 'row-1'])
    }),
  )
})
