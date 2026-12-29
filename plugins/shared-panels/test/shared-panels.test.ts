import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses, type EventBusShape } from '@notrecode/events-bus'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform, temporaryDatabase, withDatabaseFile } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { SharedPanelFailure, SharedPanelRefused, sharedPanelsSet, sharedPanelsWatch } from '@notrecode/runtime-contracts/shared-panel-feed'
import { SharedPanels, sharedPanelsKinds, sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Exit, Fiber, Layer, Queue, Schema, Stream } from 'effect'
import type { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { sharedPanelsGet } from '../src/contracts.ts'
import { sharedPanelsPlugin } from '../src/index.ts'

const database = temporaryDatabase('shared-panels.db')
const alice = human('alice')

type Options = Parameters<typeof sharePanel>[0]
type Services = SqlClient.SqlClient | EventBus

/** A plugin that shares one kind of panel, `board` unless the test says otherwise. */
const owner = (options: Partial<Options> = {}, id = 'boards') =>
  definePlugin({ id, version: '1', operations: [], setup: Effect.succeed(sharePanel({ kind: 'board', plugin: id, ...options })) })

const start = (plugins: ReadonlyArray<Plugin<Services>> = [owner()], bus?: EventBusShape) =>
  Effect.gen(function* () {
    const shared = bus ?? (yield* EventBuses.inProcess())
    return yield* makeKernel([sharedPanelsPlugin(), ...plugins]).pipe(Effect.provideService(EventBus, shared))
  })

/** The same on a connection of its own to one file. */
const startAt = (filename: string, bus?: EventBusShape) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename }))
    return yield* start([owner()], bus).pipe(Effect.provideContext(context))
  })

const panel = { thread: 't1', kind: 'board', id: 'one' }

type Change = (typeof sharedPanelsSet.input.Type)['changes'][number]
interface Write {
  readonly client: string
  readonly count: number
  readonly changes: ReadonlyArray<Change>
  readonly at?: Partial<typeof panel>
  readonly as?: Invocation
}

const set = (kernel: KernelShape, write: Write) =>
  kernel
    .invoke(sharedPanelsSet, { ...panel, ...write.at, changes: write.changes, write: { client: write.client, count: write.count } })
    .pipe(withInvocation(write.as ?? alice))

const refusal = (kernel: KernelShape, write: Write) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(set(kernel, write))

    assert.instanceOf(error, SharedPanelRefused)
    assert.isAbove(error.hint.length, 0)
    return error
  })

/** A call from outside this process, which is where the form of an input is checked. */
// oxlint-disable-next-line antislop/no-unknown-parameters -- inputs of a wrong form, on purpose
const refusedAtBoundary = (kernel: KernelShape, operation: string, input: unknown) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(kernel.invokeEncoded(operation, input).pipe(withInvocation(alice)))
    assert.strictEqual(error._tag, 'InvalidInput')
  })

const get = (kernel: KernelShape, input: typeof sharedPanelsGet.input.Type = { thread: 't1' }) =>
  kernel.invoke(sharedPanelsGet, input).pipe(withInvocation(alice))

const valuesOf = (kernel: KernelShape) => Effect.map(get(kernel), answer => answer.panels[0]?.values)

const watch = (kernel: KernelShape, at: Partial<typeof panel> = {}) =>
  Effect.gen(function* () {
    const elements = yield* Queue.unbounded<typeof sharedPanelsWatch.output.Type, unknown>()
    yield* kernel.stream(sharedPanelsWatch, { ...panel, ...at }).pipe(
      Stream.provideService(CurrentInvocation, alice),
      Stream.runForEach(element => Queue.offer(elements, element)),
      Effect.catch(error => Queue.fail(elements, error)),
      Effect.forkScoped,
    )

    return { first: yield* Queue.take(elements), next: Queue.take(elements) }
  })

const empty = { _tag: 'Values', panel: 'one', closed: null, all: true, entries: [] } as const

