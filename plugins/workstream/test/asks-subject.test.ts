import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { workstreamAsksGet, workstreamAsksSubject, workstreamBoard, workstreamHistory, workstreamRestore } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'
import { askRowsOf } from '../src/question-rows.ts'

/** `workstream.asks.subject` says what a vague ask is about and leaves every other character of the work file alone. */

const vague = '- [ ] is  this fixed now? ^aaaa0001 state:answered seen:#7 answer:#9 owner:person reason:"Context: the calendar opens on the wrong month"'
const spaced = '- [ ] then make it "at most" once   per hour ^bbbb0002 state:open owner:person reason:"owner, thread 12; about the reload"  '
const asks = ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', '', vague, spaced, ''].join('\n')

const withRepository = <A, E, R>(use: (scratch: { readonly root: string; readonly file: string }) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    const file = path.join(root, 'plans', 'work', 'asks.md')
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, asks)
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db')
    return yield* use({ root, file }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('workstream.asks.subject', () => {
  it.effect('previews, then writes only the subject, and clears it again byte for byte', () =>
    withRepository(({ root, file }) =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const read = Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(file))
        const input = { root, id: 'aaaa0001', subject: 'the month the calendar opens on' }
        const before = yield* kernel.invoke(workstreamAsksGet, { root, id: 'aaaa0001' })

        const preview = yield* kernel.invoke(workstreamAsksSubject, input)
        assert.deepStrictEqual([preview.applied, preview.ask.title], [false, 'is this fixed now? · about: the month the calendar opens on'])
        assert.strictEqual(yield* read, asks, 'a preview changes no file')

        assert.isTrue((yield* kernel.invoke(workstreamAsksSubject, { ...input, apply: true })).applied)
        yield* kernel.invoke(workstreamAsksSubject, { root, id: 'bbbb0002', subject: 'the page reload', apply: true })
        assert.strictEqual(
          yield* read,
          asks.replace(' ^aaaa0001', ' subject:"the month the calendar opens on" ^aaaa0001').replace(' ^bbbb0002', ' subject:"the page reload" ^bbbb0002'),
          'nothing but the two marks is new',
        )
        const after = yield* kernel.invoke(workstreamAsksGet, { root, id: 'aaaa0001' })
        assert.deepStrictEqual({ ...after, subject: before.subject, title: before.title }, before)
        assert.strictEqual((yield* kernel.invoke(workstreamAsksGet, { root, id: 'bbbb0002' })).reason, 'owner, thread 12; about the reload')

        for (const id of ['aaaa0001', 'bbbb0002']) yield* kernel.invoke(workstreamAsksSubject, { root, id, subject: '', apply: true })
        assert.strictEqual(yield* read, asks, 'an empty subject takes the mark off')
      }),
    ),
  )

  it.effect('shows the added subject apart from the person’s words on the board and in Questions', () =>
    withRepository(({ root }) =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        yield* kernel.invoke(workstreamAsksSubject, { root, id: 'bbbb0002', subject: 'the page reload', apply: true })
        const { rows } = yield* kernel.invoke(workstreamBoard, { roots: [root], changelog: false })
        assert.deepStrictEqual(
          rows.map(row => [row.id, row.words, row.about]),
          [
            ['aaaa0001', 'is this fixed now?', 'the calendar opens on the wrong month'],
            ['bbbb0002', 'then make it "at most" once per hour', 'the page reload'],
          ],
        )
        assert.deepStrictEqual(
          askRowsOf(rows).map(row => [row.text, row.about]),
          rows.map(row => [row.text, row.about]),
        )
      }),
    ),
  )

  it.effect('refuses an unknown ask, a subject over 80 characters, a second line and a double quote', () =>
    withRepository(({ root, file }) =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const refused = [
          { id: 'cccc0003', subject: 'the calendar' },
          { id: 'aaaa0001', subject: 'x'.repeat(81) },
          { id: 'aaaa0001', subject: 'one\ntwo' },
          { id: 'aaaa0001', subject: 'the "new" calendar' },
        ]
        for (const input of refused)
          assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(workstreamAsksSubject, { root, ...input, apply: true }))), input.subject)
        assert.strictEqual(yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(file)), asks)
      }),
    ),
  )

  it.effect('is one change in the history, and the person can undo it', () =>
    withRepository(({ root }) =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        yield* kernel.invoke(workstreamAsksSubject, { root, id: 'aaaa0001', subject: 'the calendar', apply: true })
        const { entries } = yield* kernel.invoke(workstreamHistory, { root, item: 'aaaa0001' })
        assert.deepStrictEqual(
          entries.map(entry => [entry.field, entry.before, entry.after]),
          [['subject', null, 'the calendar']],
        )
        yield* kernel.invoke(workstreamRestore, { root, change: entries[0]?.id ?? '', apply: true })
        assert.strictEqual((yield* kernel.invoke(workstreamAsksGet, { root, id: 'aaaa0001' })).subject, null)
      }),
    ),
  )
})
