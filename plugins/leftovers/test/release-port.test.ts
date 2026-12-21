import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Path, Ref } from 'effect'
import {
  leftoversDeclare,
  leftoversList,
  leftoversOwnerGone,
  leftoversPreview,
  leftoversRelease,
  leftoversReleaseCheck,
  leftoversRemove,
} from '../src/contracts.ts'
import { leftoversPlugin } from '../src/index.ts'

/**
 * Thread cleanup, slice 2: a kind the ledger cannot release by pid or marker is released through the plugin that owns
 * it (`leftovers.releaseCheck` for the preview, `leftovers.release` for the removal), in a fixed order, and the ledger
 * row is forgotten only once its owner says it is released.
 */

const archived = 'thread-archived'

const threadsFixture = definePlugin({
  id: 'release-port-threads',
  version: '0.0.0',
  operations: [],
  setup: Effect.succeed([
    contribute(leftoversOwnerGone).impl({
      name: 'threads',
      match: { keys: ['thread'] },
      run: owner => Effect.succeed({ state: 'gone' as const, reason: `thread ${owner.thread} is archived`, since: 0 }),
    }),
  ]),
})

/** An owner for three kinds: it releases every key but `keep`, and records the order releases reached it. */
const ownerFixture = (released: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'release-port-owner',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(leftoversReleaseCheck).impl({
        name: 'fixture',
        match: { keys: ['bookmark', 'trigger', 'notification'] },
        run: input =>
          Effect.succeed(
            input.record.key === 'keep'
              ? { blocker: `${input.record.key} is still in use`, action: 'nothing' }
              : { blocker: null, action: `release ${input.record.kind} ${input.record.key}` },
          ),
      }),
      contribute(leftoversRelease).impl({
        name: 'fixture',
        match: { keys: ['bookmark', 'trigger', 'notification'] },
        run: input =>
          Effect.as(
            Ref.update(released, order => [...order, input.record.kind]),
            { released: true, message: `released ${input.record.key}` },
          ),
      }),
    ]),
  })

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-release-port-' })
  const released = yield* Ref.make<ReadonlyArray<string>>([])
  const kernel = yield* makeKernel([leftoversPlugin({ home: path.join(dir, 'home'), kinds: ['owned'] }), threadsFixture, ownerFixture(released)])

  return { kernel, released }
})

const agentIn = withInvocation({ participant: { id: 'agent:claude', kind: 'agent' }, scope: { thread: archived }, correlationId: 'release-port-test' })
const person = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'release-port-test' })

const declare = (kernel: Effect.Success<typeof fixture>['kernel'], kind: 'bookmark' | 'trigger' | 'notification' | 'remote-branch', key: string) =>
  kernel.invoke(leftoversDeclare, { kind, key, title: `${kind} ${key}`, detail: `a ${kind}`, revision: kind === 'bookmark' ? 'abc' : null }).pipe(agentIn)

describe('thread cleanup: release port', () => {
  it.effect('previews what each owner would do, and blocks what its owner refuses or nobody releases', () =>
    Effect.gen(function* () {
      const { kernel } = yield* fixture
      const bookmark = yield* declare(kernel, 'bookmark', 'feat/x')
      const kept = yield* declare(kernel, 'trigger', 'keep')
      const remote = yield* declare(kernel, 'remote-branch', 'feat/x@origin')

      const list = yield* kernel.invoke(leftoversList, { thread: archived, refresh: true })
      const byId = new Map(list.items.map(item => [item.id, item]))
      assert.isTrue(byId.get(bookmark.id)?.removable, 'an owner that can release it makes it removable')
      assert.include(byId.get(bookmark.id)?.detail ?? '', 'release bookmark feat/x')
      assert.isFalse(byId.get(kept.id)?.removable)
      assert.strictEqual(byId.get(kept.id)?.blocker, 'keep is still in use')
      assert.isFalse(byId.get(remote.id)?.removable, 'no plugin releases a remote branch here')
      assert.include(byId.get(remote.id)?.blocker ?? '', 'remote-branch')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('releases in order (triggers, refs, notifications last) and forgets only what was released', () =>
    Effect.gen(function* () {
      const { kernel, released } = yield* fixture
      const notification = yield* declare(kernel, 'notification', 'mail-1')
      const bookmark = yield* declare(kernel, 'bookmark', 'feat/x')
      const trigger = yield* declare(kernel, 'trigger', 'trg-1')
      const kept = yield* declare(kernel, 'trigger', 'keep')
      const ids = [notification.id, bookmark.id, trigger.id, kept.id]

      const receipt = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids, thread: archived })
      const result = yield* kernel.invoke(leftoversRemove, { ids, confirm: true, expectedToken: receipt.token, thread: archived }).pipe(person)

      const removed = Object.fromEntries(result.outcomes.map(outcome => [outcome.id, outcome.removed]))
      assert.deepStrictEqual(removed, { [notification.id]: true, [bookmark.id]: true, [trigger.id]: true, [kept.id]: false })
      assert.deepStrictEqual(yield* Ref.get(released), ['trigger', 'bookmark', 'notification'])
      const after = yield* kernel.invoke(leftoversList, { thread: archived, refresh: true })
      assert.deepStrictEqual(
        after.items.map(item => item.id),
        [kept.id],
        'a released row leaves the ledger, a refused one stays',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
