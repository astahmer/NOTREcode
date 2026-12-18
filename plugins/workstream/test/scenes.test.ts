import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { BoardView } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Work panel's scenes (`plugins/workstream/ui/scenes.ts`) answer `workstream.board` through its Schema. */
describe('the Work panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/workstream/ui/scenes.ts', scenes }]), [
      'workstream-work-empty',
      'workstream-work-error',
      'workstream-work-loading',
      'workstream-work-phone',
      'workstream-work-populated',
    ])
  })

  it('every board answer decodes as workstream.board, and the populated one spans the five stages with one ask for the person', () => {
    const answers = scenes.scenes.flatMap(scene => scene.fixtures.flatMap(fixture => (fixture.reply.ok ? [fixture.reply.output] : [])))
    const decoded = answers.map(answer => Schema.decodeUnknownSync(BoardView)(answer))
    const populated = decoded.find(board => board.rows.length > 0)
    assert.deepStrictEqual([...new Set(populated?.rows.map(row => row.stage))], ['queued', 'in-progress', 'built', 'landed', 'closed'])
    assert.strictEqual(populated?.rows.filter(row => row.attention !== null).length, 1)
  })
})
