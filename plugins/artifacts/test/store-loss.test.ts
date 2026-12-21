import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Notices, type Notice } from '@notrecode/kernel/notices'
import { Effect, FileSystem, Layer, Option, Queue } from 'effect'
import { artifactsPut } from '../src/contracts.ts'
import { alice, artifactsKernel, scratch, type Scratch } from './harness.ts'

const bootWithNotices = (dir: Scratch) =>
  Effect.gen(function* () {
    const raised = yield* Queue.unbounded<Notice>()
    const notices = Layer.succeed(Notices, { raise: notice => Queue.offer(raised, notice).pipe(Effect.asVoid) })
    yield* artifactsKernel({ scratch: dir }).pipe(Effect.provide(notices))
    return yield* Queue.take(raised).pipe(Effect.timeoutOption('2 seconds'))
  })

const seeded = Effect.gen(function* () {
  const dir = yield* scratch
  const kernel = yield* artifactsKernel({ scratch: dir })
  yield* kernel.invoke(artifactsPut, { text: 'first', pinned: true })
  yield* kernel.invoke(artifactsPut, { text: 'second', pinned: true })
  yield* kernel.invoke(artifactsPut, { text: 'third', pinned: true })

  return dir
})

describe('the lost artifact store notice', () => {
  it.live('is raised at start when the store directory is gone but the catalog still lists artifacts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* seeded
      yield* fs.remove(dir.root, { recursive: true })
      const notice = yield* bootWithNotices(dir)
      assert.isTrue(Option.isSome(notice), 'a store wiped under a populated catalog is reported')
      const line = Option.getOrThrow(notice).line
      assert.include(line, '3 of 3')
      assert.include(line, dir.root)
      assert.strictEqual(line.split('\n').length, 1)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is raised when the store was recreated with only newer files in it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* seeded
      yield* fs.remove(dir.join('artifacts', 'sha256'), { recursive: true })
      const kernel = yield* artifactsKernel({ scratch: dir })
      yield* kernel.invoke(artifactsPut, { text: 'written after the loss', pinned: true })
      const notice = yield* bootWithNotices(dir)
      assert.isTrue(Option.isSome(notice))
      assert.include(Option.getOrThrow(notice).line, '3 of 4')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stays quiet for an intact store and for an empty catalog', () =>
    Effect.gen(function* () {
      const intact = yield* bootWithNotices(yield* seeded)
      assert.isTrue(Option.isNone(intact), 'every listed artifact has its file')
      const fresh = yield* bootWithNotices(yield* scratch)
      assert.isTrue(Option.isNone(fresh), 'nothing stored, nothing lost')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
