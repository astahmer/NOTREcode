import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { ScreenSpecs } from '@notrecode/cli-plugin/tui'

import { Effect, Schema } from 'effect'
import { threadsArchive, threadsDelete, threadsDeletable } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import purgeScreen from '../src/tui/purge.ts'
import { createThread, database, send } from './harness.ts'

/** The input the `d` key must hand `threads.delete`: the one thread on the row, and the explicit opt-in. */
const PurgeInput = Schema.Struct({ threads: Schema.Array(Schema.String), confirm: Schema.Literal(true) })

describe('the threads delete TUI screen', () => {
  it.effect('lists what threads.deletable answers, and d purges the row it names', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel, { title: 'Old branch' })
      yield* send(kernel, thread.id, 'purge-me-marker')
      yield* kernel.invoke(threadsArchive, { thread: thread.id })

      const preview = yield* kernel.invoke(threadsDeletable, { olderThanDays: 0 })
      const rows = purgeScreen.rows(preview)
      assert.lengthOf(rows, 1)
      assert.strictEqual(rows[0]?.key, thread.id, 'the row is keyed by the thread it purges')
      assert.include(rows[0]?.detail ?? '', 'message(s)', 'the row says what a purge would delete with it')

      assert.include(purgeScreen.rows({ ...preview, threads: preview.threads.map(each => ({ ...each, forks: 2 })) })[0]?.detail ?? '', '2 fork(s) keep')

      assert.include(
        purgeScreen.rows({ ...preview, warning: 'lost', threads: preview.threads.map(each => ({ ...each, forks: 2 })) })[0]?.detail ?? '',
        'not the texts of mentioned files',
      )

      const purge = purgeScreen.actions.find(action => action.key === 'd')
      assert.isDefined(purge)
      assert.isTrue(purge?.confirm, 'a purge cannot be undone: it asks a second press')
      assert.isTrue(purge?.human, 'a person at the terminal takes it, never a driver')
      assert.strictEqual(purge?.after, 'reload', 'the row goes once it is purged')

      const input = ScreenSpecs.decode(PurgeInput, purge!.input(rows[0]!))
      assert.deepStrictEqual(input, { threads: [thread.id], confirm: true })

      const purged = yield* kernel.invoke(threadsDelete, input)
      assert.deepStrictEqual(purged.purged, [thread.id])
    }).pipe(Effect.provide(database)),
  )

  it('says no archived thread is old enough when the preview answers none', () => {
    const rows = purgeScreen.rows({ threads: [], more: false })
    assert.lengthOf(rows, 1)
    assert.strictEqual(rows[0]?.label, 'No archived thread is old enough to delete')
  })
})
