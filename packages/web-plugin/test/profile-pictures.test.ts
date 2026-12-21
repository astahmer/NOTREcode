import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { Effect, Fiber, Option, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { KernelClient } from '../src/client.ts'
import { ProfilePictures } from '../src/profile-pictures.ts'

/**
 * M31: a comment's author and a team member show their profile picture only when the profile `participants.resolve`
 * answers is the same person: the same installation and not an agent. An id the host also knows from a peer, an agent,
 * a person without a picture, a refused read and a picture that cannot be read all answer no picture, so the face stays
 * the one drawn before.
 */

const profile = (participant: string, installation: string | null, hash: string | null, kind = 'human') => ({
  participant,
  installation,
  kind,
  name: participant,
  defaultName: participant,
  source: 'default',
  nickname: null,
  color: 'blue',
  avatar: hash === null ? null : { hash, mediaType: 'image/png' },
  initials: participant.slice(0, 2).toUpperCase(),
  updatedAt: null,
  handle: null,
})

/** The picture a `participants.avatar` read asks for. */
const hashOf = Schema.decodeUnknownSync(Schema.Struct({ hash: Schema.String }))

/** One call the fake connection was asked. */
interface Asked {
  readonly operation: string
  readonly input: unknown
}

/** A page connection whose resolve answers `profiles`, and whose picture reads answer bytes except for `broken`. */
const client = (options: {
  readonly profiles: ReadonlyArray<ReturnType<typeof profile>> | 'refused' | (() => ReadonlyArray<ReturnType<typeof profile>>)
  readonly asked?: Array<Asked>
  /** What `participants.watch` streams; without it the page cannot reach it (an older server), as before M41. */
  readonly changes?: Stream.Stream<unknown, unknown>
  readonly watched?: Array<unknown>
}) =>
  KernelClient.of({
    participant: { id: 'sam', kind: 'human' },
    invoke: () => Effect.die('pictures are read by operation id'),
    invokeById: (operation, input) => {
      options.asked?.push({ operation, input })
      if (operation === 'participants.resolve')
        return options.profiles === 'refused'
          ? Effect.fail(new OperationDenied({ operationId: operation, by: 'guard', reason: 'not allowed' }))
          : Effect.succeed({ profiles: typeof options.profiles === 'function' ? options.profiles() : options.profiles })
      const { hash } = hashOf(input)
      return hash.startsWith('broken')
        ? Effect.fail(new OperationDenied({ operationId: operation, by: 'guard', reason: 'no such picture' }))
        : Effect.succeed({ mediaType: 'image/png', base64: hash })
    },
    stream: (operation, input) => {
      if (operation.id !== 'participants.watch' || options.changes === undefined) return Stream.die('no watch')
      options.watched?.push(input)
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

/** How many profile reads `asked` holds. */
const resolvesIn = (asked: ReadonlyArray<Asked>) => asked.filter(entry => entry.operation === 'participants.resolve').length

/** Lets the page's fibers run until `done` holds: the readiness signal, in place of a fixed wait. */
const until = (done: () => boolean) => Effect.yieldNow.pipe(Effect.repeat({ until: done }))

/**
 * Says a picture was saved on this page and lets the page signals settle on the test clock, again until `done` holds: a
 * save said before a watch listens is heard by nobody, and a watch listens only once it has made its first read.
 */
const savedUntil = (done: () => boolean) => ProfilePictures.changed.pipe(Effect.andThen(TestClock.adjust('100 millis')), Effect.repeat({ until: done }))

describe('ProfilePictures.faces', () => {
  it.effect('keys each picture by person and installation, and keeps only the profile of that same person', () =>
    Effect.gen(function* () {
      const asked: Array<Asked> = []
      const faces = yield* ProfilePictures.faces(
        client({
          asked,
          profiles: [
            profile('sam', null, 'faces-sam'),
            profile('ada', 'did:key:zAda', 'faces-ada'),
            // A local `lee` the host also knows from a peer: resolve answers the peer's row, not this person's.
            profile('lee', 'did:key:zOther', 'faces-lee'),
            profile('bea', null, null),
            profile('agent:builder', null, 'faces-agent', 'agent'),
            profile('kim', null, 'broken-kim'),
          ],
        }),
        [
          { id: 'sam', installation: null },
          { id: 'ada', installation: 'did:key:zAda' },
          { id: 'lee', installation: null },
          { id: 'bea', installation: null },
          { id: 'agent:builder', installation: null },
          { id: 'kim', installation: null },
          { id: 'sam', installation: null },
        ],
      )
      assert.deepStrictEqual(faces, { 'sam@': 'data:image/png;base64,faces-sam', 'ada@did:key:zAda': 'data:image/png;base64,faces-ada' })
      // One resolve for every distinct id, asked as a read.
      assert.deepStrictEqual(asked[0], { operation: 'participants.resolve', input: { ids: ['sam', 'ada', 'lee', 'bea', 'agent:builder', 'kim'] } })
      assert.strictEqual(ProfilePictures.keyOf({ id: 'ada', installation: 'did:key:zAda' }), 'ada@did:key:zAda')
    }),
  )

  it.effect('answers no picture when the profiles cannot be read, and asks nothing for nobody', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* ProfilePictures.faces(client({ profiles: 'refused' }), [{ id: 'sam', installation: null }]), {})
      const asked: Array<Asked> = []
      assert.deepStrictEqual(yield* ProfilePictures.faces(client({ profiles: [], asked }), []), {})
      assert.deepStrictEqual(asked, [])
    }),
  )

  // The answer an island draws from: the whole set for these people, so a removed picture goes; nothing on a refusal.
  it.live('watch answers each read whole, and answers nothing when the profiles cannot be read, so the faces drawn stay', () =>
    Effect.gen(function* () {
      const people = [
        { id: 'sam', installation: null },
        { id: 'bea', installation: null },
      ]
      // The first answer only: the watch then waits for the next time the pictures may have changed.
      const first = (connection: KernelClient['Service']) =>
        ProfilePictures.watch(people, pictures => pictures).stream.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.timeoutOption('200 millis'),
          Effect.provideService(KernelClient, connection),
        )
      assert.deepStrictEqual(
        yield* first(client({ profiles: [profile('sam', null, 'watch-sam'), profile('bea', null, null)] })),
        Option.some([{ 'sam@': 'data:image/png;base64,watch-sam' }]),
      )
      // Sam removed his picture: the read answers nobody, which is what the island draws next.
      assert.deepStrictEqual(yield* first(client({ profiles: [profile('sam', null, null), profile('bea', null, null)] })), Option.some([{}]))
      assert.deepStrictEqual(yield* first(client({ profiles: 'refused' })), Option.none())
    }),
  )

  // M37: a picture changed while a card is open shows there without reopening it. A save on this page (the profile
  // settings) signals every open watch at once; the person coming back to the page (focus, a shown tab) reads again too.
  it.effect('watch reads again when a picture is saved on this page, and only then', () =>
    Effect.gen(function* () {
      let hash: string | null = 'live-1'
      const asked: Array<Asked> = []
      const connection = client({ asked, profiles: () => [profile('sam', null, hash)] })
      const answers = yield* ProfilePictures.watch([{ id: 'sam', installation: null }], pictures => pictures).stream.pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(KernelClient, connection),
        Effect.forkChild,
      )
      const resolves = () => resolvesIn(asked)
      yield* until(() => resolves() >= 1)
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(resolves(), 1, 'nothing changed, nothing is read again')
      hash = 'live-2'
      yield* savedUntil(() => resolves() >= 2)
      hash = null
      yield* savedUntil(() => resolves() >= 3)
      assert.deepStrictEqual(yield* Fiber.join(answers), [{ 'sam@': 'data:image/png;base64,live-1' }, { 'sam@': 'data:image/png;base64,live-2' }, {}])
    }),
  )

  // M41 (D108): another person's new picture shows at once on every open surface. The server tells the page each time
  // a person it shows changes their profile; the subscription's own first event is the read the watch already made.
  it.effect('watch reads again each time participants.watch says a person it shows changed, and asks only for those people', () =>
    Effect.gen(function* () {
      let hash: string | null = 'stream-1'
      const asked: Array<Asked> = []
      const watched: Array<unknown> = []
      const changes = yield* Queue.unbounded<unknown>()
      const connection = client({ asked, watched, changes: Stream.fromQueue(changes), profiles: () => [profile('sam', null, hash)] })
      const answers = yield* ProfilePictures.watch([{ id: 'sam', installation: null }], pictures => pictures).stream.pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.provideService(KernelClient, connection),
        Effect.forkChild,
      )
      const resolves = () => resolvesIn(asked)
      yield* until(() => resolves() >= 1)
      yield* Queue.offer(changes, { changed: [] })
      // Ready once the watch has taken the subscription's first event off the stream.
      yield* Effect.yieldNow.pipe(Effect.andThen(Queue.size(changes)), Effect.repeat({ until: size => size === 0 }))
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(resolves(), 1, 'the subscription’s first event is not a change')
      assert.deepStrictEqual(watched, [{ ids: ['sam'] }])
      hash = 'stream-2'
      yield* Queue.offer(changes, { changed: ['sam'] })
      yield* until(() => resolves() >= 2)
      hash = null
      yield* Queue.offer(changes, { changed: ['sam'] })
      assert.deepStrictEqual(yield* Fiber.join(answers), [{ 'sam@': 'data:image/png;base64,stream-1' }, { 'sam@': 'data:image/png;base64,stream-2' }, {}])
    }),
  )

  it.effect('watch falls back to the focus re-read when participants.watch is not served, and still reads once', () =>
    Effect.gen(function* () {
      const asked: Array<Asked> = []
      const connection = client({ asked, changes: Stream.fail('OperationNotFound'), profiles: [profile('sam', null, 'fallback-sam')] })
      const answers = yield* ProfilePictures.watch([{ id: 'sam', installation: null }], pictures => pictures).stream.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(KernelClient, connection),
        Effect.forkChild,
      )
      yield* until(() => resolvesIn(asked) >= 1)
      yield* savedUntil(() => resolvesIn(asked) >= 2)
      assert.deepStrictEqual(yield* Fiber.join(answers), [{ 'sam@': 'data:image/png;base64,fallback-sam' }, { 'sam@': 'data:image/png;base64,fallback-sam' }])
    }),
  )

  // M44: surfaces that read profiles with their own resolve (the timeline's authors, a row's creator face, Here now)
  // follow the same signal as `watch`: no initial event (they read already), then one per change from the server, a
  // picture saved here or the person back on the page, so a new picture redraws with no reload.
  it.effect('changes signals each change participants.watch reports and a picture saved here, never the subscription’s first event', () =>
    Effect.gen(function* () {
      const watched: Array<unknown> = []
      const changes = yield* Queue.unbounded<unknown>()
      const connection = client({ watched, changes: Stream.fromQueue(changes), profiles: [] })
      let signalled = 0
      const signals = yield* ProfilePictures.changes(['sam', 'ada', 'sam']).pipe(
        Stream.tap(() => Effect.sync(() => signalled++)),
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(KernelClient, connection),
        Effect.forkChild,
      )
      yield* Queue.offer(changes, { changed: [] })
      yield* Queue.offer(changes, { changed: ['ada'] })
      yield* until(() => signalled >= 1)
      yield* savedUntil(() => signalled >= 2)
      assert.strictEqual((yield* Fiber.join(signals)).length, 2)
      assert.deepStrictEqual(watched, [{ ids: ['sam', 'ada'] }], 'each id once')
    }),
  )

  it.effect('changes falls back to the page signals on a server without participants.watch, and asks nothing for nobody', () =>
    Effect.gen(function* () {
      const watched: Array<unknown> = []
      const connection = client({ watched, changes: Stream.fail('OperationNotFound'), profiles: [] })
      let signalled = 0
      const signal = yield* ProfilePictures.changes(['sam']).pipe(
        Stream.tap(() => Effect.sync(() => signalled++)),
        Stream.take(1),
        Stream.runCollect,
        Effect.provideService(KernelClient, connection),
        Effect.forkChild,
      )
      yield* savedUntil(() => signalled >= 1)
      assert.strictEqual((yield* Fiber.join(signal)).length, 1)
      const none: Array<unknown> = []
      const nobody = client({ watched: none, changes: Stream.make({ changed: [] }), profiles: [] })
      yield* ProfilePictures.changes([]).pipe(
        Stream.take(1),
        Stream.runDrain,
        Effect.provideService(KernelClient, nobody),
        Effect.timeout('30 millis'),
        Effect.ignore,
      )
      assert.deepStrictEqual(none, [], 'no ids, no subscription')
    }),
  )
})
