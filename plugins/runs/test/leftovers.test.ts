import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { temporaryDatabase } from '@notrecode/storage-test/database'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { runsGet, runsPlugin, runsStart } from '../src/index.ts'
import { approvalPlugin } from './fixtures.ts'

/** A fresh SQLite file per test, from a temp directory the scope removes. */
const database = temporaryDatabase('runs.sqlite')

/** Acceptance by a person never arrives; the run parks there, which is what the leftovers kind lists. */
// The timer fiber polls the journal; one day between polls keeps the 8-day test clock adjustment to a handful of
// iterations instead of 23 040.
const plugins = [runsPlugin({ timerPollInterval: '1 day' }), approvalPlugin()]

describe('leftovers kind run', () => {
  it.effect(
    'a run parked on an approval longer than the threshold is listed and cancelled through runs.cancel; a fresh park is not listed',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([...plugins, leftoversPlugin({ kinds: ['run'] })])
        const parked = yield* kernel.invoke(runsStart, { kind: 'fixture.approval', input: {}, runId: 'parked-1' })
        assert.strictEqual(parked.state, 'waitingApproval')

        // Inside the grace period it is not a leftover yet.
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['run'] })).items, [])

        yield* TestClock.adjust('8 days')
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['run'] })
        assert.deepStrictEqual(listed.kinds, [{ kind: 'run', state: 'ok', count: 1, message: null }])
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.id, entry.removable, entry.blocker]),
          [['run:parked-1', true, null]],
        )

        const removed = yield* kernel.invoke(leftoversRemove, { ids: ['run:parked-1'], confirm: true })
        assert.deepStrictEqual(removed.outcomes, [{ id: 'run:parked-1', removed: true, message: 'Stopped.' }])
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'parked-1' })).state, 'cancelled')

        // The scan re-ran: the cancelled run is no longer a leftover, so a second removal touches nothing.
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['run'] })).items, [])
        const again = yield* kernel.invoke(leftoversRemove, { ids: ['run:parked-1'], confirm: true })
        assert.deepInclude(again.outcomes, { id: 'run:parked-1', removed: false, message: 'Not a current leftover: run leftovers.list again.' })
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    // It boots a SQLite journal and drives the test clock 8 days forward.
    15_000,
  )
})