describe('what is kept', () => {
  it.effect('a value set through one connection reaches a second and is there after a new kernel opens the file', () =>
    withDatabaseFile('shared-panels.db', filename =>
      Effect.gen(function* () {
        const bus = yield* EventBuses.inProcess()
        const one = yield* startAt(filename, bus)
        const two = yield* startAt(filename, bus)
        const watcher = yield* watch(two)
        assert.deepStrictEqual(watcher.first, empty)

        const answer = yield* set(one, { client: 'laptop', count: 1, changes: [{ key: 'done/passport', value: true }] })
        const entry = { key: 'done/passport', value: true, revision: 1 }
        assert.deepStrictEqual(answer, { panel: 'one', changes: [{ saved: true, entry }] })
        assert.deepStrictEqual(yield* watcher.next, { ...empty, all: false, entries: [entry] })

        const listed = yield* get(yield* startAt(filename))
        assert.deepStrictEqual(
          listed.panels.map(each => [each.kind, each.panel, each.owner, each.values]),
          [['board', 'one', 'on', { 'done/passport': true }]],
        )
        assert.isNumber(listed.panels[0]?.updatedAt)
      }),
    ),
  )

  it.effect('two clients change different keys at once and both stay; of one key the later stays, on both', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const one = yield* watch(kernel)
      const two = yield* watch(kernel)
      yield* Effect.all(
        [
          set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'left', value: 1 }] }),
          set(kernel, { client: 'phone', count: 1, changes: [{ key: 'right', value: 2 }] }),
        ],
        { concurrency: 'unbounded' },
      )
      assert.deepStrictEqual(yield* valuesOf(kernel), { left: 1, right: 2 })

      const answers = yield* Effect.all(
        [
          set(kernel, { client: 'laptop', count: 2, changes: [{ key: 'same', value: 'from laptop' }] }),
          set(kernel, { client: 'phone', count: 2, changes: [{ key: 'same', value: 'from phone' }] }),
        ],
        { concurrency: 'unbounded' },
      )
      const later = answers.flatMap(answer => answer.changes.map(change => change.entry)).find(entry => entry.revision === 4)
      if (later?.value === undefined) throw new Error('expected one of the two writes to get revision 4')
      for (const watcher of [one, two]) {
        let seen = yield* watcher.next
        while (!seen.entries.some(entry => entry.revision === 4)) seen = yield* watcher.next
        assert.deepStrictEqual(seen.entries.at(-1), later)
      }
      assert.deepStrictEqual(yield* valuesOf(kernel), { left: 1, right: 2, same: later.value })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('the value that is there already raises no revision and tells nobody', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'prefs', value: { a: 1, b: 2 } }] })
      const watcher = yield* watch(kernel)
      const same = yield* set(kernel, { client: 'phone', count: 1, changes: [{ key: 'prefs', value: { b: 2, a: 1 } }] })
      assert.isTrue(same.changes[0]?.saved)
      assert.strictEqual(same.changes[0]?.entry.revision, 1)
      yield* set(kernel, { client: 'phone', count: 2, changes: [{ key: 'other', value: null }] })
      assert.deepStrictEqual((yield* watcher.next).entries, [{ key: 'other', value: null, revision: 2 }])
      assert.deepStrictEqual(yield* valuesOf(kernel), { prefs: { a: 1, b: 2 }, other: null })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.live('two stores on one file write 50 times each at once: 100 changes, 100 revisions, no failure', () =>
    withDatabaseFile('shared-panels.db', filename =>
      Effect.gen(function* () {
        const one = yield* startAt(filename)
        const two = yield* startAt(filename)
        const fifty = (kernel: KernelShape, name: string) =>
          Effect.forEach(
            Array.from({ length: 50 }, (_, index) => `${name}-${index}`),
            each => set(kernel, { client: each, count: 1, changes: [{ key: each, value: each }] }),
            { concurrency: 'unbounded' },
          )
        const answers = (yield* Effect.all([fifty(one, 'one'), fifty(two, 'two')], { concurrency: 'unbounded' })).flat()
        const revisions = answers.flatMap(answer => answer.changes.map(change => change.entry.revision))
        assert.strictEqual(new Set(revisions).size, 100)
        assert.strictEqual(Math.max(...revisions), 100)
        assert.lengthOf(Object.keys((yield* valuesOf(one)) ?? {}), 100)
      }),
    ),
  )
})

