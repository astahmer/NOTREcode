import { assert, describe, it } from '@effect/vitest'
import { catchUpPlugin } from '@notrecode/catch-up'
import { catchUpInstallation } from '@notrecode/catch-up/contracts'
import { changesOf, InstallationFacts } from '@notrecode/catch-up/installation'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { Deferred, Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * `catchUp.installation` over peers that answer, change and fail: the second check says only what changed, and a source
 * that does not answer is unknown, never "nothing changed" and never "gone".
 */

const database = temporaryDatabase('catch-up-installation.db')
const alice = withInvocation(human('alice'))
const bob = withInvocation(human('bob'))

class Down extends Schema.TaggedError<Down>()('Down', { message: Schema.String }) {}
const peer = <const Id extends string>(id: Id) =>
  defineOperation({ id, kind: 'query', description: 'A peer the check reads.', input: Schema.Json, output: Schema.Json, error: Down })

const peers = {
  main: peer('landing.main'),
  queue: peer('landing.queue'),
  history: peer('landing.history'),
  targets: peer('machine.targets'),
  metrics: peer('machine.metrics'),
  accounts: peer('accounts.list'),
  status: defineOperation({
    id: 'machine.status',
    kind: 'stream',
    description: 'A peer the check reads.',
    input: Schema.Json,
    output: Schema.Json,
    error: Down,
  }),
  asks: peer('workstream.asks.list'),
}

const account = (percent: number) => [
  { account: { id: 'claude-a' }, quota: { state: 'known', exhausted: percent === 0 }, left: { session: { percent }, week: { percent: 80 } } },
]

const ask = (key: string, stage: string, waits: boolean) => ({ key, title: key, stage, attention: waits ? { action: 'decide' } : null })

const setup = Effect.gen(function* () {
  const askReads = yield* Ref.make(0)
  /** What the asks wait for before they answer, and one signal per answer given. */
  const askGate = yield* Ref.make<Effect.Effect<void>>(Effect.void)
  const askStarts = yield* Queue.unbounded<void>()
  /** While set, the landing queue starts, never answers and takes for ever to stop. */
  const stuck = yield* Ref.make(false)
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const session = yield* Ref.make(60)
  const down = yield* Ref.make(false)
  /** While set, the asks answer with a project whose commits the board has not read yet. */
  const behind = yield* Ref.make(false)
  const peersPlugin = definePlugin({
    id: 'peers',
    version: '1.0.0',
    operations: Object.values(peers),
    setup: Effect.succeed([
      contribute(peers.main).impl({ name: 'main', run: () => Effect.succeed({ sha: '8f3a2c1d9e0f1234', status: 'green', reds: [] }) }),
      contribute(peers.queue).impl({
        name: 'queue',
        run: () =>
          Effect.gen(function* () {
            if (yield* Ref.get(stuck)) {
              yield* Deferred.succeed(started, undefined)
              yield* Effect.uninterruptible(Deferred.await(release))
            }

            return { entries: [{ bookmark: 'l-old', status: 'pushed', lander: null }], open: [] }
          }),
      }),
      contribute(peers.history).impl({ name: 'history', run: () => Effect.succeed({ rows: [] }) }),
      contribute(peers.targets).impl({ name: 'targets', run: () => Effect.succeed({ targets: [{ _tag: 'Local', name: 'laptop' }] }) }),
      // The full reading lists every process: this machine is read through its status instead.
      contribute(peers.metrics).impl({ name: 'metrics', run: () => Effect.fail(new Down({ message: 'the full reading was asked for' })) }),
      contribute(peers.status).impl({
        name: 'status',
        run: () => Stream.concat(Stream.succeed({ host: { cores: 10 }, load: { five: 5 }, disk: { availableBytes: 200_000_000_000 } }), Stream.never),
      }),
      contribute(peers.accounts).impl({
        name: 'accounts',
        run: () =>
          Effect.gen(function* () {
            if (yield* Ref.get(down)) return yield* Effect.fail(new Down({ message: 'the account store is closed' }))

            return account(yield* Ref.get(session))
          }),
      }),
      contribute(peers.asks).impl({
        name: 'asks',
        run: () =>
          Effect.gen(function* () {
            yield* Ref.update(askReads, count => count + 1)
            yield* Queue.offer(askStarts, undefined)
            yield* Effect.flatten(Ref.get(askGate))

            return {
              rows: [ask('Untouched', 'queued', false), ask('Under way', 'in-progress', false), ask('Undecided', 'in-progress', true)],
              projects: [{ name: 'Shop', commits: (yield* Ref.get(behind)) ? 'behind' : 'current' }],
            }
          }),
      }),
    ]),
  })
  const kernel = yield* makeKernelWithBus([threadsPlugin, peersPlugin, catchUpPlugin()])

  return {
    session,
    down,
    behind,
    askReads,
    askGate,
    askStarts,
    stuck,
    started,
    release,
    check: (full?: boolean) => kernel.invoke(catchUpInstallation, full === undefined ? {} : { full }),
  }
})

describe('catchUp.installation', () => {
  it.effect('a fresh kernel compares with the last check of this caller across a restart', () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { check } = yield* setup
          assert.strictEqual((yield* check().pipe(alice)).state, 'first')
        }),
      )
      const { check, session } = yield* setup
      assert.strictEqual((yield* check().pipe(bob)).state, 'first')
      yield* Ref.set(session, 0)
      const resumed = yield* check().pipe(alice)
      assert.strictEqual(resumed.state, 'changed')
      assert.isNotNull(resumed.since)
      assert.deepStrictEqual(resumed.now, [])
      assert.deepStrictEqual(resumed.changes, [{ source: 'accounts', text: 'claude-a: quota spent', before: 'claude-a: session 60% left, week 80% left' }])
    }).pipe(Effect.provide(database)),
  )

  it.effect('lists everything once, then one line while nothing changed', () =>
    Effect.gen(function* () {
      const { session, askReads, check } = yield* setup
      const first = yield* check().pipe(alice)
      assert.strictEqual(first.state, 'first')
      assert.deepStrictEqual(first.unknown, [])
      assert.deepStrictEqual(first.now, [
        { source: 'main', text: 'main 8f3a2c1d9e0f is green' },
        { source: 'landing', text: 'nothing landing, 0 waiting' },
        { source: 'machines', text: 'laptop: load fine (5.0 on 10 cores), free disk fine (200 GB)' },
        { source: 'accounts', text: 'claude-a: session 60% left, week 80% left' },
        { source: 'asks', text: 'Undecided: waits for the owner’s decision' },
        { source: 'asks', text: 'Untouched: nobody started it' },
      ])
      assert.strictEqual(yield* Ref.get(askReads), 1, 'the asks are read once a check: each read walks every project')
      // The same level with another number is not news.
      yield* Ref.set(session, 55)
      const second = yield* check().pipe(alice)
      assert.deepStrictEqual([second.state, second.changes, second.now], ['unchanged', [], []])
      assert.strictEqual((yield* check().pipe(bob)).state, 'first', 'another caller has its own last check')
      assert.strictEqual((yield* check(true).pipe(alice)).now.length, 6)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a source that fails is unknown, and what it said before is compared once it answers again', () =>
    Effect.gen(function* () {
      const { session, down, check } = yield* setup
      yield* check().pipe(alice)
      yield* Ref.set(down, true)
      const blind = yield* check().pipe(alice)
      assert.strictEqual(blind.state, 'incomplete')
      assert.deepStrictEqual(blind.changes, [])
      assert.deepStrictEqual(blind.unknown, [{ source: 'accounts', reason: 'the account store is closed' }])
      yield* Ref.set(down, false)
      yield* Ref.set(session, 0)
      const back = yield* check().pipe(alice)
      assert.strictEqual(back.state, 'changed')
      assert.deepStrictEqual(back.changes, [{ source: 'accounts', text: 'claude-a: quota spent', before: 'claude-a: session 60% left, week 80% left' }])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a source that is slow to stop never holds the check past its patience', () =>
    Effect.gen(function* () {
      const { stuck, started, release, check } = yield* setup
      yield* Ref.set(stuck, true)
      const checking = yield* check().pipe(alice, Effect.forkChild)
      yield* Deferred.await(started)
      yield* TestClock.adjust('1 second')
      const answer = yield* Fiber.join(checking)
      assert.deepStrictEqual(answer.unknown, [{ source: 'landing', reason: 'landing.queue did not answer in 1000 ms' }])
      assert.isTrue(answer.now.some(line => line.source === 'accounts'))
      yield* Deferred.succeed(release, undefined)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a source slower than every check still answers: its read goes on, is shared, and is shown with its age', () =>
    Effect.gen(function* () {
      const { askGate, askReads, askStarts, check } = yield* setup
      const first = yield* Deferred.make<void>()
      yield* Ref.set(askGate, Deferred.await(first))
      const late = Effect.gen(function* () {
        const checking = yield* check(true).pipe(alice, Effect.forkChild)
        yield* Effect.yieldNow
        yield* TestClock.adjust('1 second')
        return yield* Fiber.join(checking)
      })
      const asksOf = (answer: { readonly now: ReadonlyArray<{ readonly source: string; readonly text: string }> }) =>
        answer.now.filter(line => line.source === 'asks').map(line => line.text)

      const blind = yield* late
      yield* Queue.take(askStarts)
      assert.deepStrictEqual(blind.unknown, [{ source: 'asks', reason: 'workstream.asks.list did not answer in 1000 ms' }])
      yield* late
      assert.strictEqual(yield* Ref.get(askReads), 1, 'a check made while the asks are read waits for that read')

      // The read ends between two checks, and the next read is as slow.
      yield* Deferred.succeed(first, undefined)
      yield* TestClock.adjust('1 second')
      yield* Ref.set(askGate, Effect.never)
      yield* TestClock.adjust('3 minutes')
      const older = yield* late
      assert.deepStrictEqual(asksOf(older), ['Undecided: waits for the owner’s decision', 'Untouched: nobody started it'])
      assert.deepStrictEqual(older.unknown, [{ source: 'asks', reason: 'workstream.asks.list is still reading: shown as it was 3 min ago' }])
      assert.strictEqual(yield* Ref.get(askReads), 2)
    }).pipe(Effect.provide(database)),
  )

  // The asks answer, but a project's commits are still behind after their wait: those stages are not read yet, so the check
  // says so as unknown and keeps the asks it showed, and nothing is reported as gone.
  it.effect('an asks read whose project still waits for commits is unknown, and the asks shown before are kept', () =>
    Effect.gen(function* () {
      const { behind, check } = yield* setup
      const first = yield* check().pipe(alice)
      assert.strictEqual(first.state, 'first')
      yield* Ref.set(behind, true)
      const waiting = yield* check().pipe(alice)
      assert.deepStrictEqual(waiting.unknown, [{ source: 'asks', reason: 'workstream.asks.list did not read the commits of Shop in time' }])
      assert.deepStrictEqual(waiting.changes, [], 'the asks the board did not read are not reported as gone')
      yield* Ref.set(behind, false)
      const back = yield* check().pipe(alice)
      assert.deepStrictEqual([back.state, back.unknown, back.changes], ['unchanged', [], []])
    }).pipe(Effect.provide(database)),
  )

  it.effect('a source that was silent in the first check is listed as it stands when it answers, never as changes', () =>
    Effect.gen(function* () {
      const { askGate, session, check } = yield* setup
      const answers = yield* Deferred.make<void>()
      yield* Ref.set(askGate, Deferred.await(answers))
      const late = Effect.gen(function* () {
        const checking = yield* check().pipe(alice, Effect.forkChild)
        yield* Effect.yieldNow
        yield* TestClock.adjust('1 second')
        return yield* Fiber.join(checking)
      })
      assert.strictEqual((yield* late).state, 'first')
      assert.deepStrictEqual((yield* late).now, [])

      yield* Deferred.succeed(answers, undefined)
      yield* Ref.set(session, 0)
      const heard = yield* check().pipe(alice)
      assert.deepStrictEqual(heard.changes, [{ source: 'accounts', text: 'claude-a: quota spent', before: 'claude-a: session 60% left, week 80% left' }])
      assert.deepStrictEqual(heard.now, [
        { source: 'asks', text: 'Undecided: waits for the owner’s decision' },
        { source: 'asks', text: 'Untouched: nobody started it' },
      ])
      const after = yield* check().pipe(alice)
      assert.deepStrictEqual([after.state, after.changes, after.now], ['unchanged', [], []])
    }).pipe(Effect.provide(database)),
  )
})

describe('installation facts', () => {
  it('a landing is news once and is never gone, an agent that ended is', () => {
    const landing = InstallationFacts.landings([
      { n: 7, at: '2026-12-24 00:14:46', bookmark: 'l-beta', verdict: 'refused', sha: null, firstRed: 'a.test.ts > b' },
    ])
    const agent = InstallationFacts.agents([{ threadId: 't1', title: 'Fix the queue', current: 'waiting', waitingOn: 'a wake', unreadMail: 2 }])
    const quiet = () => false
    assert.deepStrictEqual(changesOf([], [...landing, ...agent], quiet), [
      { source: 'landing', text: 'l-beta refused: a.test.ts > b', before: null },
      { source: 'agents', text: 'Fix the queue: waiting on a wake, 2 unread messages', before: null },
    ])
    assert.deepStrictEqual(changesOf([...landing, ...agent], [], quiet), [
      { source: 'agents', text: 'no longer listed', before: 'Fix the queue: waiting on a wake, 2 unread messages' },
    ])
  })

  it('a main nobody checked whole is unknown, not green', () => {
    const [fact] = InstallationFacts.main({ sha: '8f3a2c1d9e0f1234', status: 'unknown', reds: [] })
    assert.strictEqual(fact?.text, 'main 8f3a2c1d9e0f is not fully checked yet: red or green is unknown')
  })
})
