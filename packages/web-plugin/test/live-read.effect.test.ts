// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, type Duration, Effect, PubSub, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { ReadsLetGo } from '@notrecode/transport/client'
import { LiveRead } from '../src/live-read.ts'
import { LiveTrouble, type TroubleState } from '../src/live-trouble.ts'

/**
 * A view that restarted its read on each change never got an answer while changes came faster than the read, and kept a
 * server busy with reads nobody waited for. A live read finishes, then reads once more for what changed meanwhile.
 */

/** A state that changes, a read of it that takes `takes` milliseconds, and what a view following it was told. */
const followed = (options: {
  readonly takes: (read: number) => number
  readonly fails?: (read: number) => boolean
  /** The server broke: a failure that passes by itself, unlike `fails`. */
  readonly breaks?: (read: number) => boolean
  readonly trouble?: LiveTrouble
  readonly opensWithWord?: boolean
  readonly alreadyRead?: boolean
  readonly rest?: { readonly atLeast: Duration.Input; readonly since: number | null }
  readonly answersWithin?: Duration.Input
}) =>
  Effect.gen(function* () {
    // As the server's stream: a change nobody follows is gone.
    const changes = yield* PubSub.unbounded<void>()
    const shown: Array<string> = []
    const starts: Array<number> = []
    const ends: Array<number> = []
    const state = { value: 0, shown, starts, ends }
    const read = Effect.gen(function* () {
      const nth = state.starts.push(yield* Clock.currentTimeMillis)
      const value = state.value
      state.ends.push(yield* Effect.delay(Clock.currentTimeMillis, options.takes(nth)))
      if (options.breaks?.(nth) === true) return yield* Effect.fail({ _tag: 'InternalError' })
      if (options.fails?.(nth) === true) return yield* Effect.fail('the read broke')

      return `${value}`
    })
    yield* LiveRead.follow({
      opensWithWord: options.opensWithWord ?? false,
      alreadyRead: options.alreadyRead ?? false,
      changes: Stream.fromPubSub(changes),
      read,
      ...(options.rest === undefined ? {} : { rest: options.rest }),
      ...(options.answersWithin === undefined ? {} : { answersWithin: options.answersWithin }),
      ...(options.trouble === undefined ? {} : { trouble: options.trouble }),
      failed: error => `failed: ${typeof error === 'string' ? error : error._tag}`,
    }).pipe(
      Stream.runForEach(message => Effect.sync(() => shown.push(message))),
      Effect.forkScoped,
    )
    yield* TestClock.adjust(0)
    const change = Effect.suspend(() => {
      state.value += 1
      return PubSub.publish(changes, undefined)
    })

    return { state, change }
  })

/** The browser tab, turned hidden or visible by the test. */
const tab = Effect.gen(function* () {
  let visibility: 'hidden' | 'visible' = 'visible'
  yield* Effect.acquireRelease(
    Effect.sync(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })),
    () => Effect.sync(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })),
  )

  return (next: 'hidden' | 'visible') =>
    Effect.andThen(
      Effect.sync(() => {
        visibility = next
        document.dispatchEvent(new Event('visibilitychange'))
      }),
      TestClock.adjust(0),
    )
})

/** `for` seconds of a change every 100 ms. */
const busy = (change: Effect.Effect<unknown>, seconds: number) =>
  Effect.repeat(Effect.andThen(change, TestClock.adjust('100 millis')), { times: seconds * 10 - 1 })

