import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configDiff } from '@notrecode/config/contracts'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, FileSystem, Fiber, Path, Ref, Result } from 'effect'
import { type SignedBundle, InvalidRecord, capabilitiesAccept, capabilitiesGrant, hostingExport, hostingImport, resourcesResolve } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { as, messageCounts, startInstallation, text } from './harness.ts'

const allOperations = ['messages.send', 'messages.list', 'messages.watch'] as const

/**
 * A reply that never arrives, in the one place the ordering matters: the new host's import.
 *
 * The `around` runs after the import's implementation committed the thread and the new host record, holds the answer
 * while the test looks at the old host, then dies. The old host sees an answer it cannot decode, which is what a lost
 * reply looks like from its side; it cannot tell that the commit happened.
 */
const lostReply = (options: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void>; readonly dropped: Ref.Ref<boolean> }) =>
  definePlugin({
    id: 'fixture-drop-import-reply',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(hostingImport).around({
        name: 'drop-reply',
        wrap: next => (input: SignedBundle) =>
          Effect.gen(function* () {
            yield* next(input)
            if (yield* Ref.getAndSet(options.dropped, true)) return
            yield* Deferred.succeed(options.reached, undefined)
            yield* Deferred.await(options.release)
            return yield* Effect.die(new Error('the import reply is lost on the way back to the old host'))
          }),
      }),
    ]),
  })

/** A new host that refuses every import outright: a definite answer, so nothing was adopted. */
const refuseImport = definePlugin({
  id: 'fixture-refuse-import',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(hostingImport).around({
      name: 'refuse',
      wrap: () => () => Effect.fail(new InvalidRecord({ reason: 'this installation refuses the import', hint: 'none' })),
    }),
  ]),
})

/** Holds the export while it collects the thread settings, the step right after it reads the messages. */
const slowSettings = (options: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-slow-settings',
    version: '1.0.0',
    operations: [configDiff],
    setup: Effect.succeed([
      contribute(configDiff).impl({
        name: 'slow',
        run: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(options.reached, undefined)
            yield* Deferred.await(options.release)

            return { groups: [], count: 0 }
          }),
      }),
    ]),
  })

describe.concurrent('federation: a hosting move whose import reply is lost', () => {
  it.live('the old host keeps its fence, and a retry to the same host resends the record without a second copy', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-import-fence-' })
      const pathOf = (name: string) => path.join(directory, `${name}.sqlite`)
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const dropped = yield* Ref.make(false)
      const a = yield* startInstallation({ databasePath: pathOf('a') })
      const b = yield* startInstallation({ databasePath: pathOf('b') })
      const c = yield* startInstallation({ databasePath: pathOf('c'), plugins: [lostReply({ reached, release, dropped })] })

      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'lost reply' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('before move')] }).pipe(as(bob))

      const move = a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })
      const inFlight = yield* move.pipe(Effect.forkChild)

      // Still inside the push: C has committed, A has not heard back, and A already routes the thread to C.
      yield* Deferred.await(reached)
      const fenced = yield* a.kernel.invoke(resourcesResolve, { resource })
      assert.strictEqual(fenced._tag, 'Remote', 'A fences before it pushes: while the bundle is in flight A already routes the thread to C')
      if (fenced._tag !== 'Remote') return
      assert.deepInclude(fenced.host.record, { installation: c.did, version: 2 })
      assert.strictEqual(yield* messageCounts(pathOf('c')), 1, 'the new host committed the bundle before the reply was lost')

      yield* Deferred.succeed(release, undefined)
      const lost = yield* Effect.result(Fiber.join(inFlight))
      assert.isTrue(Result.isFailure(lost), 'A learns nothing about the commit: the answer never came back')
      if (Result.isSuccess(lost)) return
      assert.strictEqual(lost.failure._tag, 'HostUnreachable')

      // The push is ambiguous, so A keeps its fence: C may hold the thread, and a lifted fence would make a second host.
      const after = yield* a.kernel.invoke(resourcesResolve, { resource })
      assert.strictEqual(after._tag, 'Remote', 'the fence stays after a push whose outcome is unknown')
      if (after._tag !== 'Remote') return
      assert.deepInclude(after.host.record, { installation: c.did, version: 2 })

      // The retry resends the fenced record unchanged; C ignores the replay of the record that made it the host.
      const retry = yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true })
      assert.strictEqual(retry._tag, 'Exported')
      assert.deepInclude(retry._tag === 'Exported' ? retry.bundle.host.record : {}, { installation: c.did, version: 2 })
      const resolved = yield* a.kernel.invoke(resourcesResolve, { resource })
      assert.deepInclude(resolved._tag === 'Remote' ? resolved.host.record : {}, { installation: c.did, version: 2 })
      assert.deepStrictEqual(
        (yield* c.kernel.invoke(messagesList, { thread: resource })).messages.map(message => message.seq),
        [1],
        'C keeps exactly the copy it imported: the replay neither duplicates nor rolls it back',
      )
      assert.strictEqual(yield* messageCounts(pathOf('a')), 1)
      assert.strictEqual(yield* messageCounts(pathOf('b')), 0)
      assert.strictEqual(yield* messageCounts(pathOf('c')), 1)
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('a definite refusal from the new host lifts the fence, so this installation stays the host', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-import-refused-' })
      const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite') })
      const c = yield* startInstallation({ databasePath: path.join(directory, 'c.sqlite'), plugins: [refuseImport] })
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'refused' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })

      const refused = yield* Effect.result(a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true }))
      assert.isTrue(Result.isFailure(refused))
      if (Result.isSuccess(refused)) return
      assert.strictEqual(refused.failure._tag, 'InvalidRecord')
      assert.strictEqual((yield* a.kernel.invoke(resourcesResolve, { resource }))._tag, 'Local', 'a refused move leaves the thread here')
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )

  it.live('the move fences before it reads the thread, so a peer write during the export is not left behind', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-export-fence-' })
      const pathOf = (name: string) => path.join(directory, `${name}.sqlite`)
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const a = yield* startInstallation({ databasePath: pathOf('a'), plugins: [slowSettings({ reached, release })] })
      const b = yield* startInstallation({ databasePath: pathOf('b') })
      const c = yield* startInstallation({ databasePath: pathOf('c') })

      const bob = yield* b.participant('bob')
      const thread = yield* a.kernel.invoke(threadsCreate, { title: 'write during export' })
      const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
      const invitation = yield* a.kernel.invoke(capabilitiesGrant, { resource, grantee: bob.id, operations: allOperations, ttlMs: 60_000 })
      yield* b.kernel.invoke(capabilitiesAccept, invitation)
      yield* b.kernel.invoke(messagesSend, { thread: resource, parts: [text('before move')] }).pipe(as(bob))

      const inFlight = yield* a.kernel.invoke(hostingExport, { resource, to: { installation: c.did, url: c.url }, confirm: true }).pipe(Effect.forkChild)
      yield* Deferred.await(reached)
      assert.strictEqual((yield* a.kernel.invoke(resourcesResolve, { resource }))._tag, 'Remote', 'A routes the thread away before the snapshot is taken')
      yield* Effect.result(b.kernel.invoke(messagesSend, { thread: resource, parts: [text('during move')] }).pipe(as(bob)))
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual((yield* Fiber.join(inFlight))._tag, 'Exported')

      assert.strictEqual(yield* messageCounts(pathOf('a')), 1, 'no peer write landed on A after its snapshot')
      assert.strictEqual(yield* messageCounts(pathOf('c')), 1)
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )
})
