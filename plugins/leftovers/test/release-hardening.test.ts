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
  leftoversReap,
  leftoversRelease,
  leftoversReleaseCheck,
  leftoversRemove,
} from '../src/contracts.ts'
import { leftoversPlugin, makeOwners } from '../src/index.ts'

/**
 * Thread cleanup, slice 2 hardening (council round 1): one ledger write at a time, a forget that keeps a re-declared row,
 * a declaration that cannot take another thread's key, a token that binds what the owner said it would do, a release only
 * a person starts, and a failed trigger release that stops everything after it.
 */

const archived = 'thread-archived'

const threadsFixture = definePlugin({
  id: 'release-hardening-threads',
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

/** An owner that releases every key but `fail`, says it would do `verb`, and records what it released. */
const ownerFixture = (state: { readonly released: Ref.Ref<ReadonlyArray<string>>; readonly verb: Ref.Ref<string> }) =>
  definePlugin({
    id: 'release-hardening-owner',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(leftoversReleaseCheck).impl({
        name: 'fixture',
        match: { keys: ['bookmark', 'trigger', 'notification'] },
        run: input => Effect.map(Ref.get(state.verb), verb => ({ blocker: null, action: `${verb} ${input.record.kind} ${input.record.key}` })),
      }),
      contribute(leftoversRelease).impl({
        name: 'fixture',
        match: { keys: ['bookmark', 'trigger', 'notification'] },
        run: input =>
          input.record.key === 'fail'
            ? Effect.succeed({ released: false, message: 'the trigger is still armed' })
            : Effect.as(
                Ref.update(state.released, order => [...order, input.record.key]),
                { released: true, message: `released ${input.record.key}` },
              ),
      }),
    ]),
  })

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-release-hardening-' })
  const released = yield* Ref.make<ReadonlyArray<string>>([])
  const verb = yield* Ref.make('disable')
  const home = path.join(dir, 'home')
  const kernel = yield* makeKernel([leftoversPlugin({ home, kinds: ['owned'] }), threadsFixture, ownerFixture({ released, verb })])

  return { kernel, released, verb, home, fs, path }
})

const agentIn = (thread: string) => withInvocation({ participant: { id: 'agent:claude', kind: 'agent' }, scope: { thread }, correlationId: 'hardening-test' })
const person = withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'hardening-test' })
const automation = withInvocation({ participant: { id: 'automation:leftovers-reap', kind: 'automation' }, scope: {}, correlationId: 'hardening-test' })

const declare = (kernel: Effect.Success<typeof fixture>['kernel'], kind: 'bookmark' | 'trigger' | 'notification', key: string, thread = archived) =>
  kernel.invoke(leftoversDeclare, { kind, key, title: `${kind} ${key}`, detail: `a ${kind}`, revision: null }).pipe(agentIn(thread))

const owner = (thread: string) => ({ thread, by: null, test: false, pid: null, since: 0 })

