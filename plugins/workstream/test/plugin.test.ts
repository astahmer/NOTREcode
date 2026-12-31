import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { workstreamBoard, workstreamLink, workstreamThread, workstreamUnlink } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'
import { WorkstreamRepo } from '../src/repo.ts'

/**
 * A thread works on several workstreams, phases, plans and items at once (owner follow-up 2026-12-07): the links are
 * rows, each node is resolved in the repository's work files when it is linked, and the thread's context column shows
 * them as a card declared as data.
 */

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const inThread = (thread: string): Invocation => ({ participant: { id: 'agent:coder', kind: 'agent' }, scope: { thread }, correlationId: thread })

const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  const write = (name: string, lines: ReadonlyArray<string>) => fs.writeFileString(path.join(root, 'plans', 'work', name), lines.join('\n'))
  yield* write('web.md', ['---', 'work: workstream', 'id: ws000001', '---', '# Web parity'])
  yield* write('web-1.md', ['---', 'work: phase', 'id: ph000001', 'workstream: ws000001', '---', '# Phase 1'])
  yield* write('web-2.md', ['---', 'work: phase', 'id: ph000002', 'workstream: ws000001', '---', '# Phase 2'])
  yield* write('files.md', [
    '---',
    'work: plan',
    'id: pn000001',
    'workstream: ws000001',
    'phases: [ph000001, ph000002]',
    '---',
    '# Files panel',
    '- [ ] Highlight ^aaaa0001',
  ])
  yield* write('terminal.md', ['---', 'work: plan', 'id: pn000002', 'workstream: ws000001', '---', '# Terminal'])

  return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db') }
})

