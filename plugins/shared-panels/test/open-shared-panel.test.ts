import { assert, describe, it } from '@effect/vitest'
import type { EventBus } from '@notrecode/events-bus'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { SharedPanelFailure, sharedPanelsSet, sharedPanelsWatch } from '@notrecode/runtime-contracts/shared-panel-feed'
import { SharedPanels, sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { KernelClient } from '@notrecode/web-plugin/client'
import { openSharedPanel } from '@notrecode/web-plugin/shared-panel'
import { Deferred, Effect, Equal, Exit, Option, Path, Schema, Scope, Stream } from 'effect'
import type { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { sharedPanelsPlugin } from '../src/index.ts'
import counterPlugin from './counter/src/plugin.ts'
import { type Device, makeDevice } from './device.ts'
import { readersPlugin } from './readers-plugin.ts'

const votes = { thread: 't1', kind: 'counter', id: 'votes' }
const start = (...plugins: ReadonlyArray<Plugin<SqlClient.SqlClient | EventBus | Path.Path>>) =>
  makeKernelWithBus([sharedPanelsPlugin(), counterPlugin, ...plugins])
const run = <A, E>(test: Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient | Path.Path>) =>
  test.pipe(Effect.scoped, Effect.provide([temporaryDatabase('open-shared-panel.db'), Path.layer]))

/** One view on a device, and what a person sees in it. */
const open = Effect.fnUntraced(function* (device: Device, at: typeof votes = votes) {
  const scope = yield* Effect.acquireRelease(Scope.make(), made => Scope.close(made, Exit.void))
  const panel = yield* openSharedPanel(at).pipe(Effect.provideService(KernelClient, device.client), Scope.provide(scope))

  const now = <A>(stream: Stream.Stream<A>) => Effect.map(Stream.runHead(stream), Option.getOrThrow)
  return {
    ...panel,
    seen: now(panel.values),
    /** Waits until the view shows exactly this. */
    shows: (values: Record<string, Schema.Json>) => now(panel.values.pipe(Stream.filter(seen => seen.loaded && Equal.equals(seen.values, values)))),
    /** Waits until the view says this, and returns its words. */
    says: (kind: string) =>
      now(
        panel.notice.pipe(
          Stream.filter(notice => notice?.kind === kind),
          Stream.map(notice => notice?.text ?? ''),
        ),
      ),
    /** Waits until the view says anything, and returns its words. */
    told: now(
      panel.notice.pipe(
        Stream.map(notice => notice?.text ?? ''),
        Stream.filter(text => text !== ''),
      ),
    ),
    quiet: now(panel.notice.pipe(Stream.filter(notice => notice === null))),
    /** Every kind of notice from here on. */
    heard: Effect.gen(function* () {
      const kinds: Array<string> = []
      yield* panel.notice.pipe(
        Stream.runForEach(notice => Effect.sync(() => (notice === null ? 0 : kinds.push(notice.kind)))),
        Effect.forkScoped,
      )

      return kinds
    }),
    close: Scope.close(scope, Exit.void),
  }
})

/** The panel as the server holds it. */
const stored = (kernel: KernelShape, at: typeof votes = votes) =>
  kernel.stream(sharedPanelsWatch, at).pipe(
    Stream.runHead,
    Effect.map(first => Option.getOrThrow(first).entries),
    withInvocation(human('reader')),
  )

/** Waits until the server holds a value: what a view shows may not be saved yet. */
const until = (kernel: KernelShape, value: Schema.Json, at: typeof votes = votes) =>
  kernel.stream(sharedPanelsWatch, at).pipe(
    Stream.filter(element => element.entries.some(entry => entry.value === value)),
    Stream.runHead,
    withInvocation(human('watcher')),
  )

const notServed = 'Changes here are not saved: this server does not save them for you now. Ask its owner to enable the plugin `shared-panels`.'

const stormy = new SharedPanelFailure({ message: 'the storage did not answer', hint: 'Check that its disk has room.' })

/** The first call of `alice` waits for `answer` and may fail with it, and `alice`'s first watch ends when `watch` fails. */
const trouble = Effect.gen(function* () {
  const called = yield* Deferred.make<void>()
  const answer = yield* Deferred.make<void, SharedPanelFailure>()
  const watch = yield* Deferred.make<never, SharedPanelFailure>()
  let calls = 0
  let watches = 0
  const plugin = definePlugin({
    id: 'trouble',
    version: '1',
    operations: [],
    setup: Effect.succeed([
      contribute(sharedPanelsSet).around({
        name: 'first-call',
        wrap: next => input =>
          Effect.gen(function* () {
            const { participant } = yield* CurrentInvocation
            if (participant.id === 'alice' && ++calls === 1) {
              yield* Deferred.succeed(called, undefined)
              yield* Deferred.await(answer)
            }
            return yield* next(input)
          }),
      }),
      contribute(sharedPanelsWatch).around({
        name: 'first-watch',
        wrap: next => input =>
          Stream.unwrap(
            Effect.map(CurrentInvocation, ({ participant }) =>
              participant.id === 'alice' && ++watches === 1 ? next(input).pipe(Stream.interruptWhen(Deferred.await(watch))) : next(input),
            ),
          ),
      }),
    ]),
  })

  return { plugin, called: Deferred.await(called), answer, watch }
})

const pair = Effect.fnUntraced(function* (kernel: KernelShape) {
  const one = yield* makeDevice(kernel)
  const two = yield* makeDevice(kernel, { as: human('bob') })
  const a = yield* open(one)
  const b = yield* open(two)
  yield* a.shows({})
  yield* b.shows({})

  return { one, two, a, b }
})

describe('a panel two devices share', () => {
  it.effect('three sets inside 500 ms undo and redo together even on one key', () =>
    run(
      Effect.gen(function* () {
        const { a, b } = yield* pair(yield* start())
        for (const count of [1, 2, 3]) {
          yield* a.set('count', count)
          yield* b.shows({ count })
          yield* TestClock.adjust('150 millis')
        }
        yield* a.history.run('undo')
        yield* b.shows({})
        yield* a.history.run('redo')
        yield* b.shows({ count: 3 })
      }),
    ),
  )

  it.effect('a gap closes the group and a fresh edit clears redo across views of the client', () =>
    run(
      Effect.gen(function* () {
        const { one, a, b } = yield* pair(yield* start())
        const beside = yield* open(one)
        yield* a.set('count', 1)
        yield* b.shows({ count: 1 })
        yield* a.quiet
        yield* TestClock.adjust('501 millis')
        yield* beside.set('count', 2)
        yield* b.shows({ count: 2 })
        yield* a.history.run('undo')
        yield* b.shows({ count: 1 })
        assert.isTrue((yield* beside.history.status).canRedo)
        yield* a.set('count', 3)
        yield* b.shows({ count: 3 })
        yield* beside.history.run('redo')
        assert.isFalse((yield* a.history.status).canRedo)
      }),
    ),
  )

  it.effect('a paused group spans seconds and leaves the other client’s edit alone', () =>
    run(
      Effect.gen(function* () {
        const { a, b } = yield* pair(yield* start())
        yield* a.history.run('pause')
        yield* a.set('first', 1)
        yield* b.shows({ first: 1 })
        yield* TestClock.adjust('2 seconds')
        yield* b.set('other', 2)
        yield* a.shows({ first: 1, other: 2 })
        yield* a.set('last', 3)
        yield* b.shows({ first: 1, other: 2, last: 3 })
        yield* a.history.run('resume')
        yield* a.history.run('undo')
        yield* b.shows({ other: 2 })
      }),
    ),
  )

  it.effect('undo names the conflicting writer and still restores uncontested keys', () =>
    run(
      Effect.gen(function* () {
        const { a, b } = yield* pair(yield* start())
        yield* a.setTogether([
          ['count', 1],
          ['other', 2],
        ])
        yield* b.shows({ count: 1, other: 2 })
        yield* b.set('count', 3)
        yield* a.shows({ count: 3, other: 2 })
        assert.deepStrictEqual(yield* a.history.run('undo'), [{ key: 'count', writer: 'bob' }])
        yield* b.shows({ count: 3 })
      }),
    ),
  )

  it.effect('a view of a counter shows what another device sets', () =>
    run(
      Effect.gen(function* () {
        const { a, b } = yield* pair(yield* start())
        yield* a.set('count', 3)
        for (const each of [a, b]) assert.deepStrictEqual((yield* each.shows({ count: 3 })).values, { count: 3 })
      }),
    ),
  )

  it.effect('two views on one device share one watch and one order of calls', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        const beside = yield* open(one)
        yield* a.set('count', 1)
        assert.deepStrictEqual((yield* beside.seen).values, { count: 1 })
        yield* one.watching(1)
        for (const count of [2, 4, 6, 8]) {
          yield* a.set('count', count)
          yield* beside.set('count', count + 1)
        }
        yield* a.shows({ count: 9 })
        yield* beside.shows({ count: 9 })
        yield* b.shows({ count: 9 })
        const counts = one.sent.map(({ write }) => write.count)
        assert.isAbove(counts.length, 0)
        assert.isTrue(counts.every((count, index) => index === 0 || count > (counts[index - 1] ?? 0)))
        assert.strictEqual(new Set(one.sent.map(({ write }) => write.client)).size, 1)
        yield* one.watching(1)
      }),
    ),
  )

  it.effect('a removed key goes on both, and a removal made while cut gives way to a newer value', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        yield* a.set('__proto__', 1)
        yield* b.shows(Object.fromEntries([['__proto__', 1]]))
        yield* a.remove('__proto__')
        yield* a.shows({})
        yield* b.shows({})

        yield* a.set('count', 2)
        yield* b.shows({ count: 2 })
        yield* one.cut
        yield* a.remove('count')
        yield* a.shows({})
        yield* b.set('count', 3)
        yield* until(kernel, 3)
        yield* one.join
        yield* a.says('gave-way')
        yield* a.shows({ count: 3 })
        yield* b.shows({ count: 3 })
      }),
    ),
  )
})