describe('thread cleanup: release hardening', () => {
  it.live('serializes ledger writes, even across two ledgers over the same file', () =>
    Effect.gen(function* () {
      const { fs, path, home } = yield* fixture
      const first = makeOwners({ fs, path, home })
      const second = makeOwners({ fs, path, home })
      const keys = Array.from({ length: 24 }, (_, index) => `k${index}`)
      yield* Effect.forEach(
        keys,
        (key, index) => (index % 2 === 0 ? first : second).record({ kind: 'trigger', key, title: key, detail: key, owner: owner(archived) }),
        { concurrency: 'unbounded', discard: true },
      )

      assert.strictEqual((yield* first.list).length, keys.length, 'no write lost another one')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('forgets a row only while it is still the row the release acted on', () =>
    Effect.gen(function* () {
      const { fs, path, home } = yield* fixture
      const ledger = makeOwners({ fs, path, home })
      const acted = yield* ledger.record({ kind: 'trigger', key: 'trg', title: 'trg', detail: 'trg', owner: owner('thread-a') })
      yield* ledger.record({ kind: 'trigger', key: 'trg', title: 'trg', detail: 'trg', owner: owner('thread-b') })

      const result = yield* ledger.forget(acted.id, { expected: acted })

      assert.isFalse(result.removed)
      assert.strictEqual((yield* ledger.find(acted.id))?.owner.thread, 'thread-b')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses to declare a key another thread holds', () =>
    Effect.gen(function* () {
      const { kernel } = yield* fixture
      yield* declare(kernel, 'trigger', 'shared', 'thread-a')

      const taken = yield* declare(kernel, 'trigger', 'shared', 'thread-b').pipe(Effect.flip)

      assert.include(taken.message, 'thread-a')
      const rows = yield* kernel.invoke(leftoversList, { thread: 'thread-a', refresh: true })
      assert.deepStrictEqual(
        rows.items.map(item => item.id),
        ['owned:trigger/shared'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a thread cleanup without the preview token', () =>
    Effect.gen(function* () {
      const { kernel, released } = yield* fixture
      const trigger = yield* declare(kernel, 'trigger', 'trg')

      const result = yield* kernel.invoke(leftoversRemove, { ids: [trigger.id], confirm: true, thread: archived }).pipe(person)

      assert.isFalse(result.outcomes[0]?.removed)
      assert.include(result.outcomes[0]?.message ?? '', 'leftovers.preview')
      assert.deepStrictEqual(yield* Ref.get(released), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a token whose owner now says it would do something else', () =>
    Effect.gen(function* () {
      const { kernel, released, verb } = yield* fixture
      const trigger = yield* declare(kernel, 'trigger', 'trg')
      const receipt = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [trigger.id], thread: archived })
      yield* Ref.set(verb, 'delete')

      const result = yield* kernel.invoke(leftoversRemove, { ids: [trigger.id], confirm: true, expectedToken: receipt.token, thread: archived }).pipe(person)

      assert.isFalse(result.outcomes[0]?.removed)
      assert.deepStrictEqual(yield* Ref.get(released), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('stops every later rank once a trigger is not released', () =>
    Effect.gen(function* () {
      const { kernel, released } = yield* fixture
      const failing = yield* declare(kernel, 'trigger', 'fail')
      const bookmark = yield* declare(kernel, 'bookmark', 'feat/x')
      const ids = [failing.id, bookmark.id]
      const receipt = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids, thread: archived })

      const result = yield* kernel.invoke(leftoversRemove, { ids, confirm: true, expectedToken: receipt.token, thread: archived }).pipe(person)

      assert.deepStrictEqual(
        result.outcomes.map(outcome => outcome.removed),
        [false, false],
      )
      assert.include(result.outcomes[1]?.message ?? '', 'trigger fail')
      assert.deepStrictEqual(yield* Ref.get(released), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('never releases through an owner for an automation', () =>
    Effect.gen(function* () {
      const { kernel, released } = yield* fixture
      const trigger = yield* declare(kernel, 'trigger', 'trg')

      const outcomes = yield* kernel.invoke(leftoversReap, { kind: 'owned', ids: [trigger.id], olderThanDays: 0, project: null }).pipe(automation)

      assert.isFalse(outcomes[0]?.removed)
      assert.deepStrictEqual(yield* Ref.get(released), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a declaration that would let removal signal a pid or delete a folder the harness did not allocate', () =>
    Effect.gen(function* () {
      const { kernel, home, path } = yield* fixture
      const inside = path.join(path.dirname(home), 'work')
      const refused = (input: typeof leftoversDeclare.input.Type) => kernel.invoke(leftoversDeclare, input).pipe(agentIn(archived), Effect.flip)

      const pid = yield* refused({ kind: 'server', key: 'dev', title: 'dev', detail: 'dev server', pid: 1, command: 'node dev.js' })
      const scratch = yield* refused({ kind: 'scratch', key: 's', title: 's', detail: 's', path: inside, marker: path.join(inside, '.owner') })
      const markerOutside = yield* refused({ kind: 'tmp', key: 't', title: 't', detail: 't', path: inside, marker: path.join(home, '.owner') })
      const project = yield* refused({
        kind: 'tmp',
        key: 'p',
        title: 'p',
        detail: 'p',
        path: '/Users/someone/project',
        marker: '/Users/someone/project/.owner',
      })

      assert.include(pid.message, 'pid')
      assert.include(scratch.message, 'scratch')
      assert.include(markerOutside.message, 'marker')
      assert.include(project.message, '.tmp')
      const rows = yield* kernel.invoke(leftoversList, { thread: archived, refresh: true })
      assert.deepStrictEqual(rows.items, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
