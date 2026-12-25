import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed, type ToolExposure } from '@notrecode/runtime-contracts/exposure'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  workstreamAsksClose,
  workstreamAsksDecide,
  workstreamAsksMerge,
  workstreamHistory,
  workstreamLink,
  workstreamRestore,
  workstreamUnlink,
} from '../src/contracts.ts'
import { WorkstreamHistory } from '../src/history.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * Every change a workstream operation makes is kept as history (plugins/workstream/README.md): who
 * (person or agent), when, which item and which field, old → new. A preview, a refused call and a no-op leave none.
 */

const asks = [
  '---',
  'work: workstream',
  'id: ws102030',
  '---',
  '# Asks',
  '',
  '- [ ] Files: reveal in Finder ^aaaa0001 state:answered answer:#42851 owner:agent',
  '- [ ] Diffs: flat or folder tree ^bbbb0002 state:open owner:person',
].join('\n')

const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'asks.md'), asks)

  return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db') }
})

const asAgent = (thread: string): Invocation => ({ participant: { id: 'agent:coder', kind: 'agent' }, scope: { thread }, correlationId: thread })

const Stored = Schema.Array(
  Schema.Struct({
    item: Schema.String,
    field: Schema.String,
    before: Schema.NullOr(Schema.String),
    after: Schema.NullOr(Schema.String),
    actorKind: Schema.String,
    actorId: Schema.String,
    operation: Schema.String,
  }),
)

const stored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql`SELECT item, field, before, after, actor_kind AS "actorKind", actor_id AS "actorId", operation FROM workstream_history ORDER BY seq`

  return (yield* Schema.decodeUnknownEffect(Stored)(rows)).map(
    row => `${row.actorKind}:${row.actorId} ${row.operation} ${row.item}.${row.field} ${row.before} → ${row.after}`,
  )
})