describe('a call sent again', () => {
  it.effect('does not undo what somebody else set since, and is answered as saved with the newer value', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const lost: Write = { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] }
      yield* set(kernel, lost)
      yield* set(kernel, { client: 'phone', count: 1, changes: [{ key: 'done', value: false }] })
      const again = yield* set(kernel, lost)
      assert.deepStrictEqual(again.changes, [{ saved: true, entry: { key: 'done', value: false, revision: 2 } }])
      assert.deepStrictEqual(yield* valuesOf(kernel), { done: false })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('does not undo it either when the first call had set the value that was there', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const lost: Write = { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] }
      yield* set(kernel, { client: 'tablet', count: 1, changes: [{ key: 'done', value: true }] })
      yield* set(kernel, lost)
      yield* set(kernel, { client: 'phone', count: 1, changes: [{ key: 'done', value: false }] })
      const again = yield* set(kernel, lost)
      assert.deepStrictEqual(again.changes, [{ saved: true, entry: { key: 'done', value: false, revision: 2 } }])
      assert.deepStrictEqual(yield* valuesOf(kernel), { done: false })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('says again which change gave way, and another person with the same client name is not a repeat', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      yield* set(kernel, { client: 'phone', count: 1, changes: [{ key: 'a', value: 1 }] })
      const held: Write = {
        client: 'laptop',
        count: 1,
        changes: [
          { key: 'a', value: 2, held: 0 },
          { key: 'b', value: 2, held: 0 },
        ],
      }
      const first = yield* set(kernel, held)
      assert.deepStrictEqual(yield* set(kernel, held), first)
      const bob = yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'b', value: 3 }], as: human('bob') })
      assert.strictEqual(bob.changes[0]?.entry.value, 3)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('a call that comes too late', () => {
  it.effect('is refused after a later call of its client was stored, and nothing of it is kept or counted', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const second: Write = { client: 'laptop', count: 2, changes: [{ key: 'b', value: 2 }] }
      const stored = yield* set(kernel, second)
      const late = yield* refusal(kernel, { client: 'laptop', count: 1, changes: [{ key: 'a', value: 1 }] })
      assert.strictEqual(late.reason, 'late')
      assert.deepStrictEqual(yield* valuesOf(kernel), { b: 2 })
      // The late call left the record of the second one alone: that one is still a repeat.
      assert.deepStrictEqual(yield* set(kernel, second), stored)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('a change held back while the connection was gone', () => {
  it.effect('gives way to another client’s newer value and to its removal, and the rest of the call is saved', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      yield* set(kernel, {
        client: 'laptop',
        count: 1,
        changes: [
          { key: 'a', value: 1 },
          { key: 'b', value: 1 },
        ],
      })
      yield* set(kernel, { client: 'phone', count: 1, changes: [{ key: 'a', value: 2 }, { key: 'b' }] })
      const held = yield* set(kernel, {
        client: 'laptop',
        count: 2,
        changes: [
          { key: 'a', value: 3, held: 1 },
          { key: 'b', value: 3, held: 2 },
          { key: 'c', value: 3, held: 0 },
        ],
      })
      assert.deepStrictEqual(held.changes, [
        { saved: false, entry: { key: 'a', value: 2, revision: 3 } },
        { saved: false, entry: { key: 'b', revision: 4 } },
        { saved: true, entry: { key: 'c', value: 3, revision: 5 } },
      ])
      assert.deepStrictEqual(yield* valuesOf(kernel), { a: 2, c: 3 })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('does not give way to its own client', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] })
      const own = yield* set(kernel, { client: 'laptop', count: 2, changes: [{ key: 'done', value: false, held: 0 }] })
      assert.deepStrictEqual(own.changes, [{ saved: true, entry: { key: 'done', value: false, revision: 2 } }])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('what a call may hold', () => {
  it.effect('three changes arrive together in one element', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const watcher = yield* watch(kernel)
      yield* set(kernel, { client: 'laptop', count: 1, changes: ['a', 'b', 'c'].map(key => ({ key, value: 1 })) })
      assert.deepStrictEqual((yield* watcher.next).entries, [
        { key: 'a', value: 1, revision: 1 },
        { key: 'b', value: 1, revision: 2 },
        { key: 'c', value: 1, revision: 3 },
      ])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('one value the kind does not take stores nothing, and the refusal names the key and not the value', () =>
    Effect.gen(function* () {
      const kernel = yield* start([owner({ value: Schema.Int })])
      const refused = yield* refusal(kernel, {
        client: 'laptop',
        count: 1,
        changes: [
          { key: 'good', value: 1 },
          { key: 'wrong', value: 'MARKER' },
        ],
      })
      assert.strictEqual(refused.reason, 'bad-value')
      assert.include(refused.message, 'wrong')
      assert.notInclude(`${refused.message} ${refused.hint}`, 'MARKER')
      assert.deepStrictEqual((yield* get(kernel)).panels, [])
      // The refused call was not counted: its number is free for the corrected one.
      const corrected = yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'wrong', value: 2 }] })
      assert.deepStrictEqual(corrected.changes[0]?.entry, { key: 'wrong', value: 2, revision: 1 })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('one change over a limit stores nothing, and a removed key does not count', () =>
    Effect.gen(function* () {
      const kernel = yield* start([owner({ limits: { keys: 2, valueBytes: 20, totalBytes: 30 } })])
      const long = yield* refusal(kernel, {
        client: 'laptop',
        count: 1,
        changes: [
          { key: 'a', value: 1 },
          { key: 'long', value: 'MARKER'.repeat(4) },
        ],
      })
      assert.strictEqual(long.reason, 'too-large')
      assert.include(long.message, 'long')
      assert.notInclude(`${long.message} ${long.hint}`, 'MARKER')

      const heavy = ['a', 'b'].map(key => ({ key, value: 'x'.repeat(16) }))
      assert.strictEqual((yield* refusal(kernel, { client: 'laptop', count: 1, changes: heavy })).reason, 'too-large')
      const three = ['a', 'b', 'c'].map(key => ({ key, value: 1 }))
      assert.strictEqual((yield* refusal(kernel, { client: 'laptop', count: 1, changes: three })).reason, 'too-many')
      assert.deepStrictEqual((yield* get(kernel)).panels, [])

      yield* set(kernel, { client: 'laptop', count: 1, changes: three.slice(0, 2) })
      assert.strictEqual((yield* refusal(kernel, { client: 'laptop', count: 2, changes: three.slice(2) })).reason, 'too-many')
      yield* set(kernel, { client: 'laptop', count: 2, changes: [{ key: 'a' }, { key: 'c', value: 1 }] })
      assert.deepStrictEqual(yield* valuesOf(kernel), { b: 1, c: 1 })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a kind that names no limit takes 16,000 bytes a value, and the ceiling of the installation wins over a kind', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const fits = 'x'.repeat(15_998)
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'a', value: fits }] })
      const over = yield* refusal(kernel, { client: 'laptop', count: 2, changes: [{ key: 'a', value: `${fits}x` }] })
      assert.strictEqual(over.reason, 'too-large')

      const bus = yield* EventBuses.inProcess()
      const low = yield* makeKernel([sharedPanelsPlugin({ ceiling: { keys: 1 } }), owner({ limits: { keys: 9 } })]).pipe(Effect.provideService(EventBus, bus))
      const two = ['a', 'b'].map(key => ({ key, value: 1 }))
      assert.strictEqual((yield* refusal(low, { client: 'laptop', count: 1, changes: two, at: { thread: 't2' } })).reason, 'too-many')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('one key twice, or no change, is not a call', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const at = { thread: 't1', kind: 'board', id: 'one', write: { client: 'laptop', count: 1 } }
      yield* refusedAtBoundary(kernel, 'sharedPanels.set', { ...at, changes: [{ key: 'a', value: 1 }, { key: 'a' }] })
      yield* refusedAtBoundary(kernel, 'sharedPanels.set', { ...at, changes: [] })
      assert.deepStrictEqual((yield* get(kernel)).panels, [])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('removing a key', () => {
  it.effect('takes it out of get, tells watchers, and it can be set again', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] })
      const watcher = yield* watch(kernel)
      const removed = yield* set(kernel, { client: 'laptop', count: 2, changes: [{ key: 'done' }] })
      const entry = { key: 'done', revision: 2 }
      assert.deepStrictEqual(removed.changes, [{ saved: true, entry }])
      assert.deepStrictEqual((yield* watcher.next).entries, [entry])
      assert.deepStrictEqual((yield* get(kernel)).panels, [], 'a panel with no value left is not listed')

      yield* set(kernel, { client: 'laptop', count: 3, changes: [{ key: 'done', value: false }] })
      assert.deepStrictEqual((yield* watcher.next).entries, [{ key: 'done', value: false, revision: 3 }])
      assert.deepStrictEqual(yield* valuesOf(kernel), { done: false })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('forgets the oldest removed keys past the limit on keys', () =>
    Effect.gen(function* () {
      const kernel = yield* start([owner({ limits: { keys: 1 } })])
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'a', value: 1 }] })
      yield* set(kernel, { client: 'laptop', count: 2, changes: [{ key: 'a' }, { key: 'b', value: 1 }] })
      yield* set(kernel, { client: 'laptop', count: 3, changes: [{ key: 'b' }] })
      assert.deepStrictEqual((yield* watch(kernel)).first.entries, [{ key: 'b', revision: 4 }])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('reaches a watch that was busy while more keys were removed than are remembered', () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      // Only the first question after the refresh waits: it is the one of the watch.
      let hold = false
      const resolve: Options['resolve'] = input =>
        Effect.gen(function* () {
          if (hold) {
            hold = false
            yield* Deferred.succeed(asked, undefined)
            yield* Deferred.await(answer)
          }

          return { panel: input.id }
        })
      const kernel = yield* start([owner({ limits: { keys: 1 }, resolve })])
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'a', value: 1 }] })
      const watcher = yield* watch(kernel)
      assert.deepStrictEqual(watcher.first.entries, [{ key: 'a', value: 1, revision: 1 }])

      hold = true
      yield* SharedPanels.refresh({ thread: 't1', kind: 'board' }).pipe(Effect.provideService(Kernel, kernel), withInvocation(alice))
      yield* Deferred.await(asked)
      yield* set(kernel, { client: 'laptop', count: 2, changes: [{ key: 'a' }] })
      yield* set(kernel, { client: 'laptop', count: 3, changes: [{ key: 'b', value: 1 }] })
      yield* set(kernel, { client: 'laptop', count: 4, changes: [{ key: 'b' }] })
      yield* Deferred.succeed(answer, undefined)
      // The row that said `a` was removed is gone, so only a full list tells the watcher.
      assert.deepStrictEqual(yield* watcher.next, { ...empty, entries: [{ key: 'b', revision: 4 }] })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('who owns a kind', () => {
  it('both reads a person is sent to answer a paired client, not only the terminal of the installation', () => {
    assert.deepStrictEqual([sharedPanelsGet.exposure, sharedPanelsKinds.exposure], [['default'], ['default']])
  })

  it.effect('a kind nobody declared is refused with the step; with its owner off, get still lists the values', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      yield* set(kernel, { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] })
      yield* kernel.reload([sharedPanelsPlugin()])

      const refused = yield* refusal(kernel, { client: 'laptop', count: 2, changes: [{ key: 'done', value: false }] })
      assert.strictEqual(refused.reason, 'unknown-kind')
      assert.include(refused.hint, 'notre plugins enable')
      const watched = yield* Effect.flip(watch(kernel))
      assert.instanceOf(watched, SharedPanelRefused)
      assert.strictEqual(watched.reason, 'unknown-kind')

      const listed = yield* get(kernel, { thread: 't1', kind: 'board', panel: 'one' })
      assert.deepStrictEqual(
        listed.panels.map(each => [each.owner, each.values]),
        [['off', { done: true }]],
      )
      assert.deepStrictEqual((yield* get(kernel, { thread: 't1', kind: 'other' })).panels, [])
      yield* refusedAtBoundary(kernel, 'sharedPanels.get', { thread: 't1', panel: 'one' })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('the kernel refuses to load a second owner of one kind', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const rejected = yield* Effect.flip(kernel.reload([sharedPanelsPlugin(), owner(), owner({}, 'other-boards')]))
      assert.strictEqual(rejected._tag, 'GenerationRejected')
      if (rejected._tag !== 'GenerationRejected') return
      assert.deepStrictEqual(
        rejected.errors.map(error => [error.kind, error.operationId]),
        [['ImplConflict', 'sharedPanels.check']],
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('people write by default; an agent writes only where the kind says anyone, also when it acts for a person', () =>
    Effect.gen(function* () {
      const kernel = yield* start([owner(), owner({ kind: 'open', writers: 'anyone' }, 'open-boards')])
      const write = { client: 'agent', count: 1, changes: [{ key: 'done', value: true }] }
      const forAlice = agent('coder', { onBehalfOf: alice.participant })
      for (const as of [agent('coder'), forAlice]) {
        assert.strictEqual((yield* refusal(kernel, { ...write, as })).reason, 'people-only')
      }
      const saved = yield* set(kernel, { ...write, at: { kind: 'open' }, as: forAlice })
      assert.isTrue(saved.changes[0]?.saved)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a closed panel refuses with the owner’s words, and after a refresh an open watch follows to the other panel', () =>
    Effect.gen(function* () {
      let answer: { readonly panel: string; readonly closed?: string } | undefined
      const kernel = yield* start([owner({ resolve: () => Effect.sync(() => answer) })])
      const refresh = SharedPanels.refresh({ thread: 't1', kind: 'board' }).pipe(Effect.provideService(Kernel, kernel), withInvocation(alice))
      const write = (count: number): Write => ({ client: 'laptop', count, changes: [{ key: 'done', value: count }] })

      const watcher = yield* watch(kernel)
      assert.deepStrictEqual(watcher.first, { ...empty, panel: null })
      assert.strictEqual((yield* refusal(kernel, write(1))).reason, 'unknown-panel')

      answer = { panel: 'first' }
      yield* refresh
      assert.deepStrictEqual(yield* watcher.next, { ...empty, panel: 'first' })
      yield* set(kernel, write(1))
      const entry = { key: 'done', value: 1, revision: 1 }
      assert.deepStrictEqual(yield* watcher.next, { ...empty, panel: 'first', all: false, entries: [entry] })

      answer = { panel: 'first', closed: 'This board is finished' }
      yield* refresh
      assert.deepStrictEqual(yield* watcher.next, { ...empty, panel: 'first', closed: 'This board is finished', all: false })
      const refused = yield* refusal(kernel, write(2))
      assert.strictEqual(refused.reason, 'closed')
      assert.include(refused.message, 'This board is finished')

      answer = { panel: 'second' }
      yield* refresh
      assert.deepStrictEqual(yield* watcher.next, { ...empty, panel: 'second' })
      answer = { panel: 'first' }
      yield* refresh
      assert.deepStrictEqual(yield* watcher.next, { ...empty, panel: 'first', entries: [entry] })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('which thread', () => {
  it.effect('a thread that does not exist is refused, and one that does is not', () =>
    Effect.gen(function* () {
      const kernel = yield* start([threadsPlugin, owner()])
      const write = { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] }
      assert.strictEqual((yield* refusal(kernel, write)).reason, 'unknown-panel')
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Trip' }).pipe(withInvocation(alice))
      assert.isTrue((yield* set(kernel, { ...write, at: { thread: thread.id } })).changes[0]?.saved)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('an owner that never answers ends in a failure after the limit and holds no other thread', () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      const resolve: Options['resolve'] = input =>
        input.thread === 'slow' ? Effect.andThen(Deferred.succeed(asked, undefined), Effect.never) : Effect.succeed({ panel: input.id })
      const kernel = yield* start([owner({ resolve })])
      const write = { client: 'laptop', count: 1, changes: [{ key: 'done', value: true }] }
      const slow = yield* Effect.forkScoped(Effect.exit(set(kernel, { ...write, at: { thread: 'slow' } })))
      yield* Deferred.await(asked)
      assert.isTrue((yield* set(kernel, write)).changes[0]?.saved)

      yield* TestClock.adjust('5 seconds')
      const ended = yield* Effect.flip(Effect.flatten(Fiber.join(slow)))
      assert.instanceOf(ended, SharedPanelFailure)
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(set(kernel, { ...write, count: 2 }))))
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
