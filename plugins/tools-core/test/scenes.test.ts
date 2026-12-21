import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { fsList, fsReadText } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Files panel's scenes (`plugins/tools-core/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Files panel scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/tools-core/ui/scenes.ts', scenes }]), [
      'tools-core-files-empty',
      'tools-core-files-error',
      'tools-core-files-loading',
      'tools-core-files-markdown',
      'tools-core-files-markdown-phone',
      'tools-core-files-package',
      'tools-core-files-package-phone',
      'tools-core-files-phone',
      'tools-core-files-populated',
    ])
  })

  it.effect('the populated scene decodes as fs.list and fs.readText: folders first, an ignored folder, and the open file', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('tools-core-files-populated')
      const listed = yield* kernel.client.invoke(fsList, { thread: 't1' })
      assert.deepStrictEqual(
        listed.entries.filter(entry => entry.kind === 'directory').map(entry => [entry.name, entry.ignored]),
        [
          ['node_modules', true],
          ['src', false],
          ['test', false],
        ],
      )
      const read = yield* kernel.client.invoke(fsReadText, { thread: 't1', path: 'retry.ts' })
      assert.strictEqual(read.text.split('\n')[4], "const backoff = Schedule.exponential('500 millis').pipe(Schedule.upTo('1 minute'))")
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
