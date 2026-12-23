import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Fiber, Queue, Stream } from 'effect'
import { type ThreadGuessEvent, ThreadGuesses } from '../src/thread-guesses.ts'

/**
 * The guesses every view of the page draws while a rename, an archive or a mark is in flight. Each test names the fault
 * it is there to catch.
 */

const row = (id: string, title: string, updatedAt: number) => ({ id, title, updatedAt })

const renamed = { _tag: 'Renamed', threadId: 'a', title: 'New' } as const
const archived = { _tag: 'Archived', threadId: 'a' } as const

/** Every step as it comes. The guess held open first proves the reader listens before the test goes on. */
const listening = Effect.gen(function* () {
  const steps = yield* Queue.unbounded<ThreadGuessEvent>()
  yield* ThreadGuesses.changes.pipe(
    Stream.runForEach(event => Queue.offer(steps, event)),
    Effect.forkScoped,
  )

  return steps
})

describe('the guesses of the page', () => {
  // Fault: publishing only when the write answers, or never closing the guess.
  it.effect('a write shows its guess before it answers, then the time the server gave', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<{ readonly updatedAt: number }>()
      const writing = yield* ThreadGuesses.during({ guess: renamed, write: Deferred.await(gate), at: answer => answer.updatedAt }).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      // Subscribed after the press: a list opened during the write still learns the guess in flight.
      const steps = yield* listening
      const first = yield* Queue.take(steps)
      assert.deepStrictEqual([first.step, first.guess], ['guessed', renamed])
      assert.isUndefined(writing.pollUnsafe(), 'the write has not answered yet')
      yield* Deferred.succeed(gate, { updatedAt: 40 })
      yield* Fiber.join(writing)
      assert.deepStrictEqual(yield* Queue.take(steps), { id: first.id, guess: renamed, step: 'held', at: 40 })
    }),
  )

  // Fault: closing the guess on success only, so a refused or interrupted write stays drawn for ever.
  it.effect('a refused write and an interrupted one both take their guess back', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void, string>()
      const refused = yield* ThreadGuesses.during({ guess: archived, write: Deferred.await(gate) }).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      )
      const steps = yield* listening
      assert.strictEqual((yield* Queue.take(steps)).step, 'guessed')
      yield* Deferred.fail(gate, 'offline')
      assert.isTrue(Exit.isFailure(yield* Fiber.join(refused)))
      assert.strictEqual((yield* Queue.take(steps)).step, 'refused')

      const left = yield* ThreadGuesses.during({ guess: archived, write: Effect.never }).pipe(Effect.forkChild({ startImmediately: true }))
      assert.strictEqual((yield* Queue.take(steps)).step, 'guessed')
      yield* Fiber.interrupt(left)
      assert.strictEqual((yield* Queue.take(steps)).step, 'refused')
    }),
  )

  // Fault: drawing the guess into the rows themselves, so a refusal has nothing to go back to.
  it('draws a rename and an archive over the rows and leaves the rows as they were', () => {
    const rows = [row('a', 'Old', 10), row('b', 'Other', 5)]
    assert.deepStrictEqual(
      ThreadGuesses.drawn(rows, [{ id: 1, guess: renamed }]).map(each => each.title),
      ['New', 'Other'],
    )
    assert.deepStrictEqual(
      ThreadGuesses.drawn(rows, [{ id: 2, guess: archived }]).map(each => each.id),
      ['b'],
    )
    assert.strictEqual(rows[0]?.title, 'Old')
    assert.strictEqual(ThreadGuesses.drawn(rows, [{ id: 3, guess: { _tag: 'Archived', threadId: 'z' } }]), rows, 'an unlisted thread redraws nothing')
  })

  // Fault: folding a held guess over a row the feed already moved on, which puts back an older title.
  it('a held guess becomes the row, unless the feed already brought something newer', () => {
    const held = { id: 1, guess: renamed, at: 20 }
    assert.strictEqual(ThreadGuesses.settled([row('a', 'Old', 10)], held)[0]?.title, 'New')
    assert.strictEqual(ThreadGuesses.settled([row('a', 'Renamed again', 25)], held)[0]?.title, 'Renamed again')
    assert.strictEqual(ThreadGuesses.settled([row('a', 'Restored', 25)], { ...held, guess: archived }).length, 1)
  })

  // Fault: closing the wrong guess when two renames overlap.
  it('the end of one guess leaves the later one drawn', () => {
    const later = { ...renamed, title: 'Newer' }
    const both = [
      { id: 1, guess: renamed },
      { id: 2, guess: later },
    ]
    const after = ThreadGuesses.pendingAfter(both, { id: 1, guess: renamed, step: 'refused', at: 0 })
    assert.deepStrictEqual(after, [{ id: 2, guess: later }])
  })
})
