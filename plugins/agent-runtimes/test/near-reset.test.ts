import { assert, describe, it } from '@effect/vitest'
import { agentExternalRoom } from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Clock, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { nearResetOf } from '../src/near-reset.ts'

const minute = 60_000

/** Each account is spent until the time it names; one that is not listed has room, or nothing is known about it. */
const roomOf = (spent: Readonly<Record<string, number>>) =>
  definePlugin({
    id: 'fixture-room',
    version: '1.0.0',
    operations: [agentExternalRoom],
    setup: Effect.succeed([
      contribute(agentExternalRoom).impl({
        name: 'room',
        run: request => Effect.succeed({ waitsUntil: spent[request.requiredAccount ?? ''] ?? null, proven: false }),
      }),
    ]),
  })

const asked = { agent: 'claude-code', threadId: 't1', model: null, sessionAccount: 'own', accounts: undefined }

describe('the spent account a thread waits for', () => {
  it.effect('is its own once the reset is 15 minutes away or less, and no longer when the reset is past', () =>
    Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + 16 * minute
      yield* Effect.gen(function* () {
        assert.isNull(yield* nearResetOf(asked), '16 minutes: it goes on elsewhere')
        yield* TestClock.adjust(1 * minute)
        assert.deepStrictEqual(yield* nearResetOf(asked), { account: 'own', until }, '15 minutes: it waits')
        yield* TestClock.adjust(14 * minute)
        assert.deepStrictEqual(yield* nearResetOf(asked), { account: 'own', until })
        yield* TestClock.adjust(1 * minute)
        assert.isNull(yield* nearResetOf(asked), 'a reset that is due is no reason to wait')
      }).pipe(Effect.provideServiceEffect(Kernel, makeKernel([roomOf({ own: until })])), Effect.scoped)
    }),
  )

  it.effect('is none when no reset is known, no session exists, or the agent may not run as it', () =>
    Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + 5 * minute
      yield* Effect.gen(function* () {
        assert.isNull(yield* nearResetOf({ ...asked, sessionAccount: 'unread' }))
        assert.isNull(yield* nearResetOf({ ...asked, sessionAccount: null }))
        assert.isNull(yield* nearResetOf({ ...asked, accounts: { ids: ['other'], order: 'listed', rest: 'stop' } }))
        assert.deepStrictEqual(yield* nearResetOf({ ...asked, accounts: { ids: ['other'], order: 'listed', rest: 'any' } }), { account: 'own', until })
      }).pipe(Effect.provideServiceEffect(Kernel, makeKernel([roomOf({ own: until })])), Effect.scoped)
    }),
  )
})
