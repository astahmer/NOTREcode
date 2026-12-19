import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { workstreamItemsMove } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * A queued item's priority is its line in its plan (owner ask mq6g47q2, 2026-12-19: drag to reorder the work queue).
 * `workstream.items.move` moves one item, with its indented description, before or after another item of the same file;
 * every other line stays where it was.
 */

const plan = [
  '---',
  'work: workstream',
  'id: ws102030',
  '---',
  '# Queue',
  '',
  '- [ ] First ^aaaa0001',
  '  Its description.',
  '- [ ] Second ^bbbb0002',
  '- [ ] Third ^cccc0003',
  '',
].join('\n')

const other = ['---', 'work: workstream', 'id: ws405060', '---', '# Other', '', '- [ ] Elsewhere ^dddd0004', ''].join('\n')

const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'queue.md'), plan)
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'other.md'), other)

  return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db'), file: path.join(root, 'plans', 'work', 'queue.md') }
})

const itemLines = (text: string) => text.split('\n').filter(line => line.startsWith('- [ ]') || line.startsWith('  '))

describe('workstream.items.move', () => {
  it.effect('moves an item with its description before or after another item of its plan, and refuses one in another file', () =>
    Effect.gen(function* () {
      const scratch = yield* scratchRepository
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([workstreamPlugin()])
        const fs = yield* FileSystem.FileSystem

        const first = yield* kernel.invoke(workstreamItemsMove, { root: scratch.root, id: 'cccc0003', target: 'aaaa0001', edge: 'before' })
        assert.deepStrictEqual(first, { path: 'plans/work/queue.md', line: 7 })
        assert.deepStrictEqual(itemLines(yield* fs.readFileString(scratch.file)), [
          '- [ ] Third ^cccc0003',
          '- [ ] First ^aaaa0001',
          '  Its description.',
          '- [ ] Second ^bbbb0002',
        ])

        const second = yield* kernel.invoke(workstreamItemsMove, { root: scratch.root, id: 'aaaa0001', target: 'bbbb0002', edge: 'after' })
        assert.deepStrictEqual(second, { path: 'plans/work/queue.md', line: 9 })
        const text = yield* fs.readFileString(scratch.file)
        assert.deepStrictEqual(itemLines(text), ['- [ ] Third ^cccc0003', '- [ ] Second ^bbbb0002', '- [ ] First ^aaaa0001', '  Its description.'])
        assert.isTrue(text.startsWith('---\nwork: workstream\nid: ws102030\n---\n# Queue\n\n'), 'the lines around the items stay')
        assert.isTrue(text.endsWith('  Its description.\n'), 'the trailing newline stays')

        const across = yield* Effect.exit(kernel.invoke(workstreamItemsMove, { root: scratch.root, id: 'dddd0004', target: 'aaaa0001', edge: 'before' }))
        assert.isTrue(Exit.isFailure(across))
        assert.match(JSON.stringify(across), /same plan/u)
        const unknown = yield* Effect.exit(kernel.invoke(workstreamItemsMove, { root: scratch.root, id: 'eeee0005', target: 'aaaa0001', edge: 'before' }))
        assert.isTrue(Exit.isFailure(unknown))
        assert.match(JSON.stringify(unknown), /no item \^eeee0005/u)
        assert.strictEqual(yield* fs.readFileString(scratch.file), text, 'a refused move changes nothing')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
