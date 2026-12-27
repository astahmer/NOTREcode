import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { threadsList } from '../src/contracts.ts'
import { threadsAtWork, threadsFacts } from '../src/facts-contracts.ts'
import { projectsList } from '../src/projects-contracts.ts'
import { RailThreads } from '../src/ui/rail-threads.ts'
import scenes from '../ui/scenes.ts'

/** The thread list's scenes answer its reads through the operations' own Schemas, so a changed answer shows here first. */

const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the thread scenes', () => {
  it('declares one scene per state of the list, the phone, and the folded rail in 0, 3 and 12 threads', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/threads/ui/scenes.ts', scenes }]).toSorted(), [
      'threads-empty',
      'threads-error',
      'threads-loading',
      'threads-phone',
      'threads-populated',
      'threads-rail-none',
      'threads-rail-three',
      'threads-rail-twelve',
    ])
  })

  // The rail's tiles come from `threads.atWork` with `includeFailed`: a scene that answers it wrongly (a missing state, a
  // moment that is not a number) fails here through the operation's own Schema, before a picture is taken.
  for (const [id, tiles, more] of [
    ['threads-rail-none', 0, 0],
    ['threads-rail-three', 3, 0],
    ['threads-rail-twelve', 4, 8],
  ] as const)
    it.effect(`${id} decodes as the rail's own read: what needs you first, then what runs, and a count for the rest`, () =>
      Effect.gen(function* () {
        const kernel = kernelFor(id)
        const rows = yield* kernel.client.invoke(threadsAtWork, { includeFailed: true })
        const drawn = RailThreads.tiles(rows)
        assert.strictEqual(drawn.tiles.length, tiles)
        assert.strictEqual(drawn.more, more)
        for (const row of rows.groups.flatMap(group => group.rows)) assert.isNumber(row.since, `${row.id}: a moment to count from`)
        assert.deepStrictEqual(kernel.refusedCalls(), [])
      }),
    )

  for (const id of ['threads-populated', 'threads-phone'])
    it.effect(`${id} decodes as the list's own reads: a thread that asks, one at work and an unread answer`, () =>
      Effect.gen(function* () {
        const kernel = kernelFor(id)
        const { threads } = yield* kernel.client.invoke(threadsList, {})
        const { facts } = yield* kernel.client.invoke(threadsFacts, { threads: threads.map(each => each.id) })
        const { projects } = yield* kernel.client.invoke(projectsList, {})
        assert.deepStrictEqual(
          facts.map(each => [each.thread, each.state, each.unread]),
          [
            ['t1', 'waiting', true],
            ['t2', 'working', false],
            ['t3', 'idle', true],
            ['t4', 'idle', false],
            ['t5', 'idle', false],
          ],
        )
        assert.deepStrictEqual(
          threads.map(each => each.id),
          facts.map(each => each.thread),
        )
        assert.deepStrictEqual(
          projects.map(each => each.path),
          [...new Set(threads.map(each => each.project))],
        )
        assert.deepStrictEqual(kernel.refusedCalls(), [])
      }),
    )
})