describe('a lost connection', () => {
  it.effect('a call whose answer was lost does not undo what somebody set since', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        const heard = yield* b.heard
        yield* one.meets('answer-lost')
        yield* a.set('count', 1)
        yield* b.shows({ count: 1 })
        yield* b.set('count', 2)
        yield* until(kernel, 2)
        yield* one.join
        assert.strictEqual(yield* a.says('gave-way'), 'Not saved: count was changed elsewhere meanwhile, and the newer value is shown. Your value: count 1.')
        yield* a.shows({ count: 2 })
        yield* b.shows({ count: 2 })
        const [first, again] = one.sent
        assert.strictEqual(one.sent.length, 2)
        if (first === undefined) throw new Error('expected the device to have sent a call')
        assert.deepStrictEqual(again, { ...votes, history: true, write: first.write, changes: [{ key: 'count', value: 1, held: 0 }] })
        assert.deepStrictEqual(heard, [])
        // The next change that is saved takes the notice away.
        yield* a.set('count', 5)
        yield* b.shows({ count: 5 })
        yield* a.quiet
      }),
    ),
  )

  it.effect('a change set back after its answer was lost ends as the last value, without a notice', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        yield* a.set('count', 0)
        yield* b.shows({ count: 0 })
        yield* a.shows({ count: 0 })
        yield* until(kernel, 0)
        const heard = yield* a.heard
        yield* one.meets('answer-lost')
        yield* a.set('count', 1)
        yield* b.shows({ count: 1 })
        yield* a.set('count', 0)
        yield* one.join
        yield* b.shows({ count: 0 })
        // One call goes at a time, so once this one is there every earlier answer was read.
        yield* a.set('after', 1)
        yield* b.shows({ count: 0, after: 1 })
        yield* a.shows({ count: 0, after: 1 })
        assert.notInclude(heard, 'gave-way')
      }),
    ),
  )

  it.effect('of two keys set while cut, the one changed elsewhere gives way and the other is saved', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        yield* one.cut
        yield* a.set('count', 1)
        yield* a.set('other', 7)
        assert.include(yield* a.says('offline'), 'Not connected.')
        yield* b.set('count', 2)
        yield* until(kernel, 2)
        yield* one.join
        yield* a.says('gave-way')
        yield* a.shows({ count: 2, other: 7 })
        yield* b.shows({ count: 2, other: 7 })
      }),
    ),
  )

  it.effect('keeps "changed elsewhere" when a later call is saved, until a person presses', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        yield* one.meets('answer-lost')
        yield* a.set('count', 1)
        yield* b.shows({ count: 1 })
        yield* b.set('count', 5)
        yield* until(kernel, 5)
        // Made while cut: saved in a later call than the one that gives way.
        yield* a.set('other', 7, { pressed: false })
        yield* one.join
        yield* a.says('gave-way')
        yield* a.shows({ count: 5, other: 7 })
        yield* b.shows({ count: 5, other: 7 })
        // A later change that was not pressed leaves it, and a press clears it.
        yield* a.set('more', 1, { pressed: false })
        yield* b.shows({ count: 5, other: 7, more: 1 })
        yield* a.says('gave-way')
        yield* a.set('count', 6)
        yield* b.shows({ count: 6, other: 7, more: 1 })
        yield* a.quiet
      }),
    ),
  )

  it.effect('a change made while the connection comes back is never sent as if it was new', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        // Cut between the look at the connection and the call.
        yield* one.meets('cut-before')
        yield* a.set('count', 1)
        yield* a.says('offline')
        yield* b.set('count', 2)
        yield* until(kernel, 2)
        // Connected again, but nothing of the server is here yet.
        yield* one.hold
        yield* one.join
        yield* one.watching(1)
        yield* a.set('other', 1)
        assert.deepStrictEqual(one.sent, [])
        yield* one.release
        yield* a.shows({ count: 2, other: 1 })
        yield* b.shows({ count: 2, other: 1 })
        const changes = one.sent.flatMap(call => call.changes)
        assert.deepStrictEqual(
          changes.map(change => change.held),
          changes.map(() => 0),
        )
      }),
    ),
  )

  it.effect('a view that closes does not lose the change that waits, and then the session ends', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        yield* one.cut
        yield* a.set('count', 4)
        yield* a.close
        yield* one.join
        yield* b.shows({ count: 4 })
        yield* one.watching(0)
        // A view opened afterwards is a new session, which reads what was saved.
        const again = yield* open(one)
        yield* again.shows({ count: 4 })
      }),
    ),
  )

  it.effect('nothing within three seconds is shown as nothing, until the values come', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const b = yield* open(yield* makeDevice(kernel, { as: human('bob') }))
        yield* b.set('count', 6)
        yield* until(kernel, 6)
        const one = yield* makeDevice(kernel, { connected: false })
        const a = yield* open(one)
        assert.deepStrictEqual(yield* a.seen, { loaded: false, values: {} })
        yield* TestClock.adjust('3 seconds')
        yield* a.shows({})
        yield* a.says('offline')
        yield* one.join
        yield* a.shows({ count: 6 })
        yield* a.quiet
      }),
    ),
  )
})

