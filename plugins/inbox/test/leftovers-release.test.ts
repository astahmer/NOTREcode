import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversDeclare, leftoversList, leftoversPreview, leftoversRemove } from '@notrecode/leftovers/contracts'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { threadsArchive } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { inboxArchive, inboxGet } from '../src/contracts.ts'
import { makeInboxPlugin } from '../src/index.ts'
import {
  alice,
  aliceRef,
  bob,
  bobRef,
  createThread,
  database,
  fixtureKinds,
  listInbox,
  notify,
  startRun,
  takeUntil,
  upsertedByKind,
  watchInbox,
} from './harness.ts'

/**
 * Thread cleanup, slice 2c: a notification a thread declared is released through the inbox, by archiving it (never
 * deleting it), and only when it is the remover's own row of that very thread that asks nothing of them.
 */

describe('thread cleanup: inbox release', () => {
  it.live("archives the remover's own notification of the thread, and keeps any other row it named", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-inbox-release-' })
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        fixtureKinds(),
        makeInboxPlugin({}),
        leftoversPlugin({ home: path.join(home, 'home'), kinds: ['owned'] }),
      ])
      const thread = (yield* createThread(kernel)).id
      const other = (yield* createThread(kernel, { title: 'Other' })).id
      const inbox = yield* watchInbox(kernel)

      const own = yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'own', thread })
      const archivedAlready = yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'archived', thread })
      yield* kernel.invoke(inboxArchive, { ids: [archivedAlready.id] }).pipe(withInvocation(alice))
      const otherThread = yield* notify(kernel, { participant: aliceRef, title: 'Build done', body: 'other thread', thread: other })
      const bobs = yield* notify(kernel, { participant: bobRef, title: 'Build done', body: 'bob', thread }, bob)
      yield* startRun(kernel, { kind: 'fixture.fail', input: {}, threadId: thread })
      yield* takeUntil(inbox.next, upsertedByKind('failed'))
      const failed = (yield* listInbox(kernel, { status: 'all' })).items.find(item => item.kind === 'failed')?.id ?? ''
      yield* kernel.invoke(threadsArchive, { thread }).pipe(withInvocation(alice))

      const agentIn = withInvocation({ participant: { id: 'agent:claude', kind: 'agent' }, scope: { thread }, correlationId: 'release-test' })
      const keys = [own.id, archivedAlready.id, otherThread.id, bobs.id, failed, 'missing-item']
      const rows = yield* Effect.forEach(keys, key =>
        kernel.invoke(leftoversDeclare, { kind: 'notification', key, title: `notification ${key}`, detail: 'a notice' }).pipe(agentIn),
      )
      const ids = rows.map(row => row.id)

      const listed = yield* kernel.invoke(leftoversList, { thread, refresh: true }).pipe(withInvocation(alice))
      const removable = ids.map(id => listed.items.find(item => item.id === id)?.removable)
      assert.deepStrictEqual(removable, [true, true, false, false, false, false])
      assert.include(listed.items.find(item => item.id === ids[0])?.detail ?? '', 'archive')

      const receipt = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids, thread }).pipe(withInvocation(alice))
      const result = yield* kernel.invoke(leftoversRemove, { ids, confirm: true, expectedToken: receipt.token, thread }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        result.outcomes.map(outcome => outcome.removed),
        [true, true, false, false, false, false],
      )

      const archivedAt = (id: string, as = alice) => Effect.map(kernel.invoke(inboxGet, { id }).pipe(withInvocation(as)), item => item.archivedAt)
      assert.isNotNull(yield* archivedAt(own.id), 'archived, and still there')
      assert.isNull(yield* archivedAt(otherThread.id))
      assert.isNull(yield* archivedAt(failed))
      assert.isNull(yield* archivedAt(bobs.id, bob))
    }).pipe(Effect.scoped, Effect.provide([database, NodeServices.layer])),
  )
})
