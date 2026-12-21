import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { memoryArchive, memoryForget, memoryHistory, memoryPin, memoryUnarchive } from '../src/contracts.ts'
import { memoryPlugin } from '../src/index.ts'
import { addNote, database } from './harness.ts'

describe('memory.history', () => {
  it.live('records a content-free row for every action, newest first', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([memoryPlugin()])
      const text = 'Deploys go through the blue gateway since the move.'
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text })
      yield* kernel.invoke(memoryArchive, { ids: [note.id], reason: 'The gateway was retired.' })
      yield* kernel.invoke(memoryUnarchive, { ids: [note.id] })
      yield* kernel.invoke(memoryPin, { id: note.id, pinned: true })

      const { entries } = yield* kernel.invoke(memoryHistory, { id: note.id })
      assert.deepStrictEqual(
        entries.map(entry => entry.action),
        ['pin', 'unarchive', 'archive', 'note'],
        'the newest row comes first',
      )
      assert.notInclude(JSON.stringify(entries), text, 'no row of the history holds the note text')
      for (const entry of entries) assert.match(entry.textSha256 ?? '', /^[0-9a-f]{64}$/)
    }).pipe(Effect.provide(database)),
  )

  it.live('forget erases the history with the note', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([memoryPlugin()])
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Ephemeral decision: drop the legacy queue.' })
      yield* kernel.invoke(memoryForget, { id: note.id, confirm: true })

      const missing = yield* Effect.flip(kernel.invoke(memoryHistory, { id: note.id }))
      assert.strictEqual(missing._tag, 'MemoryNoteNotFound', 'no history row is left behind')
    }).pipe(Effect.provide(database)),
  )
})
