import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { BoardView } from '../src/contracts.ts'
import { WorkRows } from '../src/sources.ts'
import scenes from '../ui/scenes.ts'

/** The Work panel's scenes (`plugins/workstream/ui/scenes.ts`) answer `workstream.board` through its Schema. */
describe('the Work panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/workstream/ui/scenes.ts', scenes }]), [
      'workstream-work-empty',
      'workstream-work-error',
      'workstream-work-joined',
      'workstream-work-joined-phone',
      'workstream-work-loading',
      'workstream-work-phone',
      'workstream-work-populated',
    ])
  })

  it('every board answer decodes as workstream.board, and the populated one spans the five stages with one ask for the person', () => {
    const answersOf = (operation: string) =>
      scenes.scenes.flatMap(scene => scene.fixtures.flatMap(fixture => (fixture.operation === operation && fixture.reply.ok ? [fixture.reply.output] : [])))
    const decoded = answersOf('workstream.board').map(answer => Schema.decodeUnknownSync(BoardView)(answer))
    // The joined scenes answer two sources each, one that could not be read.
    const rows = answersOf('workstream.rows').map(answer => Schema.decodeUnknownSync(WorkRows)(answer))
    assert.deepStrictEqual([...new Set(rows.flatMap(read => read.sources.map(source => source.state)))], ['complete', 'failed'])
    const populated = decoded.find(board => board.rows.length > 0)
    assert.deepStrictEqual([...new Set(populated?.rows.map(row => row.stage))], ['queued', 'in-progress', 'built', 'landed', 'closed'])
    assert.strictEqual(populated?.rows.filter(row => row.attention !== null).length, 1)
  })
})
