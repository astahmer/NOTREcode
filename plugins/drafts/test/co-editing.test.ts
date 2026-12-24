import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { layerSqlite } from '@notrecode/events-bus'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { EventBus } from '@notrecode/events-bus'
import { type Context, Effect, Exit, Layer, Scope } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import { draftsUpdate, draftsWatch } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import {
  alice,
  bob,
  clientFrom,
  createDraft,
  database,
  databaseAt,
  getDraft,
  push,
  takeUntil,
  textIn,
  updateDraft,
  watchDraft,
  withDatabaseFile,
} from './harness.ts'

describe('co-editing a shared draft', () => {
  it.effect('two clients editing at the same time converge to the same text', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'line one\n' })
      const first = clientFrom(created.state)
      const second = clientFrom(created.state)

      // Both edit what they hold: the first inserts at the very start, the second appends at the very end.
      first.insert(0, 'alpha ')
      second.append('beta\n')
      const firstUpdates = first.drain()
      const secondUpdates = second.drain()
      // Both reach the plugin concurrently, in no guaranteed order.
      yield* Effect.all(
        [
          ...firstUpdates.map(update => updateDraft(kernel, { draftId: created.draft.id, update })),
          ...secondUpdates.map(update => updateDraft(kernel, { draftId: created.draft.id, update }, bob)),
        ],
        { concurrency: 2 },
      )

      // Each client applies the other's raw deltas: the CRDT converges with no merge step on the server.
      for (const update of secondUpdates) first.apply(update)
      for (const update of firstUpdates) second.apply(update)
      const stored = yield* getDraft(kernel, created.draft.id)

      assert.strictEqual(first.text(), second.text(), 'both editors converge on one text')
      assert.strictEqual(stored.text, first.text(), 'the stored draft is the same text, not one editor winning')
      assert.ok(stored.text.includes('alpha '), 'the first edit survives')
      assert.ok(stored.text.includes('beta\n'), 'the second edit survives')
      assert.strictEqual(stored.seq, 2, 'two edits, two log positions')
      first.close()
      second.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('an offline client merges its edits on reconnect', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'plan\n' })
      const offline = clientFrom(created.state)
      const online = clientFrom(created.state)

      // The offline editor works on the state it had before disconnecting, and pushes nothing yet.
      offline.append('- offline step\n')
      assert.strictEqual(offline.text(), 'plan\n- offline step\n')

      // Meanwhile the online editor pushes an edit the offline one has never seen.
      online.append('- online step\n')
      yield* push(kernel, created.draft.id, online, bob)
      assert.ok(!offline.text().includes('online step'), 'the offline editor is genuinely behind')

      // Reconnect: the stale update merges with the one already stored, then the client takes the merged state.
      yield* push(kernel, created.draft.id, offline)
      const merged = yield* getDraft(kernel, created.draft.id)
      offline.apply(merged.state)
      online.apply(merged.state)

      // Both editors inserted at the same position while apart, so the CRDT picks their order; both edits survive.
      const lines = merged.text.split('\n')
      assert.strictEqual(lines[0], 'plan')
      assert.deepStrictEqual(lines.slice(1, 3).sort(), ['- offline step', '- online step'])
      assert.deepStrictEqual(lines.slice(3), [''], 'both edits end with their newline')
      assert.strictEqual(offline.text(), merged.text, 'the reconnecting editor converges')
      assert.strictEqual(online.text(), merged.text, 'the online editor converges on the same merge')
      assert.strictEqual(merged.seq, 2, 'the stale update was accepted, in its own position')
      offline.close()
      online.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('watch sends a snapshot then the deltas, and a reconnecting watcher resumes from its cursor', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'start' })
      const editor = clientFrom(created.state)

      const firstRun = yield* Effect.scoped(
        Effect.gen(function* () {
          const watch = yield* watchDraft(kernel, { draftId: created.draft.id })
          const snapshot = watch.first
          assert.strictEqual(snapshot._tag, 'Snapshot')
          assert.strictEqual(snapshot._tag === 'Snapshot' ? snapshot.seq : -1, 0)
          assert.strictEqual(snapshot._tag === 'Snapshot' ? textIn(snapshot.state) : '', 'start')

          editor.append(' one')
          yield* push(kernel, created.draft.id, editor)
          const updated = yield* takeUntil(watch.next, event => event._tag === 'Updated')

          assert.strictEqual(updated._tag, 'Updated')
          assert.strictEqual(updated._tag === 'Updated' ? updated.seq : -1, 1)
          assert.strictEqual(updated._tag === 'Updated' ? updated.characters : -1, 'start one'.length)
          // The delta is the client's bytes: another editor applies it without a re-read.
          const peer = clientFrom(snapshot._tag === 'Snapshot' ? snapshot.state : '')
          if (updated._tag === 'Updated') peer.apply(updated.update)
          assert.strictEqual(peer.text(), 'start one')
          assert.strictEqual(updated._tag === 'Updated' ? draftsWatch.resume?.cursor(updated) : undefined, '1', 'the cursor is the log position')
          peer.close()
          return updated._tag === 'Updated' ? updated.seq : -1
        }),
      )

      // While nobody watches, another edit lands.
      editor.append(' two')
      yield* push(kernel, created.draft.id, editor)

      // Reconnecting with the last position delivers a snapshot that already holds the missed edit, then resumes.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const resumed = yield* watchDraft(kernel, { draftId: created.draft.id, after: firstRun })
          const snapshot = resumed.first
          assert.strictEqual(snapshot._tag, 'Snapshot')
          assert.strictEqual(snapshot._tag === 'Snapshot' ? snapshot.seq : -1, 2)
          assert.strictEqual(snapshot._tag === 'Snapshot' ? textIn(snapshot.state) : '', 'start one two', 'nothing committed while away is lost')
        }),
      )

      // The resume contract turns the last event into the input that continues after it.
      assert.deepStrictEqual(draftsWatch.resume?.from({ draftId: created.draft.id }, '1'), { draftId: created.draft.id, after: 1 })
      assert.strictEqual(draftsWatch.resume?.cursor({ _tag: 'Removed', draftId: created.draft.id }), undefined, 'a removed draft has nothing to resume after')
      editor.close()
    }).pipe(Effect.provide(database)),
  )

  it.effect('two processes on one database see each other’s edits through the events-bus', () =>
    withDatabaseFile(filename =>
      Effect.gen(function* () {
        // Two connections and two buses over one file: what two OS processes on one home look like.
        type ProcessServices = SqlClient.SqlClient | EventBus
        const contextOf = (connection: Layer.Layer<SqlClient.SqlClient, SqlError>) =>
          Layer.build(Layer.provideMerge(layerSqlite({ pollIntervalMs: 5 }), connection))
        const writerContext: Context.Context<ProcessServices> = yield* contextOf(databaseAt(filename))
        const readerContext: Context.Context<ProcessServices> = yield* contextOf(databaseAt(filename))
        // One scope for the watcher fibers and the kernels: reusing it keeps both alive for the whole story.
        const feeds = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(feeds, Exit.void))
        const runIn = <A, E>(context: Context.Context<ProcessServices>, effect: Effect.Effect<A, E, ProcessServices | Scope.Scope>) =>
          Effect.provideContext(Effect.provideService(effect, Scope.Scope, feeds), context)
        const writerKernel = yield* runIn(writerContext, makeKernelWithBus([draftsPlugin]))
        const readerKernel = yield* runIn(readerContext, makeKernelWithBus([draftsPlugin]))
        const inWriter = <A, E>(effect: Effect.Effect<A, E, ProcessServices | Scope.Scope>) => runIn(writerContext, effect)
        const inReader = <A, E>(effect: Effect.Effect<A, E, ProcessServices | Scope.Scope>) => runIn(readerContext, effect)

        const created = yield* inWriter(createDraft(writerKernel, { text: 'shared across processes' }))
        const watch = yield* inReader(watchDraft(readerKernel, { draftId: created.draft.id }, bob))
        const snapshot = watch.first
        assert.strictEqual(snapshot._tag === 'Snapshot' ? textIn(snapshot.state) : '', 'shared across processes')

        const editor = clientFrom(snapshot._tag === 'Snapshot' ? snapshot.state : '')
        editor.append(' — edited elsewhere')
        yield* inReader(push(readerKernel, created.draft.id, editor, bob))
        const updated = yield* takeUntil(watch.next, event => event._tag === 'Updated')
        assert.strictEqual(updated._tag === 'Updated' ? updated.characters : -1, 'shared across processes — edited elsewhere'.length)
        editor.close()

        // The writer's operation sees the same row: one source of truth, two processes.
        const stored = yield* inWriter(getDraft(writerKernel, created.draft.id))
        assert.strictEqual(stored.text, 'shared across processes — edited elsewhere')
        assert.strictEqual(stored.seq, 1)
      }),
    ),
  )

  it.effect('an update that is not valid base64 is refused and changes nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([draftsPlugin])
      const created = yield* createDraft(kernel, { text: 'safe' })
      const refused = yield* kernel.invoke(draftsUpdate, { draftId: created.draft.id, update: 'not base64 at all' }).pipe(withInvocation(alice), Effect.flip)
      assert.strictEqual(refused._tag, 'DraftInputInvalid')
      const stored = yield* getDraft(kernel, created.draft.id)
      assert.strictEqual(stored.text, 'safe')
      assert.strictEqual(stored.seq, 0, 'a refused update takes no log position')
    }).pipe(Effect.provide(database)),
  )
})
