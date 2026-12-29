import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Ref } from 'effect'
import { makeBoardHistory, type HistoryCovers } from '../src/board-history.ts'

/**
 * The held board reads answer from what they know while the repository's operation heads move. jj is held back here by a
 * gate the test opens. The heads are the files of `.jj/repo/op_heads/heads`, which the test writes itself, so no jj runs.
 */

const day = 24 * 60 * 60 * 1000

const repository = Effect.fn('board history test repository')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const heads = path.join(root, '.jj', 'repo', 'op_heads', 'heads')
  yield* fs.makeDirectory(heads, { recursive: true })
  const moveTo = (operation: string) =>
    Effect.gen(function* () {
      for (const each of yield* fs.readDirectory(heads)) yield* fs.remove(path.join(heads, each))
      yield* fs.writeFileString(path.join(heads, operation), '')
    })
  yield* moveTo('op-1')

  return { root, moveTo }
})

/** A refresh that counts its starts and finishes with `value` once the gate is open. */
const gated = (gate: Deferred.Deferred<void>, value: string, starts: Ref.Ref<number>) =>
  Effect.gen(function* () {
    yield* Ref.update(starts, count => count + 1)
    yield* Deferred.await(gate)

    return value
  })

/** A refresh that records the `since` it was started with, and finishes at once with `value`. */
const recording = (seen: Ref.Ref<Array<number | null>>, value: string) => (since: number | null) =>
  Effect.andThen(
    Ref.update(seen, each => [...each, since]),
    Effect.succeed(value),
  )

const nothingCached = Effect.succeed(Option.none<string>())

const revs = (...values: Array<string>): HistoryCovers => ({ revs: values, paths: [], since: null })

/** Covers the revisions and a window that starts at `since` (ms), or no window at all. */
const windowed = (since: number | null, ...values: Array<string>): HistoryCovers => ({ revs: values, paths: [], since })

/** A history scoped to the test, its refreshes ending with it. */
const withHistory = <A, E, R>(body: (history: ReturnType<typeof makeBoardHistory<string, string>>) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Effect.scope

      return yield* body(makeBoardHistory<string, string>({ scope, atMost: 8 }))
    }),
  )

/** A read asked now, then waited for: the refresh it started (or joined) has ended when this returns. */
const readSettled = (
  history: ReturnType<typeof makeBoardHistory<string, string>>,
  request: Parameters<ReturnType<typeof makeBoardHistory<string, string>>['read']>[0],
) =>
  Effect.gen(function* () {
    const asked = history.mark()
    const answer = yield* history.read(request, asked)
    yield* history.settle(request.key, asked, request.root)

    return answer
  })

