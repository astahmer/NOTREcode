import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { WorkstreamOptions, workstreamAsksCapture, workstreamAsksExport, workstreamAsksGet, workstreamBoard } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * `workstream.asks.capture` proposes the owner's asks (WH30): one per bullet or sentence, state open, `seen:` set,
 * annotations first and weighted above the bullets of their message. A proposal that paraphrases an open ask keeps that
 * ask's id in `dupe:` and is not counted twice. It writes nothing; the person confirms before anything moves.
 */

const asks = ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', '', '- [ ] Files: reveal in Finder ^aaaa0001 state:open'].join('\n')

const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'asks.md'), asks)

  return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db'), file: path.join(root, 'plans', 'work', 'asks.md') }
})

const messages = [
  {
    seq: 42851,
    text: 'Two things:\n- Files: reveal it in the Finder\n- An image link with a brace path hangs on "Reading the image…"',
  },
  { seq: 42852, text: 'Make the diff tree flat or a folder tree?' },
  { seq: 40000, text: 'Old message, before the cursor.' },
]

const annotations = [{ seq: 42033, text: 'The comment popover layout feels wrong', message: 42030 }]

describe('workstream.asks.capture', () => {
  it.effect('proposes one ask per bullet or sentence, annotations first, and writes nothing', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const view = yield* kernel.invoke(workstreamAsksCapture, {
          root: scratch.root,
          messages,
          annotations,
          cursor: 41000,
        })
        assert.strictEqual(view.applied, false)
        assert.strictEqual(view.written.length, 0)
        assert.deepStrictEqual(
          view.proposed.map(proposal => [proposal.text, proposal.state, proposal.seen]),
          [
            ['The comment popover layout feels wrong', 'open', '#42033'],
            ['Files: reveal it in the Finder', 'open', '#42851'],
            ['An image link with a brace path hangs on "Reading the image…"', 'open', '#42851'],
            ['Make the diff tree flat or a folder tree?', 'open', '#42852'],
          ],
        )
        const fs = yield* FileSystem.FileSystem
        assert.strictEqual(yield* fs.readFileString(scratch.file), asks, 'a capture without apply changes no file')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps a sentence whole across a pause or an abbreviation, and still parts lines and sentences', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const proposed = (text: string) =>
          Effect.map(kernel.invoke(workstreamAsksCapture, { root: scratch.root, messages: [{ seq: 1, text }], annotations: [] }), view =>
            view.proposed.map(proposal => proposal.text),
          )
        assert.deepStrictEqual(yield* proposed('Why is the sidebar hidden? Megacook this. Ah yes exactly.'), ['Why is the sidebar hidden?'])
        assert.deepStrictEqual(yield* proposed('Yes its fine. Ok done I think.'), [])
        yield* kernel.invoke(workstreamAsksCapture, {
          root: scratch.root,
          messages: [{ seq: 3, text: 'The sidebar overlaps the list. Can you fix this? Or was it done?' }],
          apply: true,
        })
        const board = yield* kernel.invoke(workstreamBoard, { roots: [scratch.root], changelog: false })
        const row = board.rows.find(each => each.text === 'Can you fix this?')
        assert.strictEqual(row?.title, 'Can you fix this? · about: The sidebar overlaps the list.')
        assert.strictEqual(row?.body, 'The sidebar overlaps the list.')
        const next = board.rows.find(each => each.text === 'Or was it done?')
        assert.strictEqual(
          next?.title,
          'Or was it done? · about: The sidebar overlaps the list.',
          'a sentence that only points back names no subject for the next',
        )
        const paused = 'you read the database by hand again.. just make a tool for it'
        assert.deepStrictEqual(yield* proposed(paused), [paused])
        const abbreviated = 'Show the slow calls, e.g. the runs list, in one report'
        assert.deepStrictEqual(yield* proposed(abbreviated), [abbreviated])
        assert.deepStrictEqual(yield* proposed('The list is slow... Make the page faster. Then fix the menu\nand rename the button'), [
          'The list is slow...',
          'Make the page faster.',
          'Then fix the menu',
          'and rename the button',
        ])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('writes the proposals into the asks file only with apply: true, and once', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const input = { root: scratch.root, messages, annotations, cursor: 41000 }
        const preview = yield* kernel.invoke(workstreamAsksCapture, input)
        assert.strictEqual(preview.applied, false)
        const fs = yield* FileSystem.FileSystem
        assert.strictEqual(yield* fs.readFileString(scratch.file), asks, 'a preview changes no file')

        const applied = yield* kernel.invoke(workstreamAsksCapture, { ...input, apply: true })
        assert.strictEqual(applied.applied, true)
        assert.deepStrictEqual(
          applied.written.map(entry => entry.path),
          ['plans/work/asks.md', 'plans/work/asks.md', 'plans/work/asks.md', 'plans/work/asks.md'],
        )
        const after = yield* fs.readFileString(scratch.file)
        assert.match(after, /Files: reveal it in the Finder \^[0-9a-hjkmnp-tv-z]{8} state:open seen:#42851 dupe:\^aaaa0001/u)
        assert.match(after, /The comment popover layout feels wrong \^[0-9a-hjkmnp-tv-z]{8} state:open seen:#42033/u)
        assert.strictEqual(after.trimEnd().split('\n').length, asks.trimEnd().split('\n').length + 4)

        const again = yield* kernel.invoke(workstreamAsksCapture, { ...input, apply: true })
        assert.deepStrictEqual(again.written, [])
        assert.strictEqual(again.skipped, 4, 'the same messages write nothing twice')
        assert.strictEqual(yield* fs.readFileString(scratch.file), after)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Owner, 2026-12-23: a thread that had captured hundreds of asks showed none of them in its Workstreams panel.
  it.effect('links the captured asks to the thread, the ones an earlier capture wrote too', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const input = { root: scratch.root, messages, annotations, cursor: 41000, apply: true }
        const agent = { participant: { id: 'agent:coder', kind: 'agent' }, scope: { thread: 't1' }, correlationId: 't1' } as const
        const applied = yield* kernel.invoke(workstreamAsksCapture, input).pipe(withInvocation(agent))
        const written = applied.written.map(entry => entry.id)
        assert.strictEqual(written.length, 4)
        assert.deepStrictEqual([...applied.linked].sort(), [...written].sort())
        const board = yield* kernel.invoke(workstreamBoard, { threadId: 't1' })
        // One of the four repeats an ask the file already held: the board draws that ask's row, never the duplicate's.
        const duplicate = applied.proposed.find(proposal => proposal.dupe !== null)?.id
        assert.deepStrictEqual(board.rows.map(row => row.id).sort(), ['aaaa0001', ...written.filter(id => id !== duplicate)].sort())
        assert.deepStrictEqual(
          board.rows.find(row => row.id === 'aaaa0001')?.threads.map(thread => thread.id),
          ['t1'],
        )
        assert.deepStrictEqual(
          board.threads.map(thread => [thread.id, thread.nodes.length]),
          [['t1', 4]],
        )
        // Captured with no thread before: naming the thread now links what is already in the file.
        const again = yield* kernel.invoke(workstreamAsksCapture, { ...input, thread: 't2' })
        assert.deepStrictEqual([again.written.length, again.linked.length], [0, 4])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('gives a paraphrase of an open ask the same canonical id, and stable ids across runs', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const input = { root: scratch.root, messages: messages.slice(0, 1), annotations: [], cursor: 0 }
        const first = yield* kernel.invoke(workstreamAsksCapture, input)
        const second = yield* kernel.invoke(workstreamAsksCapture, input)
        assert.deepStrictEqual(
          first.proposed.map(proposal => proposal.id),
          second.proposed.map(proposal => proposal.id),
          'the same messages give the same ids',
        )
        const reveal = first.proposed.find(proposal => proposal.text.startsWith('Files: reveal'))
        assert.strictEqual(reveal?.dupe, 'aaaa0001', 'the seeded open ask is the canonical one, not counted twice')
        assert.match(reveal?.id ?? '', /^[0-9a-hjkmnp-tv-z]{8}$/u)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("captures into the installation's data directory, and moves asks into the plans only on export", () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped()
      const dataDir = path.join(home, 'data')
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const applied = yield* kernel.invoke(workstreamAsksCapture, { root: scratch.root, messages: messages.slice(1, 2), apply: true })
        const id = applied.written[0]?.id ?? ''
        assert.strictEqual(yield* fs.readFileString(scratch.file), asks, 'a capture leaves the checkout unchanged')
        assert.isTrue(applied.written[0]?.path.startsWith(path.join(dataDir, 'workstream', 'asks')))
        assert.strictEqual((yield* kernel.invoke(workstreamAsksGet, { root: scratch.root, id })).state, 'open', 'a captured ask reads back')

        const preview = yield* kernel.invoke(workstreamAsksExport, { root: scratch.root })
        assert.deepStrictEqual(
          preview.moved.map(each => [each.id, each.line]),
          [[id, 8]],
        )
        assert.strictEqual(yield* fs.readFileString(scratch.file), asks, 'an export preview changes no file')

        const exported = yield* kernel.invoke(workstreamAsksExport, { root: scratch.root, apply: true })
        assert.strictEqual(exported.path, 'plans/work/asks.md')
        assert.include(yield* fs.readFileString(scratch.file), `Make the diff tree flat or a folder tree? ^${id} state:open seen:#42852`)
        assert.notInclude(yield* fs.readFileString(applied.written[0]?.path ?? ''), id, 'an exported ask leaves the captured file')
        assert.strictEqual((yield* kernel.invoke(workstreamAsksGet, { root: scratch.root, id })).path, 'plans/work/asks.md')
        assert.deepStrictEqual((yield* kernel.invoke(workstreamAsksExport, { root: scratch.root, apply: true })).moved, [])
      }).pipe(
        Effect.provide(SqlitePlatform.node({ filename: scratch.database })),
        Effect.provideService(RuntimeLocations, { home, dataDir, project: scratch.root }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps every ask when two serving processes capture into the same file at once', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped()
      const dataDir = path.join(home, 'data')
      const said = Array.from({ length: 12 }, (_, index) => ({ seq: 50000 + index, text: `Ask number ${index} about the captured file race.` }))
      yield* Effect.gen(function* () {
        // Two plugin instances stand for two `notre mcp serve` processes: they share the data directory, not a lock in memory.
        const first = yield* makeKernel([workstreamPlugin()])
        const second = yield* makeKernel([workstreamPlugin()])
        const runs = yield* Effect.all(
          said.map((message, index) =>
            (index % 2 === 0 ? first : second).invoke(workstreamAsksCapture, { root: scratch.root, messages: [message], apply: true }),
          ),
          { concurrency: 'unbounded' },
        )
        const ids = runs.flatMap(run => run.written.map(entry => entry.id))
        assert.strictEqual(ids.length, said.length, 'each message writes its ask')
        const captured = yield* fs.readFileString(runs[0]?.written[0]?.path ?? '')
        for (const id of ids) assert.strictEqual(captured.split(`^${id} `).length - 1, 1, `^${id} is in the captured file once`)
      }).pipe(
        Effect.provide(SqlitePlatform.node({ filename: scratch.database })),
        Effect.provideService(RuntimeLocations, { home, dataDir, project: scratch.root }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it("has no setting that captures agent mail: only a person's words are asks (WH36)", () => {
    const decoded = Schema.decodeUnknownExit(WorkstreamOptions)({ relayThreads: ['t-orchestrator'] }, { onExcessProperty: 'error' })
    assert.isTrue(Exit.isFailure(decoded))
  })
})