describe('LiveRead.follow', () => {
  it.effect('answers while changes never pause, waits between two reads, and shows the last change', () =>
    Effect.gen(function* () {
      const { state, change } = yield* followed({ takes: () => 300 })
      yield* busy(change, 10)
      assert.isAtLeast(state.shown.length, 4, 'a newer answer about every 2.3 s, although a change comes every 100 ms')
      assert.isAtMost(state.starts.length, 6, 'never one read right after another')
      const rests = state.starts.slice(1).map((start, index) => start - (state.ends[index] ?? 0))
      assert.isTrue(
        rests.every(rest => rest >= 150),
        `the rest before each read: ${rests.join(', ')}`,
      )
      yield* TestClock.adjust('2300 millis')
      assert.strictEqual(state.shown.at(-1), '100')
      const reads = state.starts.length
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(state.starts.length, reads, 'with nothing more to show, it rests')
    }),
  )

  it.effect('reads once more for a change made while the first read runs', () =>
    Effect.gen(function* () {
      const { state, change } = yield* followed({ takes: () => 1000 })
      yield* TestClock.adjust('500 millis')
      yield* change
      yield* TestClock.adjust('3 seconds')
      assert.deepStrictEqual(state.shown, ['0', '1'])
    }),
  )

  it.effect('a refused read is told at once, one that never answers is asked again, and the change made meanwhile is still shown', () =>
    Effect.gen(function* () {
      const broken = yield* followed({ takes: () => 1000, fails: read => read === 1 })
      yield* TestClock.adjust('500 millis')
      yield* broken.change
      yield* TestClock.adjust('3 seconds')
      assert.deepStrictEqual(broken.state.shown, ['failed: the read broke', '1'])

      const silent = yield* followed({ takes: read => (read === 1 ? 3_600_000 : 100) })
      yield* TestClock.adjust('1 second')
      yield* silent.change
      yield* TestClock.adjust('13 seconds')
      assert.deepStrictEqual(silent.state.shown, [])
      yield* TestClock.adjust('10 seconds')
      assert.deepStrictEqual(silent.state.shown, ['1'], 'asked again by itself, once for the change too, and nothing said')
      yield* silent.change
      yield* TestClock.adjust('3 seconds')
      assert.deepStrictEqual(silent.state.shown, ['1', '2'], 'a change after it is read as ever')
    }),
  )

  it.effect('a change made while the next try runs is read after it', () =>
    Effect.gen(function* () {
      const { state, change } = yield* followed({ takes: read => (read === 1 ? 3_600_000 : 1_000) })
      yield* TestClock.adjust('17500 millis')
      yield* change
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(state.shown, ['0', '1'])
    }),
  )

  it.effect('a hidden browser tab reads nothing, and once when it is shown again', () =>
    Effect.gen(function* () {
      const turn = yield* tab
      const { state, change } = yield* followed({ takes: () => 100 })
      yield* TestClock.adjust('1 second')
      yield* turn('hidden')
      yield* busy(change, 5)
      assert.strictEqual(state.starts.length, 1, 'only the read from before')
      yield* turn('visible')
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(state.shown, ['0', '50'])
    }),
  )

  it.effect('a watch that opens with a word is read once for it, and one that says nothing is read after 2 s', () =>
    Effect.gen(function* () {
      const spoken = yield* followed({ takes: () => 100, opensWithWord: true })
      yield* TestClock.adjust('500 millis')
      assert.strictEqual(spoken.state.starts.length, 0, 'the read waits for the word')
      yield* spoken.change
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(spoken.state.shown, ['1'])
      yield* spoken.change
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(spoken.state.shown, ['1', '2'])

      const silent = yield* followed({ takes: () => 100, opensWithWord: true })
      yield* TestClock.adjust('2100 millis')
      assert.deepStrictEqual(silent.state.shown, ['0'])
    }),
  )

  it.effect('a view that already holds an answer reads for the first change, and for what a hidden tab missed', () =>
    Effect.gen(function* () {
      const turn = yield* tab
      const { state, change } = yield* followed({ takes: () => 100, alreadyRead: true })
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(state.shown, [], 'nothing changed yet')
      yield* change
      yield* TestClock.adjust('3 seconds')
      assert.deepStrictEqual(state.shown, ['1'])
      yield* turn('hidden')
      yield* change
      yield* turn('visible')
      yield* TestClock.adjust('3 seconds')
      assert.deepStrictEqual(state.shown, ['1', '2'], 'the tab heard nothing while hidden, so it reads')
    }),
  )

  it.effect('a view that holds an answer but starts in a hidden tab reads once it is shown', () =>
    Effect.gen(function* () {
      const turn = yield* tab
      yield* turn('hidden')
      const { state, change } = yield* followed({ takes: () => 100, alreadyRead: true })
      yield* change
      yield* turn('visible')
      yield* TestClock.adjust('3 seconds')
      assert.deepStrictEqual(state.shown, ['1'])
    }),
  )

  it.effect('a costly read rests between two starts, however the changes pause, and still shows the last change', () =>
    Effect.gen(function* () {
      const { state, change } = yield* followed({ takes: () => 1000, rest: { atLeast: '10 seconds', since: null } })
      yield* Effect.repeat(Effect.andThen(change, TestClock.adjust('1 second')), { times: 24 })
      yield* TestClock.adjust('1 minute')
      const [first = -1, ...later] = state.starts
      assert.strictEqual(first, 0, 'the first read waits for nothing')
      const gaps = later.map((start, index) => start - (state.starts[index] ?? 0))
      assert.isTrue(
        gaps.every(gap => gap >= 10_000),
        `between two starts: ${gaps.join(', ')}`,
      )
      assert.strictEqual(state.starts.length, 4)
      assert.strictEqual(state.shown.at(-1), '25')
    }),
  )

  it.effect('a view that read 4 s ago waits the rest out, then reads once for all that changed', () =>
    Effect.gen(function* () {
      yield* TestClock.adjust('4 seconds')
      const { state, change } = yield* followed({ takes: () => 100, rest: { atLeast: '10 seconds', since: 0 } })
      yield* change
      yield* TestClock.adjust('5 seconds')
      assert.deepStrictEqual(state.starts, [])
      yield* change
      yield* TestClock.adjust('30 seconds')
      assert.deepStrictEqual([state.starts, state.shown], [[10_000], ['2']])
    }),
  )

  it.effect('a tab shown again rests as well', () =>
    Effect.gen(function* () {
      const turn = yield* tab
      const { state, change } = yield* followed({ takes: () => 100, rest: { atLeast: '10 seconds', since: null } })
      yield* TestClock.adjust('1 second')
      yield* turn('hidden')
      yield* change
      yield* turn('visible')
      yield* TestClock.adjust('30 seconds')
      assert.deepStrictEqual(
        [state.starts, state.shown],
        [
          [0, 10_000],
          ['0', '1'],
        ],
      )
    }),
  )

  it.effect('a read known to be slow is shown when it takes longer than most, and is lost past its own limit', () =>
    Effect.gen(function* () {
      const slow = yield* followed({ takes: () => 40_000, answersWithin: '1 minute' })
      yield* TestClock.adjust('41 seconds')
      assert.deepStrictEqual(slow.state.shown, ['0'])
      const lost = yield* followed({ takes: () => 90_000, answersWithin: '1 minute' })
      yield* TestClock.adjust('61 seconds')
      assert.deepStrictEqual(lost.state.shown, [], 'one failed try is not told')
      yield* TestClock.adjust('62 seconds')
      assert.deepStrictEqual(lost.state.shown, ['failed: ReadTimedOut'])
    }),
  )

  // Owner 2026-12-26: a server slow for three minutes said the same error many times.
  it.effect('a trouble that lasts is told once, tried again after growing pauses however often things change, and ends by itself', () =>
    Effect.gen(function* () {
      const { state, change } = yield* followed({ takes: () => 0, breaks: read => read <= 7 })
      yield* busy(change, 29)
      assert.deepStrictEqual([state.starts, state.shown], [[0, 2_000, 6_000, 14_000], []], 'a short trouble says nothing')
      yield* busy(change, 100)
      assert.deepStrictEqual(state.starts, [0, 2_000, 6_000, 14_000, 30_000, 62_000, 122_000])
      assert.deepStrictEqual(state.shown, ['failed: InternalError'])
      yield* TestClock.adjust('1 minute')
      assert.strictEqual(state.shown.at(-1), '1290')
      assert.strictEqual(state.shown.filter(each => each.startsWith('failed')).length, 1)
    }),
  )

  it.effect('a read slower than its time gets twice as long at the next try, so it answers in the end', () =>
    Effect.gen(function* () {
      const { state } = yield* followed({ takes: () => 20_000 })
      yield* TestClock.adjust('38 seconds')
      assert.deepStrictEqual([state.starts, state.shown], [[0, 17_000], ['0']])
    }),
  )

  it.effect('views that share a trouble tell it together: one state while any of them fails, and one Retry for all', () =>
    Effect.gen(function* () {
      const trouble = yield* LiveTrouble.make
      const states: Array<TroubleState> = []
      yield* trouble.state.pipe(
        Stream.runForEach(state => Effect.sync(() => states.push(state))),
        Effect.forkScoped,
      )
      const refuses = { on: true }
      const views = yield* Effect.forEach([1, 2, 3], () => followed({ takes: () => 0, fails: () => refuses.on, trouble }))
      yield* TestClock.adjust('31 seconds')
      assert.deepStrictEqual(
        views.map(view => [view.state.starts.length, view.state.shown.length]),
        [
          [5, 0],
          [5, 0],
          [5, 0],
        ],
        'no view says it itself',
      )
      assert.deepStrictEqual(states, ['none', 'waits'])
      refuses.on = false
      yield* trouble.retry
      yield* TestClock.adjust(0)
      assert.deepStrictEqual(
        views.map(view => view.state.shown),
        [['0'], ['0'], ['0']],
      )
      assert.strictEqual(states.at(-1), 'none')
    }),
  )

  it.effect('a try a person asks for may join a read already on its way, so the change made meanwhile is still read after it', () =>
    Effect.gen(function* () {
      const trouble = yield* LiveTrouble.make
      const { state, change } = yield* followed({ takes: () => 0, breaks: read => read === 1, trouble })
      yield* TestClock.adjust('1 second')
      yield* change
      yield* trouble.retry
      yield* TestClock.adjust(0)
      assert.deepStrictEqual(state.starts, [0, 1_000])
      yield* TestClock.adjust('3 seconds')
      assert.strictEqual(state.starts.length, 3)
    }),
  )

  // 2026-12-31: a Retry right after a read was given up joined it, kept 2 s by the connection, and waited for nothing.
  it.effect('every try lets go of its read when it is given up, so a Retry never joins a lost one', () =>
    Effect.gen(function* () {
      const letGo = yield* Deferred.make<boolean>()
      const changes = yield* PubSub.unbounded<void>()
      yield* LiveRead.follow({
        changes: Stream.fromPubSub(changes),
        read: Effect.gen(function* () {
          return yield* ReadsLetGo
        }),
      }).pipe(
        Stream.runForEach(value => Deferred.succeed(letGo, value)),
        Effect.forkScoped,
      )
      assert.isTrue(yield* Deferred.await(letGo))
    }),
  )
})