describe('board history', () => {
  it.effect('waiting for the board leaves an already current history alone', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const seen = yield* Ref.make<Array<number | null>>([])
      const request = { root, key: 'bookmarks', covers: revs(), cached: nothingCached, refresh: recording(seen, 'main') }

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* readSettled(history, request)
          const asked = history.mark()
          const answer = yield* history.read(request)
          assert.strictEqual(answer.state, 'current')
          // A wider changelog can need a refresh even though the same repository's bookmarks are current.
          yield* history.settle(request.key, asked, root)
          assert.deepStrictEqual(yield* Ref.get(seen), [null])
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a move after a refresh leaves the answer behind even when the caller waited', () =>
    Effect.gen(function* () {
      const { root, moveTo } = yield* repository()
      const request = { root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => Effect.succeed('old') }

      yield* withHistory(history =>
        Effect.gen(function* () {
          const asked = history.mark()
          yield* readSettled(history, request)
          yield* moveTo('op-2')
          const answer = yield* history.read({ ...request, refresh: () => Effect.succeed('new') }, asked)

          assert.strictEqual(answer.state, 'behind')
          assert.deepStrictEqual(answer.value, Option.some('old'))
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a full cache with a refresh in progress still shares the next read', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const history = makeBoardHistory<string>({ scope: yield* Effect.scope, atMost: 1 })
      const starts = yield* Ref.make(0)
      const gate = yield* Deferred.make<void>()
      const first = { root, key: 'first', covers: revs(), cached: nothingCached, refresh: () => gated(gate, 'rows', starts) }
      const next = { ...first, key: 'next' }
      const asked = history.mark()
      yield* history.read(first)
      yield* history.read(next)
      yield* history.read(next)
      yield* Deferred.succeed(gate, undefined)
      yield* history.settle(next.key, asked, root)
      const answer = yield* history.read(next)

      assert.strictEqual(answer.state, 'current')
      assert.strictEqual(yield* Ref.get(starts), 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a known board answers at once as behind when the repository moved and jj is silent', () =>
    Effect.gen(function* () {
      const { root, moveTo } = yield* repository()
      const starts = yield* Ref.make(0)
      const open = yield* Deferred.make<void>()
      yield* Deferred.succeed(open, undefined)
      const shut = yield* Deferred.make<void>()

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(open, 'old', starts) })
          yield* moveTo('op-2')
          const answer = yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(shut, 'new', starts) })

          assert.deepStrictEqual(answer.value, Option.some('old'))
          assert.strictEqual(answer.state, 'behind')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a call that asked after the move waits for a refresh started after it, and the answer is current', () =>
    Effect.gen(function* () {
      const { root, moveTo } = yield* repository()
      const starts = yield* Ref.make(0)
      const open = yield* Deferred.make<void>()
      yield* Deferred.succeed(open, undefined)
      const shut = yield* Deferred.make<void>()

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(open, 'old', starts) })
          yield* moveTo('op-2')
          const asked = history.mark()
          const request = { root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(shut, 'new', starts) }
          yield* history.read(request, asked)
          const waiting = yield* Effect.forkChild(history.settle('rows', asked, root))
          yield* Deferred.succeed(shut, undefined)
          yield* Fiber.join(waiting)
          const answer = yield* history.read(request, asked)

          assert.deepStrictEqual(answer.value, Option.some('new'))
          assert.strictEqual(answer.state, 'current')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a call with a wait while a refresh runs: the first refresh ends, the answer comes from the second, and two start', () =>
    Effect.gen(function* () {
      const { root, moveTo } = yield* repository()
      const starts = yield* Ref.make(0)
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      yield* Deferred.succeed(second, undefined)

      yield* withHistory(history =>
        Effect.gen(function* () {
          // The first refresh starts with nothing held and stays running until the test opens its gate.
          yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(first, 'first', starts) })
          yield* moveTo('op-2')
          const asked = history.mark()
          const request = { root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(second, 'second', starts) }
          // The call arrives while the first refresh runs: it joins that one, and waits for a refresh started after it asked.
          yield* history.read(request, asked)
          const waiting = yield* Effect.forkChild(history.settle('rows', asked, root))
          yield* Deferred.succeed(first, undefined)
          yield* Fiber.join(waiting)
          const answer = yield* history.read(request, asked)

          assert.deepStrictEqual(answer.value, Option.some('second'))
          assert.strictEqual(answer.state, 'current')
          assert.strictEqual(yield* Ref.get(starts), 2)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('many calls after one move join one refresh, and a waiting call starts no third', () =>
    Effect.gen(function* () {
      const { root, moveTo } = yield* repository()
      const starts = yield* Ref.make(0)
      const open = yield* Deferred.make<void>()
      yield* Deferred.succeed(open, undefined)
      const shut = yield* Deferred.make<void>()

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(open, 'old', starts) })
          yield* moveTo('op-2')
          const asked = history.mark()
          const answers = yield* Effect.forEach(
            Array.from({ length: 10 }, (_, index) => index),
            () => history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(shut, 'new', starts) }, asked),
            { concurrency: 'unbounded' },
          )
          const waiting = yield* Effect.forkChild(history.settle('rows', asked, root))
          yield* Deferred.succeed(shut, undefined)
          yield* Fiber.join(waiting)

          assert.isTrue(answers.every(answer => answer.state === 'behind' && Option.isSome(answer.value)))
          assert.strictEqual(yield* Ref.get(starts), 2)
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a window a second later, with the repository unmoved, answers the held value and starts no refresh', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const seen = yield* Ref.make<Array<number | null>>([])
      const since = 1_700_000_000_000

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* readSettled(history, { root, key: 'rows', covers: windowed(since), cached: nothingCached, refresh: recording(seen, 'rows') })
          // A plain read, not `readSettled`: the held value covers this later window, so nothing is waited for or started.
          const later = yield* history.read({
            root,
            key: 'rows',
            covers: windowed(since + 1000),
            cached: nothingCached,
            refresh: recording(seen, 'rows'),
          })

          assert.strictEqual(later.state, 'current')
          assert.deepStrictEqual(later.value, Option.some('rows'))
          assert.deepStrictEqual(yield* Ref.get(seen), [since], 'the second call starts no refresh')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a refresh for a call whose new revision the held value lacks reads from the older of the two, never past 90 days', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const seen = yield* Ref.make<Array<number | null>>([])
      const now = 1_700_000_000_000

      yield* withHistory(history =>
        Effect.gen(function* () {
          // A 300-day window is held; the call asks for a 10-day window and one revision the held value does not have.
          yield* readSettled(history, {
            root,
            key: 'rows',
            covers: { revs: [], paths: [], since: now - 300 * day },
            cached: nothingCached,
            refresh: recording(seen, 'rows'),
          })
          const narrower = yield* readSettled(history, {
            root,
            key: 'rows',
            covers: { revs: ['x'], paths: [], since: now - 10 * day },
            cached: nothingCached,
            refresh: recording(seen, 'rows'),
          })

          assert.strictEqual(narrower.state, 'behind')
          // The refresh reads the held 300 days back to the call's 10 days, but never past 90 days from the call's window: 100 days back.
          assert.deepStrictEqual(yield* Ref.get(seen), [now - 300 * day, now - 100 * day])
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('with nothing known, the answer is unread at once, and no call waits in the history', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const starts = yield* Ref.make(0)
      const shut = yield* Deferred.make<void>()

      yield* withHistory(history =>
        Effect.gen(function* () {
          const answer = yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(shut, 'new', starts) })

          assert.deepStrictEqual(answer.value, Option.none())
          assert.strictEqual(answer.state, 'unread')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('with nothing held and rows in the cache, the first answer is those rows, behind', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const starts = yield* Ref.make(0)
      const shut = yield* Deferred.make<void>()

      yield* withHistory(history =>
        Effect.gen(function* () {
          const answer = yield* history.read({
            root,
            key: 'rows',
            covers: revs(),
            cached: Effect.succeed(Option.some('cached')),
            refresh: () => gated(shut, 'new', starts),
          })

          assert.deepStrictEqual(answer.value, Option.some('cached'))
          assert.strictEqual(answer.state, 'behind')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a new revision keeps the held rows, behind, and the refresh covers it', () =>
    Effect.gen(function* () {
      const { root } = yield* repository()
      const starts = yield* Ref.make(0)
      const open = yield* Deferred.make<void>()
      yield* Deferred.succeed(open, undefined)
      const shut = yield* Deferred.make<void>()

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* history.read({ root, key: 'rows', covers: revs('a'), cached: nothingCached, refresh: () => gated(open, 'old', starts) })
          const answer = yield* history.read({
            root,
            key: 'rows',
            covers: revs('a', 'b'),
            cached: nothingCached,
            refresh: () => gated(shut, 'new', starts),
          })

          assert.deepStrictEqual(answer.value, Option.some('old'))
          assert.strictEqual(answer.state, 'behind')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a failed refresh keeps the older rows and names the error', () =>
    Effect.gen(function* () {
      const { root, moveTo } = yield* repository()
      const starts = yield* Ref.make(0)
      const open = yield* Deferred.make<void>()
      yield* Deferred.succeed(open, undefined)

      yield* withHistory(history =>
        Effect.gen(function* () {
          yield* history.read({ root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => gated(open, 'old', starts) })
          yield* moveTo('op-2')
          const asked = history.mark()
          const failing = { root, key: 'rows', covers: revs(), cached: nothingCached, refresh: () => Effect.fail('jj stopped') }
          yield* history.read(failing, asked)
          yield* history.settle('rows', asked, root)
          const answer = yield* history.read(failing, asked)

          assert.deepStrictEqual(answer.value, Option.some('old'))
          assert.strictEqual(answer.state, 'behind')
          assert.strictEqual(answer.error, 'jj stopped Read again to try once more.')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