describe('workstream history', () => {
  it.effect('records each applied change with who, the field and old → new; previews, refusals and no-ops record nothing', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const close = { root: scratch.root, id: 'aaaa0001', state: 'closed-by-owner' as const, words: 'yes', answer: '#42852', by: 'owner' as const }
        yield* kernel.invoke(workstreamAsksClose, close)
        const refused = yield* Effect.exit(kernel.invoke(workstreamAsksClose, { ...close, apply: true }).pipe(withInvocation(asAgent('t1'))))
        assert.isTrue(Exit.isFailure(refused))
        const undecided = yield* Effect.exit(kernel.invoke(workstreamAsksDecide, { root: scratch.root, id: 'bbbb0002', by: 'owner', apply: true }))
        assert.isTrue(Exit.isFailure(undecided))
        assert.deepStrictEqual(yield* stored, [], 'a preview or a refused call records nothing')

        yield* kernel.invoke(workstreamAsksClose, { ...close, apply: true })
        yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['bbbb0002'] }).pipe(withInvocation(asAgent('t1')))
        yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['bbbb0002'] }).pipe(withInvocation(asAgent('t1')))
        yield* kernel.invoke(workstreamUnlink, { threadId: 't1', nodes: ['bbbb0002', 'aaaa0001'] })
        yield* kernel.invoke(workstreamAsksMerge, { root: scratch.root, id: 'bbbb0002', into: 'aaaa0001', apply: true })
        assert.deepStrictEqual(yield* stored, [
          'human:local workstream.asks.close aaaa0001.state answered → closed-by-owner',
          'human:local workstream.asks.close aaaa0001.answer #42851 → #42852',
          'human:local workstream.asks.close aaaa0001.reason null → yes',
          'agent:agent:coder workstream.link bbbb0002.thread null → t1',
          'human:local workstream.unlink bbbb0002.thread t1 → null',
          'human:local workstream.asks.merge bbbb0002.dupe null → aaaa0001',
        ])

        const line = (entry: {
          readonly actor: { readonly id: string }
          readonly item: string
          readonly field: string
          readonly before: string | null
          readonly after: string | null
        }) => `${entry.actor.id} ${entry.item}.${entry.field} ${entry.before} → ${entry.after}`
        const all = yield* kernel.invoke(workstreamHistory, { root: scratch.root })
        assert.deepStrictEqual(all.entries.map(line).slice(0, 2), ['local bbbb0002.dupe null → aaaa0001', 'local bbbb0002.thread t1 → null'], 'newest first')
        assert.isTrue(all.entries.every(entry => entry.source === 'operation' && entry.commit === null))
        const ofItem = yield* kernel.invoke(workstreamHistory, { root: scratch.root, item: 'bbbb0002' })
        assert.deepStrictEqual(ofItem.entries.map(line), [
          'local bbbb0002.dupe null → aaaa0001',
          'local bbbb0002.thread t1 → null',
          'agent:coder bbbb0002.thread null → t1',
        ])
        const byAgent = yield* kernel.invoke(workstreamHistory, { root: scratch.root, actor: 'agent:coder' })
        assert.deepStrictEqual(byAgent.entries.map(line), ['agent:coder bbbb0002.thread null → t1'])
        assert.strictEqual(byAgent.entries[0]?.actor.kind, 'agent')
        assert.strictEqual(byAgent.entries[0]?.thread, 't1')
        const later = yield* kernel.invoke(workstreamHistory, { root: scratch.root, since: (all.entries[0]?.at ?? 0) + 1 })
        assert.deepStrictEqual(later.entries, [], 'since drops what came before it')
        // The page is short by default and says what it left out: one row, the count it counts down from, and the trunk
        // commits the read walked.
        const one = yield* kernel.invoke(workstreamHistory, { root: scratch.root, limit: 1 })
        assert.deepStrictEqual([one.entries.length, one.total, one.more, one.commits], [1, 6, 5, 0])
        assert.strictEqual(one.entries[0]?.title, 'Diffs: flat or folder tree', 'a row names the work item, not its handle')
        assert.deepStrictEqual((yield* kernel.invoke(workstreamHistory, { root: scratch.root })).more, 0, 'six changes fit a page')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'restores one change only when asked: a preview writes nothing, apply writes the old value back and records it, a field changed since is refused',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const file = path.join(scratch.root, 'plans', 'work', 'asks.md')
          yield* kernel.invoke(workstreamAsksClose, { root: scratch.root, id: 'aaaa0001', state: 'closed-by-owner', words: 'yes', by: 'owner', apply: true })
          yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['bbbb0002'] })
          const closed = yield* fs.readFileString(file)
          const entries = (yield* kernel.invoke(workstreamHistory, { root: scratch.root })).entries
          const state = entries.find(entry => entry.field === 'state')
          const thread = entries.find(entry => entry.field === 'thread')
          assert.isDefined(state)
          assert.isDefined(thread)

          const preview = yield* kernel.invoke(workstreamRestore, { root: scratch.root, change: state?.id ?? '' })
          assert.deepStrictEqual(
            [preview.applied, preview.item, preview.field, preview.from, preview.to],
            [false, 'aaaa0001', 'state', 'closed-by-owner', 'answered'],
          )
          assert.match(preview.after, /\^aaaa0001 state:answered /u)
          assert.strictEqual(yield* fs.readFileString(file), closed, 'a preview changes no file')
          const refused = yield* Effect.exit(
            kernel.invoke(workstreamRestore, { root: scratch.root, change: state?.id ?? '', apply: true }).pipe(withInvocation(asAgent('t1'))),
          )
          assert.isTrue(Exit.isFailure(refused), 'an agent does not undo a change')

          const restored = yield* kernel.invoke(workstreamRestore, { root: scratch.root, change: state?.id ?? '', apply: true })
          assert.strictEqual(restored.applied, true)
          assert.match(yield* fs.readFileString(file), /\^aaaa0001 state:answered answer:#42851 owner:agent reason:"yes"/u)
          const newest = (yield* kernel.invoke(workstreamHistory, { root: scratch.root, item: 'aaaa0001' })).entries[0]
          assert.deepStrictEqual(
            [newest?.field, newest?.before, newest?.after, newest?.operation],
            ['state', 'closed-by-owner', 'answered', 'workstream.restore'],
          )

          const again = yield* Effect.exit(kernel.invoke(workstreamRestore, { root: scratch.root, change: state?.id ?? '', apply: true }))
          assert.match(JSON.stringify(again), /changed since/u, 'a field that moved again is not overwritten')
          const linked = yield* Effect.exit(kernel.invoke(workstreamRestore, { root: scratch.root, change: thread?.id ?? '' }))
          assert.match(JSON.stringify(linked), /workstream unlink/u, 'a link is undone by unlinking')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps the source of an ask apart from the work on it, and records taking it up once', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const link = (relation?: 'written-in') =>
          kernel
            .invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['bbbb0002'], ...(relation === undefined ? {} : { relation }) })
            .pipe(withInvocation(asAgent('t1')))
        yield* link('written-in')
        yield* link('written-in')
        const [source] = (yield* kernel.invoke(workstreamHistory, { root: scratch.root })).entries
        const refused = yield* Effect.exit(kernel.invoke(workstreamRestore, { root: scratch.root, change: source?.id ?? '' }))
        assert.match(JSON.stringify(refused), /workstream unlink/u, 'a source is undone by unlinking, as a link is')
        yield* link()
        yield* link()
        yield* link('written-in')
        yield* kernel.invoke(workstreamUnlink, { threadId: 't1', nodes: ['bbbb0002'] })
        yield* link('written-in')
        yield* kernel.invoke(workstreamUnlink, { threadId: 't1', nodes: ['bbbb0002'] })
        assert.deepStrictEqual(yield* stored, [
          'agent:agent:coder workstream.link bbbb0002.written-in null → t1',
          'agent:agent:coder workstream.link bbbb0002.thread null → t1',
          'human:local workstream.unlink bbbb0002.thread t1 → null',
          'agent:agent:coder workstream.link bbbb0002.written-in null → t1',
          'human:local workstream.unlink bbbb0002.written-in t1 → null',
        ])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('writes an item line back to its old status or box, keeping its words and marks', () => {
    const line = '- [x] **LANDED** Highlight `lines` ^aaaa0001 #user'
    assert.strictEqual(WorkstreamHistory.itemLineWith({ line, field: 'status', value: 'In flight' }), '- [x] **IN FLIGHT** Highlight `lines` ^aaaa0001 #user')
    assert.strictEqual(WorkstreamHistory.itemLineWith({ line, field: 'status', value: null }), '- [x] Highlight `lines` ^aaaa0001 #user')
    assert.strictEqual(
      WorkstreamHistory.itemLineWith({ line: '  - [ ] Edit ^aaaa0002', field: 'status', value: 'Not started' }),
      '  - [ ] **NOT STARTED** Edit ^aaaa0002',
    )
    assert.strictEqual(WorkstreamHistory.itemLineWith({ line, field: 'done', value: 'no' }), '- [ ] **LANDED** Highlight `lines` ^aaaa0001 #user')
    assert.strictEqual(
      WorkstreamHistory.itemLineWith({ line, field: 'text', value: 'Highlight' }),
      undefined,
      'the words are not rebuilt from their plain text',
    )
  })
})

