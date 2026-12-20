import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { Effect, Stream } from 'effect'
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

/** A page connection whose resolve answers `profiles`, and whose picture reads answer bytes except for `broken`. */
const client = (options: { readonly profiles: ReadonlyArray<ReturnType<typeof profile>> | 'refused'; readonly asked?: Array<unknown> }) =>
  KernelClient.of({
    participant: { id: 'sam', kind: 'human' },
    invoke: () => Effect.die('pictures are read by operation id'),
    invokeById: (operation, input) => {
      options.asked?.push({ operation, input })
      if (operation === 'participants.resolve')
        return options.profiles === 'refused'
          ? Effect.fail(new OperationDenied({ operationId: operation, by: 'guard', reason: 'not allowed' }))
          : Effect.succeed({ profiles: options.profiles })
      const hash = (input as { readonly hash: string }).hash
      return hash.startsWith('broken')
        ? Effect.fail(new OperationDenied({ operationId: operation, by: 'guard', reason: 'no such picture' }))
        : Effect.succeed({ mediaType: 'image/png', base64: hash })
    },
    stream: () => Stream.die('no watch'),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

describe('ProfilePictures.faces', () => {
  it.effect('keys each picture by person and installation, and keeps only the profile of that same person', () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = []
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
      const asked: Array<unknown> = []
      assert.deepStrictEqual(yield* ProfilePictures.faces(client({ profiles: [], asked }), []), {})
      assert.deepStrictEqual(asked, [])
    }),
  )

  // The answer an island draws from: the whole set for these people, so a removed picture goes; nothing on a refusal.
  it.effect('watch answers each read whole, and answers nothing when the profiles cannot be read, so the faces drawn stay', () =>
    Effect.gen(function* () {
      const people = [
        { id: 'sam', installation: null },
        { id: 'bea', installation: null },
      ]
      const run = (connection: KernelClient['Service']) =>
        ProfilePictures.watch(people, pictures => pictures).stream.pipe(Stream.runCollect, Effect.provideService(KernelClient, connection))
      assert.deepStrictEqual(yield* run(client({ profiles: [profile('sam', null, 'watch-sam'), profile('bea', null, null)] })), [
        { 'sam@': 'data:image/png;base64,watch-sam' },
      ])
      // Sam removed his picture: the read answers nobody, which is what the island draws next.
      assert.deepStrictEqual(yield* run(client({ profiles: [profile('sam', null, null), profile('bea', null, null)] })), [{}])
      assert.deepStrictEqual(yield* run(client({ profiles: 'refused' })), [])
    }),
  )
})
