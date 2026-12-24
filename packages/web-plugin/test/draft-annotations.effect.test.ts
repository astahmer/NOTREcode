import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { DraftAnnotations, type LocalDraft } from '../src/draft-annotations.ts'

/**
 * What a page knows about draft annotations before its server says it (owner 2026-12-24): a new one shows from the press
 * and says how its save went, and the ones a message takes leave every view with its text and come back when it fails.
 */

const draft = (key: string, over: Partial<LocalDraft> = {}): LocalDraft => ({
  key,
  threadId: 't1',
  text: 'the retry loop',
  comment: 'why three?',
  messageId: 'm1',
  state: 'saving',
  error: '',
  serverId: null,
  listed: false,
  edited: false,
  ...over,
})
const listed = (key: string, comment = 'why three?') => ({ id: `alice:${key}`, comment })

const offline = { _tag: 'Disconnected', message: 'offline' }

const states = (drafts: DraftAnnotations) => drafts.current().local.map(entry => [entry.key, entry.state])

describe('a draft written on this page', () => {
  it.effect('is one draft whatever its state, and goes once the server lists it', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1'))
      yield* drafts.put(draft('key-1', { state: 'kept', serverId: 'alice:key-1' }))
      assert.deepStrictEqual(states(drafts), [['key-1', 'kept']])
      yield* drafts.seen('t2', [])
      assert.deepStrictEqual(states(drafts), [['key-1', 'kept']], 'another thread says nothing about it')
      yield* drafts.seen('t1', [listed('key-1')])
      assert.deepStrictEqual(states(drafts), [])
    }),
  )

  it.effect('whose answer was lost is not kept beside the copy the server lists, unless it was edited since', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1', { state: 'failed', error: 'offline' }))
      yield* drafts.put(draft('key-2', { state: 'failed', error: 'offline', edited: true }))
      yield* drafts.seen('t1', [listed('key-1'), listed('key-2')])
      assert.deepStrictEqual(states(drafts), [['key-2', 'failed']], 'the edit is still to be sent')
    }),
  )

  it.effect('that was deleted here stays known as deleted, whatever a list says', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1', { state: 'removing' }))
      yield* drafts.put(draft('key-2', { state: 'gone' }))
      yield* drafts.seen('t1', [listed('key-1'), listed('key-2')])
      assert.deepStrictEqual(states(drafts), [
        ['key-1', 'removing'],
        ['key-2', 'gone'],
      ])
    }),
  )

  it.effect('whose edit failed is let go once the server no longer lists it: nothing is left to retry it on', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1', { state: 'failed', listed: true, serverId: 'alice:key-1', edited: true }))
      yield* drafts.seen('t1', [])
      assert.deepStrictEqual(states(drafts), [])
    }),
  )
})

describe('a message that takes drafts with it', () => {
  it.effect('takes them out of every view before its request starts, and keeps them out once it posted', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      const posted = yield* Deferred.make<void>()
      const sent: Array<ReadonlyArray<string>> = []
      const sending = yield* Effect.forkChild(
        drafts.carry({
          ids: ['alice:key-1'],
          send: ids =>
            Effect.andThen(
              Effect.sync(() => sent.push(ids)),
              Deferred.await(posted),
            ),
          carried: () => true,
        }),
        { startImmediately: true },
      )
      assert.isTrue(DraftAnnotations.isTaken(drafts.current(), 'alice:key-1'))
      yield* Deferred.succeed(posted, undefined)
      yield* Fiber.join(sending)
      assert.deepStrictEqual(sent, [['alice:key-1']])
      yield* drafts.seen('t1', [listed('key-1')])
      assert.isTrue(DraftAnnotations.isTaken(drafts.current(), 'alice:key-1'), 'a list read before the server removed them brings nothing back')
      yield* TestClock.adjust('6 seconds')
      yield* drafts.seen('t1', [listed('key-1')])
      assert.isFalse(DraftAnnotations.isTaken(drafts.current(), 'alice:key-1'), 'one the server still lists long after was not delivered: it shows')
    }),
  )

  it.effect('that failed, was stopped or carried nothing gives them back', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      const ids = ['alice:key-1', 'alice:key-2']
      const taken = () => ids.map(id => DraftAnnotations.isTaken(drafts.current(), id))
      yield* Effect.flip(drafts.carry({ ids, send: () => Effect.fail(offline), carried: () => true }))
      assert.deepStrictEqual(taken(), [false, false], 'failed')
      yield* drafts.carry({ ids, send: () => Effect.succeed('other'), carried: answer => answer !== 'other' })
      assert.deepStrictEqual(taken(), [false, false], 'carried nothing')
      const stopped = yield* Effect.forkChild(drafts.carry({ ids, send: () => Effect.never, carried: () => true }), { startImmediately: true })
      assert.deepStrictEqual(taken(), [true, true])
      yield* Fiber.interrupt(stopped)
      assert.deepStrictEqual(taken(), [false, false], 'stopped')
    }),
  )

  it.effect('waits for one still being saved and sends the id the server gave it', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1'))
      const sending = yield* Effect.forkChild(drafts.carry({ ids: ['local:key-1'], send: ids => Effect.succeed(ids), carried: () => true }), {
        startImmediately: true,
      })
      assert.isTrue(DraftAnnotations.isTaken(drafts.current(), 'local:key-1'), 'gone from the composer at the press all the same')
      assert.isUndefined(sending.pollUnsafe(), 'the message does not leave without it')
      yield* drafts.put(draft('key-1', { state: 'kept', serverId: 'alice:key-1' }))
      assert.deepStrictEqual(yield* Fiber.join(sending), ['alice:key-1'])
    }),
  )

  it.effect('leaves without one that was deleted', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1', { state: 'removing' }))
      const sent = yield* drafts.carry({ ids: ['local:key-1', 'alice:key-2'], send: ids => Effect.succeed(ids), carried: () => true })
      assert.deepStrictEqual(sent, ['alice:key-2'])
      assert.deepStrictEqual(states(drafts), [['key-1', 'removing']], 'its delete still goes on')
    }),
  )

  it.effect('does not post when one of them cannot be saved, and says what to do', () =>
    Effect.gen(function* () {
      const drafts = new DraftAnnotations()
      yield* drafts.put(draft('key-1'))
      const sending = yield* Effect.forkChild(
        Effect.flip(drafts.carry({ ids: ['local:key-1'], send: () => Effect.die('posted without its annotation'), carried: () => true })),
        { startImmediately: true },
      )
      yield* drafts.put(draft('key-1', { state: 'failed', error: 'offline' }))
      const error = yield* Fiber.join(sending)
      assert.strictEqual(error._tag, 'AnnotationNotSaved')
      assert.include(error.hint, 'Retry')
      assert.isFalse(DraftAnnotations.isTaken(drafts.current(), 'local:key-1'))
      assert.deepStrictEqual(states(drafts), [['key-1', 'failed']])
    }),
  )
})
