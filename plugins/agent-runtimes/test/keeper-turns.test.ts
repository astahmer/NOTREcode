import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { decodeClientFrame, decodeKeeperEnd, encodeKeeperEnd } from '../src/keeper/wire.ts'

describe('KeeperTurns', () => {
  it.effect('handOver marks every live turn of one keeper and returns all their runs', () =>
    Effect.sync(() => {
      const keeperId = 'session-shared-handover-test'
      KeeperTurns.hold({ keeperId, runId: 'run-first', session: true })
      KeeperTurns.hold({ keeperId, runId: 'run-second', session: true })

      assert.deepStrictEqual(
        [...KeeperTurns.handOver()].sort(),
        ['run-first', 'run-second'],
        'a session keeper with two live turns handed over only the last one',
      )
      KeeperTurns.release({ keeperId, runId: 'run-first' })
      KeeperTurns.release({ keeperId, runId: 'run-second' })
    }),
  )

  it.effect('a release by one turn keeps another turn of the keeper held and alive', () =>
    Effect.sync(() => {
      const keeperId = 'session-shared-holds-test'
      KeeperTurns.hold({ keeperId, runId: 'run-a', session: true })
      KeeperTurns.hold({ keeperId, runId: 'run-b', session: true })
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-b'), 'run-a still holds the keeper when run-b leaves')
      KeeperTurns.release({ keeperId, runId: 'run-b' })
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-b'), 'the other hold (run-a) keeps the keeper alive')
      assert.isFalse(KeeperTurns.keepAlive(keeperId, 'run-a'), 'with no other hold, run-a leaving may stop its keeper')
      KeeperTurns.release({ keeperId, runId: 'run-a' })
      assert.isFalse(KeeperTurns.keepAlive(keeperId, 'run-a'))
    }),
  )

  it.effect('without a hand-over the last hold leaving lets the keeper go', () =>
    Effect.sync(() => {
      const keeperId = 'session-alone-test'
      KeeperTurns.hold({ keeperId, runId: 'run-only', session: false })
      assert.isFalse(KeeperTurns.keepAlive(keeperId, 'run-only'), 'an un-handed-over keeper stops with its only turn')
      KeeperTurns.release({ keeperId, runId: 'run-only' })
      assert.isFalse(KeeperTurns.keepAlive(keeperId, 'run-only'))
    }),
  )

  it.effect('taking back the turns that stay leaves every other keeper marked', () =>
    Effect.sync(() => {
      const stays = 'session-stays-test'
      const both = 'session-stays-and-moves-test'
      KeeperTurns.hold({ keeperId: stays, runId: 'run-stays', session: true })
      KeeperTurns.hold({ keeperId: both, runId: 'run-stays-too', session: true })
      KeeperTurns.hold({ keeperId: both, runId: 'run-moves', session: true })
      KeeperTurns.handOver()
      KeeperTurns.takeBack({ runIds: ['run-stays', 'run-stays-too'] })
      assert.isFalse(KeeperTurns.handedOver(stays))
      assert.isTrue(KeeperTurns.handedOver(both), 'the turn that moves needs the CLI both share')
      KeeperTurns.takeBack()
      KeeperTurns.release({ keeperId: stays, runId: 'run-stays' })
      KeeperTurns.release({ keeperId: both, runId: 'run-stays-too' })
      KeeperTurns.release({ keeperId: both, runId: 'run-moves' })
    }),
  )

  it.effect('a hand-over taken back leaves no mark: the last turn to leave stops its CLI again', () =>
    Effect.sync(() => {
      const left = 'session-taken-back-left-test'
      const live = 'session-taken-back-live-test'
      KeeperTurns.hold({ keeperId: left, runId: 'run-left', session: true })
      KeeperTurns.hold({ keeperId: live, runId: 'run-live', session: true })
      KeeperTurns.handOver()
      KeeperTurns.release({ keeperId: left, runId: 'run-left' })
      KeeperTurns.takeBack()
      assert.isFalse(KeeperTurns.handedOver(left))
      assert.isFalse(KeeperTurns.keepAlive(live, 'run-live'))
      KeeperTurns.release({ keeperId: live, runId: 'run-live' })
    }),
  )

  it.effect('a hand-over mark outlives every release and a later hold of the same keeper', () =>
    Effect.sync(() => {
      const keeperId = 'session-handover-sticky-test'
      KeeperTurns.hold({ keeperId, runId: 'run-one', session: true })
      KeeperTurns.hold({ keeperId, runId: 'run-two', session: true })
      assert.deepStrictEqual([...KeeperTurns.handOver()].filter(runId => runId === 'run-one' || runId === 'run-two').sort(), ['run-one', 'run-two'])
      KeeperTurns.release({ keeperId, runId: 'run-two' })
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-one'), 'the hand-over mark lives past another turn ending')
      KeeperTurns.release({ keeperId, runId: 'run-one' })
      assert.isTrue(KeeperTurns.handedOver(keeperId), 'the hand-over mark lives until the process exits')
      KeeperTurns.hold({ keeperId, runId: 'run-three', session: true })
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-three'), 'a turn held after the hand-over shares its keeper')
    }),
  )

  it.effect('a plain stop marks only warm session turns', () =>
    Effect.sync(() => {
      KeeperTurns.hold({ keeperId: 'session-warm-only-test', runId: 'warm-turn', session: true })
      KeeperTurns.hold({ keeperId: 'keeper-plain-only-test', runId: 'plain-turn', session: false })
      const marked = KeeperTurns.handOver({ warmOnly: true })
      assert.include(marked, 'warm-turn')
      assert.notInclude(marked, 'plain-turn')
      assert.isFalse(KeeperTurns.keepAlive('keeper-plain-only-test', 'plain-turn'))
    }),
  )
  it.effect('a live turn leaving beside a wake reader stops the keeper, while a wake reader leaving beside a live turn does not', () =>
    Effect.sync(() => {
      const keeperId = 'session-live-wake-test'
      KeeperTurns.hold({ keeperId, runId: 'run-live', session: true, live: true })
      KeeperTurns.hold({ keeperId, runId: 'run-wake', session: true, live: false })
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-wake'), 'a wake reader leaving beside a live turn stays quiet')
      assert.isFalse(KeeperTurns.keepAlive(keeperId, 'run-live'), 'a live turn leaving is not kept alive by a wake reader')
      KeeperTurns.handOver()
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-wake'), 'both after a hand-over stay alive (wake)')
      assert.isTrue(KeeperTurns.keepAlive(keeperId, 'run-live'), 'both after a hand-over stay alive (live)')
      KeeperTurns.release({ keeperId, runId: 'run-live' })
      KeeperTurns.release({ keeperId, runId: 'run-wake' })
    }),
  )
})

