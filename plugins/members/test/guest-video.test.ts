import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Exit, Layer } from 'effect'
// The real artifacts and tweet-context plugins, by path: a package dependency would link them into members for one test.
import { artifactsPut } from '../../artifacts/src/contracts.ts'
import { artifactsPlugin } from '../../artifacts/src/plugin.ts'
import { animationsFrames } from '../../tweet-context/src/contracts.ts'
import { tweetContextPlugin } from '../../tweet-context/src/plugin.ts'
import { threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { createThread, database, root } from './harness.ts'

/**
 * `animations.frames` reads a saved video through the dispatched `artifacts.get`, so a guest who may not read the file is
 * refused by the same members guard, before any byte reaches ffmpeg. The owner's call on the same file gets past the
 * read: what stops it afterwards (these bytes are no video, ffmpeg may be missing) is a later step, never the read.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** The browser Vi opened the owner's View invitation in. */
const vi = as('guest:inv_vi:1')

const kernelOf = () =>
  makeKernelWithBus([
    threadsPlugin,
    artifactsPlugin({ expose: false, store: 'sqlite' }),
    tweetContextPlugin({ expose: false, config: { ffmpeg: ['notrecode-test-no-ffmpeg'] } }),
    makeMembersPlugin({ owners: ['root'] }),
  ])

/** The failure behind an `Exit`, as text. */
const failed = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a failure, the call succeeded') : JSON.stringify(exit.cause))

describe('a guest and a saved video (video-download vdgst001)', () => {
  it.effect('animations.frames refuses a video stored for a thread she may not read, as artifacts.get does', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const team = yield* createThread(kernel, root, 'Team roadmap')
      const invited = yield* createThread(kernel, root, 'Review')
      yield* kernel.invoke(threadsShare, { thread: invited.id, with: 'guest:inv_vi:*', rights: ['read'] }).pipe(withInvocation(root))
      const video = yield* kernel
        .invoke(artifactsPut, { text: 'the team demo, not a real video', name: 'demo.mp4', mediaType: 'video/mp4', thread: team.id })
        .pipe(withInvocation(root))
      const path = `artifact:${video.id}`

      const guest = failed(yield* Effect.exit(kernel.invoke(animationsFrames, { path }).pipe(withInvocation(vi))))
      assert.include(guest, 'artifact-unavailable', 'she is refused the read')
      assert.include(guest, 'you may not read the stored video: guest guest:inv_vi:1 has no read grant on that thread', 'the guard\u2019s reason')
      assert.include(guest, 'members/admit-guest-artifacts.get refused this call', 'and its next step')
      assert.notInclude(guest, 'notrecode-test-no-ffmpeg', 'nothing ran: the refusal comes before ffmpeg')

      const owner = failed(yield* Effect.exit(kernel.invoke(animationsFrames, { path }).pipe(withInvocation(root))))
      assert.notInclude(owner, 'OperationDenied', 'the owner is not refused')
      assert.notInclude(owner, 'artifact-unavailable', 'the owner gets past the read; a later step stops these bytes')
    }).pipe(Effect.provide(Layer.merge(database, NodeServices.layer))),
  )
})