it.effect('a change no person pressed for never wins over one a person made', () =>
  run(
    Effect.gen(function* () {
      const kernel = yield* start()
      const { one, two, a, b } = yield* pair(kernel)
      yield* a.set('count', 1)
      yield* a.shows({ count: 1 })
      yield* b.shows({ count: 1 })
      yield* Effect.all([a.set('count', 2, { pressed: false }), b.set('count', 2, { pressed: false })], { concurrency: 'unbounded' })
      yield* a.shows({ count: 2 })
      yield* b.shows({ count: 2 })
      yield* a.set('after-a', 1)
      yield* b.set('after-b', 1)
      yield* a.shows({ count: 2, 'after-a': 1, 'after-b': 1 })
      yield* b.shows({ count: 2, 'after-a': 1, 'after-b': 1 })
      assert.strictEqual((yield* stored(kernel)).find(entry => entry.key === 'count')?.revision, 2)
      assert.isTrue([...one.sent, ...two.sent].some(call => call.changes.some(change => change.value === 2 && change.held === 1)))

      // A person sets 9 before this device hears of it.
      yield* one.hold
      yield* b.set('count', 9)
      yield* until(kernel, 9)
      yield* a.set('count', 3, { pressed: false })
      yield* a.says('gave-way')
      yield* a.shows({ count: 9, 'after-a': 1, 'after-b': 1 })
      yield* one.release
      assert.strictEqual((yield* stored(kernel)).find(entry => entry.key === 'count')?.value, 9)
    }),
  ),
)