describe('workstream thread links', () => {
  it.effect('links a thread to two plans, two phases and an item, shows them as a card, and unlinks one', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), workstreamPlugin()])
        assert.deepStrictEqual(yield* kernel.invoke(uiContextCards, { threadId: 't1' }), [], 'no links: no card')
        yield* TestClock.setTime(1_000)
        const linked = yield* kernel
          .invoke(workstreamLink, { root: scratch.root, nodes: ['pn000001', 'pn000002', 'ph000001', 'ph000002', 'aaaa0001'] })
          .pipe(withInvocation(inThread('t1')))
        assert.deepStrictEqual(
          linked.nodes.map(node => [node.id, node.kind, node.title, node.path]),
          [
            ['pn000001', 'plan', 'Files panel', 'plans/work/files.md'],
            ['pn000002', 'plan', 'Terminal', 'plans/work/terminal.md'],
            ['ph000001', 'phase', 'Phase 1', 'plans/work/web-1.md'],
            ['ph000002', 'phase', 'Phase 2', 'plans/work/web-2.md'],
            ['aaaa0001', 'item', 'Highlight', 'plans/work/files.md'],
          ],
        )
        yield* TestClock.setTime(2_000)
        const again = yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['pn000001'] })
        assert.strictEqual(again.nodes[0]?.linkedAt, 1_000, 'a node already linked keeps its first time')

        const [card] = yield* kernel.invoke(uiContextCards, { threadId: 't1' })
        assert.strictEqual(card?.id, 'workstream.work')
        assert.strictEqual(card?.summary, '0 of 1 landed', "the card counts the items of the thread's plans, read from where they were linked")
        assert.deepStrictEqual(
          card?.rows.map(row => [row.label, row.detail, row.open?.input]),
          [['Highlight', 'In progress', { kind: 'workstream.work', params: { thread: 't1', item: `${scratch.root}:aaaa0001` } }]],
        )
        assert.isNull(card?.needs, 'nothing waits for the person')

        const after = yield* kernel.invoke(workstreamUnlink, { threadId: 't1', nodes: ['pn000002', 'zzzz0009'] })
        assert.deepStrictEqual(
          after.nodes.map(node => node.id),
          ['pn000001', 'ph000001', 'ph000002', 'aaaa0001'],
        )
        assert.deepStrictEqual((yield* kernel.invoke(workstreamThread, { threadId: 't2' })).nodes, [], 'threads keep their own links')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads each linked node’s kind, title and path from the work files, never from the link', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), workstreamPlugin()])
        yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['pn000001', 'aaaa0001'] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(
          path.join(scratch.root, 'plans', 'work', 'files.md'),
          [
            '---',
            'work: plan',
            'id: pn000001',
            'workstream: ws000001',
            'phases: [ph000001, ph000002]',
            '---',
            '# Files panel, renamed',
            '- [ ] Highlight the renamed row ^aaaa0001',
          ].join('\n'),
        )
        const work = yield* kernel.invoke(workstreamThread, { threadId: 't1' })
        assert.deepStrictEqual(
          work.nodes.map(node => [node.id, node.kind, node.title, node.path]),
          [
            ['pn000001', 'plan', 'Files panel, renamed', 'plans/work/files.md'],
            ['aaaa0001', 'item', 'Highlight the renamed row', 'plans/work/files.md'],
          ],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses an id no work file holds, and a call with no thread, naming the next step', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), workstreamPlugin()])
        const unknown = yield* Effect.exit(kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['pn000001', 'zzzz0009'] }))
        assert.isTrue(Exit.isFailure(unknown))
        assert.match(JSON.stringify(unknown), /zzzz0009/u)
        assert.deepStrictEqual((yield* kernel.invoke(workstreamThread, { threadId: 't1' })).nodes, [], 'a refused link writes nothing')
        const noThread = yield* Effect.exit(kernel.invoke(workstreamThread, {}))
        assert.match(JSON.stringify(noThread), /--thread/u)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('names a project by its repository, from a clone, a jj workspace and an added one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const config = ['[remote "fork"]', '\turl = https://github.com/other/fork.git', '[remote "origin"]', '\turl = git@github.com:acme/NOTREcode.git'].join(
        '\n',
      )
      const clone = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(clone, '.git'))
      yield* fs.writeFileString(path.join(clone, '.git', 'config'), config)
      const jj = yield* fs.makeTempDirectoryScoped()
      const store = path.join(jj, '.jj', 'repo', 'store')
      yield* fs.makeDirectory(path.join(store, 'git'), { recursive: true })
      yield* fs.writeFileString(path.join(store, 'git_target'), 'git')
      yield* fs.writeFileString(path.join(store, 'git', 'config'), config)
      const added = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(added, '.jj'))
      yield* fs.writeFileString(path.join(added, '.jj', 'repo'), path.join(jj, '.jj', 'repo'))
      const none = yield* fs.makeTempDirectoryScoped()
      assert.deepStrictEqual(yield* Effect.forEach([clone, jj, added, none], WorkstreamRepo.repositoryOf), [
        'acme/NOTREcode',
        'acme/NOTREcode',
        'acme/NOTREcode',
        null,
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads every project in one board, each row staged, and a thread with no link reads no repository', () =>
    Effect.gen(function* () {
      const one = yield* scratchRepository
      const two = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), workstreamPlugin()])
        yield* kernel.invoke(workstreamLink, { threadId: 't1', root: two.root, nodes: ['aaaa0001'] })
        const board = yield* kernel.invoke(workstreamBoard, { roots: [one.root, two.root, one.root], now: 1_000 })
        assert.deepStrictEqual(
          board.projects.map(project => project.root),
          [one.root, two.root],
          'a root named twice is one project',
        )
        assert.deepStrictEqual(
          board.rows.map(row => [row.project, row.id, row.stage, row.threads.map(thread => thread.id)]),
          [
            [one.root, 'aaaa0001', 'queued', []],
            [two.root, 'aaaa0001', 'in-progress', ['t1']],
          ],
        )
        assert.deepStrictEqual(board.counts, { queued: 1, inProgress: 1, built: 0, landed: 0, closed: 0, needsYou: 0 })
        const unlinked = yield* kernel.invoke(workstreamBoard, { threadId: 't9' })
        assert.deepStrictEqual([unlinked.projects, unlinked.rows], [[], []])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: one.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a thread that works on nothing asks for no thread list; one with a link asks once', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      const asked = { count: 0 }
      const threadsList = defineOperation({
        id: 'threads.list',
        kind: 'query',
        description: 'Stands in for the threads plugin and counts its reads.',
        input: Schema.Struct({ includeArchived: Schema.optional(Schema.Boolean), limit: Schema.optional(Schema.Number) }),
        output: Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) }),
      })
      const threads = definePlugin({
        id: 'counted-threads',
        version: '1.0.0',
        operations: [threadsList],
        setup: Effect.succeed([
          contribute(threadsList).impl({
            name: 'counted',
            strength: 'default',
            run: () =>
              Effect.sync(() => {
                asked.count++

                return { threads: [{ id: 't1', title: 'Files work' }] }
              }),
          }),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), threads, workstreamPlugin()])
        yield* kernel.invoke(workstreamLink, { threadId: 't1', root: scratch.root, nodes: ['aaaa0001'] })
        asked.count = 0
        const unlinked = yield* kernel.invoke(workstreamBoard, { threadId: 't9' })
        assert.deepStrictEqual([unlinked.rows.length, asked.count], [0, 0])
        const linked = yield* kernel.invoke(workstreamBoard, { threadId: 't1' })
        assert.deepStrictEqual([linked.rows.length, asked.count], [1, 1])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