describe('the keeper wire across versions', () => {
  // An old server's Hello carries no pid; an old keeper's Hello schema has no pid field. Both must still connect,
  // because a keeper outlives the takeover that swaps one side for the other.
  const OldClientFrame = Schema.Union([
    Schema.TaggedStruct('Hello', { token: Schema.String, after: Schema.NullOr(Schema.Int), control: Schema.optionalKey(Schema.Boolean) }),
    Schema.TaggedStruct('Kill', {}),
    Schema.TaggedStruct('Done', {}),
  ])
  const decodeOld = Schema.decodeUnknownOption(Schema.fromJsonString(OldClientFrame))

  it.effect('a new Hello with a pid is read by an old keeper, and an old Hello without one by a new keeper', () =>
    Effect.sync(() => {
      const oldHello = JSON.stringify({ _tag: 'Hello', token: 't', after: null })
      const newHello = JSON.stringify({ _tag: 'Hello', token: 't', after: 3, control: false, pid: 4242 })
      const oldFrame = Option.getOrThrow(decodeClientFrame(oldHello))
      assert.strictEqual(oldFrame._tag, 'Hello')
      if (oldFrame._tag !== 'Hello') return
      assert.isUndefined(oldFrame.pid)
      assert.isTrue(Option.isSome(decodeOld(newHello)), 'an old keeper must still read a new Hello carrying a pid')
      const newFrame = Option.getOrThrow(decodeClientFrame(newHello))
      assert.strictEqual(newFrame._tag, 'Hello')
      if (newFrame._tag !== 'Hello') return
      assert.strictEqual(newFrame.pid, 4242)
    }),
  )

  it.effect('the keeper end line round-trips with cause and caller pid, and without a pid for a timer', () =>
    Effect.sync(() => {
      const line = encodeKeeperEnd({ runId: 'run-1', keeper: 12, cause: 'kill', by: 1234, at: 99 })
      assert.deepStrictEqual(Option.getOrThrow(decodeKeeperEnd(line)), { runId: 'run-1', keeper: 12, cause: 'kill', by: 1234, at: 99 })
      const timer = decodeKeeperEnd(encodeKeeperEnd({ runId: 'run-2', keeper: 13, cause: 'cli-exit', at: 100 }))
      assert.isTrue(Option.isSome(timer))
      assert.isUndefined(Option.getOrUndefined(timer)?.by)
    }),
  )
})