describe('a change that is not saved', () => {
  it.effect('is shown to a person who may only read, and a later value goes over it', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start(readersPlugin)
        const b = yield* open(yield* makeDevice(kernel, { as: human('bob') }))
        yield* b.shows({})
        const one = yield* makeDevice(kernel, { as: human('reader') })
        const a = yield* open(one)
        yield* a.set('count', 1)
        assert.strictEqual(yield* a.says('read-only'), 'Changes here are not saved: you can read this thread, but not write in it.')
        yield* a.shows({ count: 1 })
        yield* b.set('count', 2)
        yield* a.shows({ count: 2 })
        assert.deepStrictEqual(one.sent, [])
      }),
    ),
  )

  it.effect('stays in the window while the owner closed the panel, or knows none', () =>
    run(
      Effect.gen(function* () {
        const panels = new Map<string, { readonly panel: string; readonly closed?: string }>([['old', { panel: 'notes' }]])
        const notes = definePlugin({
          id: 'notes',
          version: '1',
          operations: [],
          setup: Effect.succeed(sharePanel({ kind: 'note', plugin: 'notes', resolve: ({ id }) => Effect.sync(() => panels.get(id)) })),
        })
        const kernel = yield* start(notes)
        const refresh = SharedPanels.refresh({ thread: 't1', kind: 'note' }).pipe(Effect.provideService(Kernel, kernel), withInvocation(human('alice')))
        const one = yield* makeDevice(kernel)
        const old = yield* open(one, { thread: 't1', kind: 'note', id: 'old' })
        yield* old.set('text', 'kept')
        yield* until(kernel, 'kept', { thread: 't1', kind: 'note', id: 'old' })
        panels.set('old', { panel: 'notes', closed: 'A newer version is open.' })
        yield* refresh
        assert.strictEqual(yield* old.says('closed'), 'A newer version is open. Changes here are not saved.')
        const before = one.sent.length
        yield* old.set('text', 'mine')
        yield* old.shows({ text: 'mine' })
        assert.lengthOf(one.sent, before)

        const none = yield* open(one, { thread: 't1', kind: 'note', id: 'new' })
        assert.include(yield* none.says('not-kept'), 'this thread does not know this panel')
        yield* none.shows({})
        panels.set('new', { panel: 'notes' })
        yield* refresh
        yield* none.shows({ text: 'kept' })
        yield* none.quiet
      }),
    ),
  )

  it.effect('waits while the plugin is off, and is saved once it is on', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([counterPlugin])
        const a = yield* open(yield* makeDevice(kernel))
        assert.include(yield* a.says('off'), 'notre plugins enable shared-panels')
        yield* a.set('count', 8)
        yield* a.shows({ count: 8 })
        yield* kernel.reload([sharedPanelsPlugin(), counterPlugin])
        yield* a.quiet
        const b = yield* open(yield* makeDevice(kernel, { as: human('bob') }))
        yield* b.shows({ count: 8 })
        yield* a.shows({ count: 8 })
      }),
    ),
  )

  it.effect('waits as well for somebody who is not the owner, who is told only that nothing is saved now', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([counterPlugin])
        const a = yield* open(yield* makeDevice(kernel, { guest: true }))
        assert.strictEqual(yield* a.says('off'), notServed)
        yield* a.set('count', 8)
        yield* a.shows({ count: 8 })
        yield* kernel.reload([sharedPanelsPlugin(), counterPlugin])
        yield* until(kernel, 8)
        yield* a.quiet
        yield* a.shows({ count: 8 })
      }),
    ),
  )

  it.effect('is saved in a view that stayed open while the plugin was turned off and on again', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const a = yield* open(yield* makeDevice(kernel, { guest: true }))
        yield* a.set('count', 1)
        yield* until(kernel, 1)
        yield* kernel.reload([counterPlugin])
        yield* a.set('count', 2)
        // The watch that was open ends with other words first; these are of a call the server refused.
        yield* a.notice.pipe(
          Stream.filter(notice => notice?.text === notServed),
          Stream.runHead,
        )
        yield* kernel.reload([sharedPanelsPlugin(), counterPlugin])
        yield* a.quiet
        yield* a.set('count', 3)
        yield* until(kernel, 3)
        yield* a.quiet
        yield* a.shows({ count: 3 })
      }),
    ),
  )

  it.effect('stays on the screen when only setting is not served, and goes out again every 30 seconds at most', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const b = yield* open(yield* makeDevice(kernel, { as: human('bob') }))
        const one = yield* makeDevice(kernel, { withheld: [sharedPanelsSet.id] })
        const a = yield* open(one)
        yield* a.shows({})
        yield* a.set('count', 1)
        assert.strictEqual(yield* a.says('off'), notServed)
        yield* a.set('other', 2)
        // What others set still comes, and does not make it try again.
        yield* b.set('theirs', 3)
        yield* a.shows({ count: 1, other: 2, theirs: 3 })
        yield* TestClock.adjust('29 seconds')
        assert.lengthOf(one.sent, 1)
        yield* TestClock.adjust('1 second')
        yield* one.calls(2)
        yield* TestClock.adjust('29 seconds')
        assert.lengthOf(one.sent, 2)
        assert.strictEqual(yield* a.says('off'), notServed)
        yield* a.shows({ count: 1, other: 2, theirs: 3 })
      }),
    ),
  )

  it.effect('is said to be a matter of rights when a policy refuses it', () =>
    run(
      Effect.gen(function* () {
        const policy = definePlugin({
          id: 'members',
          version: '1',
          operations: [],
          setup: Effect.succeed([contribute(sharedPanelsSet).admit({ name: 'access', guard: () => Effect.succeed(Verdict.deny('no queue right')) })]),
        })
        const a = yield* open(yield* makeDevice(yield* start(policy), { guest: true }))
        yield* a.shows({})
        yield* a.set('count', 1)
        assert.strictEqual(yield* a.says('read-only'), 'Changes here are not saved: you can read this thread, but not write in it.')
        yield* a.shows({ count: 1 })
      }),
    ),
  )

  it.effect('is the only one of its call that is refused', () =>
    run(
      Effect.gen(function* () {
        const kernel = yield* start()
        const { one, a, b } = yield* pair(kernel)
        yield* one.cut
        yield* a.set('left', 1)
        yield* a.set('bad', 'three')
        yield* a.set('right', 2)
        yield* one.join
        assert.include(yield* a.says('failed'), 'This change is not saved: A panel of the kind "counter" does not take the value of "bad"')
        yield* b.shows({ left: 1, right: 2 })
        yield* a.shows({ left: 1, bad: 'three', right: 2 })
        yield* a.says('failed')
        // The next one that is saved leaves the warning about `bad` standing.
        yield* a.set('left', 3)
        yield* b.shows({ left: 3, right: 2 })
        yield* a.says('failed')
        yield* a.shows({ left: 3, bad: 'three', right: 2 })
        // Setting `bad` again, to a value the kind takes, clears it.
        yield* a.set('bad', 4)
        yield* b.shows({ left: 3, bad: 4, right: 2 })
        yield* a.shows({ left: 3, bad: 4, right: 2 })
        yield* a.quiet
        // Another client saving the refused key shows its value, with no notice.
        yield* a.set('later', 'text')
        assert.include(yield* a.says('failed'), 'does not take the value of "later"')
        yield* b.set('later', 5)
        yield* b.shows({ left: 3, bad: 4, right: 2, later: 5 })
        yield* a.shows({ left: 3, bad: 4, right: 2, later: 5 })
        yield* a.quiet
      }),
    ),
  )

  it.effect('gives way to a newer value when it waited behind a call the server could not take', () =>
    run(
      Effect.gen(function* () {
        const { plugin, called, answer } = yield* trouble
        const kernel = yield* start(plugin)
        const { a, b } = yield* pair(kernel)
        yield* a.set('count', 1)
        yield* called
        yield* a.set('other', 5)
        yield* Deferred.fail(answer, stormy)
        yield* a.says('failed')
        yield* b.set('other', 9)
        yield* until(kernel, 9)
        yield* TestClock.adjust('30 seconds')
        yield* a.says('gave-way')
        yield* a.shows({ count: 1, other: 9 })
        yield* b.shows({ count: 1, other: 9 })
      }),
    ),
  )

  it.effect('gives way to a newer value when the feed ended while it waited', () =>
    run(
      Effect.gen(function* () {
        const { plugin, called, answer, watch } = yield* trouble
        const kernel = yield* start(plugin)
        const { a, b } = yield* pair(kernel)
        yield* a.set('count', 1)
        yield* called
        yield* a.set('other', 5)
        yield* Deferred.fail(watch, stormy)
        yield* a.told
        yield* Deferred.succeed(answer, undefined)
        yield* until(kernel, 1)
        yield* b.set('other', 9)
        yield* until(kernel, 9)
        yield* TestClock.adjust('30 seconds')
        yield* a.says('gave-way')
        yield* a.shows({ count: 1, other: 9 })
        yield* b.shows({ count: 1, other: 9 })
      }),
    ),
  )

  it.effect('says what the server said when the feed failed, and "Not connected" only without a connection', () =>
    run(
      Effect.gen(function* () {
        const { plugin, called, watch } = yield* trouble
        const kernel = yield* start(plugin)
        const { one, a } = yield* pair(kernel)
        yield* a.set('count', 1)
        yield* called
        yield* Deferred.fail(watch, stormy)
        const text = yield* a.told
        assert.include(text, 'the storage did not answer')
        assert.include(text, 'tried again by itself')
        assert.notInclude(text, 'Not connected')
        yield* one.cut
        assert.include(yield* a.says('offline'), 'Not connected.')
      }),
    ),
  )
})