/**
 * The default page `notre workstream history` prints: one line per change, newest first, grouped by the day it happened,
 * a relative age, the kind of change in words, the item's words and who made it, and a footer naming what the page left
 * out (`--all` reads the week). The spec is the one the plugin exposes, so this is the render every channel reads.
 */
const exposureBase = definePlugin({
  id: 'workstream-history-exposure',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the page `notre workstream history` prints', () => {
  it.effect('groups by day, ages each change, names the work item and who made it, and says what it left out', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const database = path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db')
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, workstreamPlugin()])
        const exposed = yield* kernel.invoke(toolsExposed, {})
        const declared = exposed.find((entry): entry is ToolExposure => entry._tag === 'Tool' && entry.operation === workstreamHistory.id)?.render
        assert.isDefined(declared, 'the history command declares a render')
        // SAFETY: the exposure decoded its render from the RenderSpec schema; a Formatter render is the only other shape,
        // and `workstream.history` declares a text one (`declared._tag` is asserted just below).
        const render = declared as RenderSpec
        assert.strictEqual(render._tag, 'Text')

        const now = new Date(2026, 11, 12, 18, 0).getTime()
        const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
        const who = (name: string) => ({ kind: 'commit', id: 'dev@example.invalid', name, onBehalfOf: null })
        const entry = (input: { at: number; item: string; title: string; field: string; actor: string }) => ({
          id: 'op:1',
          at: input.at,
          project: '/repo',
          item: input.item,
          title: input.title,
          field: input.field,
          before: null,
          after: null,
          actor: who(input.actor),
          source: 'commit' as const,
          operation: null,
          commit: null,
          channel: null,
          thread: null,
        })
        const output = {
          entries: [
            entry({ at: at(12, 17, 30), item: 'aaaa0001', title: 'A status chip opens the panel', field: 'status', actor: 'Ada' }),
            entry({ at: at(12, 9, 15), item: 'bbbb0002', title: 'A minimap beside the scrollbar', field: 'text', actor: 'Grace' }),
            entry({ at: at(11, 22), item: 'cccc0003', title: 'Fold the diff into the review pane', field: 'created', actor: 'Ada' }),
          ],
          total: 18,
          more: 15,
          commits: 15,
        }
        // The row's column widths are the spec's: age, kind, the item's words, then who.
        const row = (age: string, kind: string, title: string, actor: string) => `${age.padEnd(9)}${kind.padEnd(10)}${title.padEnd(60)}${actor}`
        assert.deepStrictEqual(
          (renderOutput({ spec: render, now, output })?.lines ?? []).map(line => line.text),
          [
            'Today',
            row('30m ago', 'state', 'A status chip opens the panel', 'Ada'),
            row('8h ago', 'reworded', 'A minimap beside the scrollbar', 'Grace'),
            'Yesterday',
            row('20h ago', 'added', 'Fold the diff into the review pane', 'Ada'),
            '15 more in the newest 15 trunk commits — --all (7 days · up to 200) · --since <ms> · --json keeps every field',
          ],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
